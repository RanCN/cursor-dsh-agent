/**
 * Cursor-driven Agent: queues turns and step-boundary input exactly like the
 * default loop, but each step is one `@cursor/sdk` run whose tools Cursor
 * executes and whose calls this driver mirrors into the Session log.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/agent
 */

import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { isAttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
  ModelSelection,
  ModelSelectionProjectionState,
  PreStepDecision,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, LlmFailure, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
  errorChain,
  fileHandleText,
} from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { RequestContext, Session, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
import { CursorEventMapper } from './event-mapper.ts'
import type { CursorPromptImageTargetConfig, CursorRecoveryConfig } from './config.ts'
import {
  classifyCursorFailure,
  createRecoveryNotice,
  describeToolCall,
  sleepAbortable,
  type CursorLastToolSnapshot,
} from './recovery.ts'
import {
  CURSOR_MODEL_PARAM_RESOLVER_KEY,
  type CursorAgentHandle,
  type CursorAgentMode,
  type CursorCustomTools,
  type CursorModelParam,
  type CursorModelSelectionSpec,
  type CursorPromptImage,
  type CursorPromptInput,
  type CursorRawEvent,
  type CursorRunHandle,
  type CursorToolSource,
} from './cursor-client.ts'
import type { CursorSessionBindings } from './session-binding.ts'
import { CursorLoopInbox, type InboxProjectionState } from './inbox.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import {
  EXIT_PLAN_MODE_TOOL,
  PLAN_MODE_PROMPT_HINT,
  asToolCallId,
  buildPlanModeCustomTools,
  createPlanApprovedNotice,
  createPlanRevisionNotice,
  extractPlanArg,
  isCreatePlanInvocation,
  runPlanReview,
  type CursorPlanState,
} from './plan-mode.ts'

import type { CursorFastUnitState } from './fast-mode.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxProjectionState
  /** Committed `plan/mode` state folded from the Session log. */
  readonly planState: () => CursorPlanState
  /** Committed per-session Fast mode preference folded from `/fast` commands. */
  readonly fastState: () => CursorFastUnitState
}

/** Runtime collaborators the agent needs in addition to its loop context. */
export interface CursorLoopAgentServices {
  /** Durable Session-to-Cursor-agent bindings. */
  readonly bindings: CursorSessionBindings
  /** Provider route recorded in request headers. */
  readonly provider: string
  /** Execution runtime configured for the loop. */
  readonly runtime: 'local' | 'cloud'
  /** Model used when the Session has no selection. */
  readonly defaultModel: string
  /** Working directory override; the Session header or process directory wins otherwise. */
  readonly defaultCwd: string | undefined
  /** How a model switch reaches an already bound Cursor agent. */
  readonly modelSwitchPolicy: 'recreate' | 'pass-through'
  /** In-turn transient retry and poisoned-checkpoint recovery policy. */
  readonly recovery: CursorRecoveryConfig
  /** Compression budget when projecting user-attached images into Cursor prompts. */
  readonly promptImageTarget: CursorPromptImageTargetConfig
}

/* jscpd:ignore-start -- shared driver phase and prepared-step vocabulary. */
type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: UserMessage[]; selection: Readonly<ModelSelection> }
/* jscpd:ignore-end */

/* jscpd:ignore-start -- cancellation and prompt vocabulary shared with the default loop. */
/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Structured failure facts for one Cursor run that ended in error. */
function failureOf(error: unknown): LlmFailure {
  return error instanceof LlmError
    ? error.failure
    : { message: errorChain(error), code: 'UNKNOWN' }
}

/** Read one user-attached image using the request projection when supported, otherwise raw stored bytes. */
async function readPromptImage(
  attachments: AttachmentStore,
  ref: Parameters<AttachmentStore['readImage']>[0],
  target: CursorPromptImageTargetConfig,
  signal: AbortSignal,
): Promise<CursorPromptImage> {
  if (typeof attachments.readImageRequest === 'function') {
    const requestTarget: ImageRequestTarget = {
      width: target.maxDimension,
      height: target.maxDimension,
      maxImageBytes: target.maxBytes,
      imageTargetBytes: target.targetBytes,
    }
    try {
      const projected = await attachments.readImageRequest(ref, requestTarget, signal)
      return {
        data: Buffer.from(projected.data).toString('base64'),
        mimeType: projected.mediaType,
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      if (!isAttachmentError(error) || error.code !== 'ATTACHMENT_PROJECTION_UNSUPPORTED') throw error
    }
  }
  const stored = await attachments.readImage(ref, signal)
  return {
    data: Buffer.from(stored.data).toString('base64'),
    mimeType: stored.ref.mediaType,
  }
}

/** Build prompt text and optional inline images for Cursor from admitted user messages. */
async function buildPromptPayload(
  messages: readonly UserMessage[],
  attachments: AttachmentStore | undefined,
  promptImageTarget: CursorPromptImageTargetConfig,
  signal: AbortSignal,
  warn: (message: string) => void,
): Promise<{ readonly text: string; readonly images: readonly CursorPromptImage[] }> {
  const messageTexts: string[] = []
  const images: CursorPromptImage[] = []
  for (const message of messages) {
    const parts: string[] = []
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          parts.push(block.text)
          break
        case 'file': {
          const hostPath = attachments?.fileHostPath(block.attachment)
          parts.push(fileHandleText(block.attachment, hostPath))
          break
        }
        case 'image': {
          if (attachments !== undefined && block.offloaded !== true) {
            try {
              images.push(await readPromptImage(attachments, block.attachment, promptImageTarget, signal))
              break
            } catch (error: unknown) {
              if (signal.aborted) throw error
              warn(`cursor agent loop: failed to read image attachment ${block.attachment.attachmentId}: ${errorChain(error)}`)
            }
          }
          parts.push(`[Attached image: ${block.attachment.name ?? 'unnamed'}]`)
          break
        }
        default:
          // Reasoning, tool calls, and protocol blocks never enter a user prompt.
          break
      }
    }
    const joined = parts.join('\n').trim()
    if (joined.length > 0) messageTexts.push(joined)
  }
  return { text: messageTexts.join('\n\n'), images }
}

/** In-memory live Cursor agent handle with the settings it was created/resumed for. */
interface ActiveCursorBinding {
  readonly handle: CursorAgentHandle
  readonly runtime: 'local' | 'cloud'
  modelId: string
  hasCustomParams: boolean
  readonly cwd: string | undefined
}

/** Fallback model selection mapping when the catalog's parameter resolver is not mounted. */
function defaultModelSpec(modelId: string, reasoningEffort: string | undefined): CursorModelSelectionSpec {
  if (reasoningEffort === undefined) return { id: modelId }
  return {
    id: modelId,
    params: [{ id: 'effort', value: reasoningEffort }],
  }
}
/* jscpd:ignore-end */

/** Drives one Session through Cursor runs at turn and step boundaries. */
export class CursorLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: CursorLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Live Cursor agent binding, reused across turns and closed when this Agent's scope unwinds. */
  private activeBinding: ActiveCursorBinding | undefined
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0

  constructor(
    private readonly loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    private readonly projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
    private readonly services: CursorLoopAgentServices,
  ) {
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new CursorLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.ctx.effect(() => async () => {
      const binding = this.activeBinding
      this.activeBinding = undefined
      if (binding === undefined) return
      try {
        await binding.handle.close()
      } catch (error: unknown) {
        this.loopCtx.logger.warn(`cursor agent loop: closing handle failed: ${errorChain(error)}`)
      }
    }, 'cursorAgentLoop.closeHandle()')
  }

  /* jscpd:ignore-start -- phase transitions and status publication are the shared lifecycle contract. */
  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  /**
   * Queue an ordinary follow-up turn and wake the driver.
   * @param input - identified prompt content for its own turn.
   */
  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  /**
   * Submit steering for the nearest step boundary.
   * @param input - identified steering content.
   */
  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  /**
   * Queue model-facing context for the next step without waking the driver.
   * @param input - identified injected context.
   */
  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  /**
   * Run one non-turn maintenance task from the true idle phase.
   * @param job - operation run while queued waking input waits.
   * @returns the task's own result.
   */
  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  /** Claim the next batch and let listeners reject or rewrite it. */
  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    const claimed = this.inbox.claim(target, position.turn)
    const selected = this.model.current()
    const selection = selected ?? { provider: this.services.provider, model: this.services.defaultModel }
    signal.throwIfAborted()
    const decision = await this.dispatch.waterfall(
      'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
      (): Promise<PreStepDecision> => Promise.resolve<PreStepDecision>({ kind: 'enter', messages: claimed }),
    )
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    return { kind: 'enter', messages: decision.messages, selection }
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' }
          return false
        }
        if (turnEnds && decision.messages.length === 0) break
        // A removed waking message or an enter decision rewritten to empty
        // still owns the initial turn boundary, but it spends no model call.
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: 'completed' }
          return false
        }
        signal.throwIfAborted()
        this.session.append('step/start', { turn, step })
        phase.step = step
        try {
          const stepEnd = await this.step(decision)
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
        } finally {
          this.session.append('step/end', { turn, step: phase.step })
        }
        signal.throwIfAborted()
        if (this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      turnEnds = cause === undefined
        ? { kind: 'error', error: failureOf(error) }
        : { kind: 'aborted', reason: cause }
      // Before `turn/end` settles the claim, the inbox returns it unless the queue was cleared.
      try {
        this.inbox.returnClaims()
      } catch (returnError: unknown) {
        // kick() contains only reported failures; the original error is in `turn/end`.
        this.throwError(returnError)
      }
      if (cause !== undefined) throw error
      this.throwError(error)
    } finally {
      try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  /** Log the request envelope that the model-selection fold and history readers expect. */
  private logRequest(selection: Readonly<ModelSelection>): void {
    const config: LlmCallConfig = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      ...this.options.maxTokens === undefined ? {} : { maxTokens: this.options.maxTokens },
    }
    const header = canonicalHeader({ config })
    const baseline = this.session.requestHeader()
    if (!this.requestHeaderLogged) {
      this.session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' })
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      this.session.append('request/header', { header, reason: 'change' })
    }
    const requestContext: RequestContext = { provider: config.provider, model: config.model }
    const previousContext = this.session.requestContext()
    if (previousContext?.provider !== requestContext.provider || previousContext.model !== requestContext.model) {
      this.session.append('request/context', requestContext)
    }
  }

  /** Reuse the live handle when runtime, directory, and model policy allow it; otherwise resolve through bindings. */
  private async acquireHandle(
    modelSpec: CursorModelSelectionSpec,
    cwd: string | undefined,
    excludeMessageIds?: ReadonlySet<string>,
  ): Promise<{
    readonly handle: CursorAgentHandle
    readonly bootstrapPrefix: string | undefined
    readonly hadCustomParams: boolean
  }> {
    const modelId = modelSpec.id
    const hasCustomParams = modelSpec.params !== undefined || modelSpec.maxMode !== undefined
    const active = this.activeBinding
    const canReuse = active !== undefined
      && active.runtime === this.services.runtime
      && active.cwd === cwd
      && (active.modelId === modelId || this.services.modelSwitchPolicy === 'pass-through')
    if (canReuse) {
      const hadCustomParams = active.hasCustomParams
      if (active.modelId !== modelId) {
        active.modelId = modelId
        await this.services.bindings.recordModelChange(this.session.id, modelId)
      }
      active.hasCustomParams = hasCustomParams
      return { handle: active.handle, bootstrapPrefix: undefined, hadCustomParams }
    }
    const bound = await this.services.bindings.getOrCreateAgent({
      session: this.session,
      modelId,
      ...modelSpec.params === undefined ? {} : { modelParams: modelSpec.params },
      ...modelSpec.maxMode === undefined ? {} : { maxMode: modelSpec.maxMode },
      cwd,
      ...excludeMessageIds === undefined ? {} : { excludeMessageIds },
    })
    const previous = this.activeBinding
    this.activeBinding = {
      handle: bound.handle,
      runtime: this.services.runtime,
      modelId,
      hasCustomParams,
      cwd,
    }
    if (previous !== undefined && previous.handle !== bound.handle) {
      try {
        await previous.handle.close()
      } catch (error: unknown) {
        this.ctx.logger.warn(`cursor agent loop: closing replaced handle failed: ${errorChain(error)}`)
      }
    }
    return { ...bound, hadCustomParams: false }
  }

  /** Discard a poisoned live handle and replace the Session binding with a clean Cursor agent. */
  private async recreateHandle(
    modelSpec: CursorModelSelectionSpec,
    cwd: string | undefined,
  ): Promise<{
    readonly handle: CursorAgentHandle
    readonly bootstrapPrefix: string | undefined
    readonly hadCustomParams: boolean
  }> {
    const modelId = modelSpec.id
    const hasCustomParams = modelSpec.params !== undefined || modelSpec.maxMode !== undefined
    const bound = await this.services.bindings.recreateAgent({
      session: this.session,
      modelId,
      ...modelSpec.params === undefined ? {} : { modelParams: modelSpec.params },
      ...modelSpec.maxMode === undefined ? {} : { maxMode: modelSpec.maxMode },
      cwd,
    })
    const previous = this.activeBinding
    this.activeBinding = {
      handle: bound.handle,
      runtime: this.services.runtime,
      modelId,
      hasCustomParams,
      cwd,
    }
    if (previous !== undefined && previous.handle !== bound.handle) {
      try {
        await previous.handle.close()
      } catch (error: unknown) {
        this.ctx.logger.warn(`cursor agent loop: closing poisoned handle failed: ${errorChain(error)}`)
      }
    }
    return { ...bound, hadCustomParams: false }
  }

  /** Try compacting the live Cursor agent in place via `@cursor/sdk`'s native `summarize()`. */
  private async trySummarizeHandle(handle: CursorAgentHandle, signal: AbortSignal): Promise<boolean> {
    if (handle.summarize === undefined) return false
    let sumRun: CursorRunHandle | undefined
    let cancelSent = false
    const onAbort = (): void => {
      if (sumRun === undefined || cancelSent) return
      cancelSent = true
      void sumRun.cancel().catch((error: unknown) => {
        this.ctx.logger.warn(`cursor agent loop: cancelling summarize run failed: ${errorChain(error)}`)
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const isAborted = (): boolean => signal.aborted
    try {
      sumRun = await handle.summarize()
      if (isAborted()) {
        onAbort()
        throw signal.reason
      }
      let sawError = false
      for await (const event of sumRun.stream()) {
        if (isAborted()) {
          onAbort()
          throw signal.reason
        }
        if (event.type === 'status' && (event.status === 'ERROR' || event.status === 'EXPIRED' || event.status === 'CANCELLED')) {
          sawError = true
        }
      }
      return !sawError
    } catch (error: unknown) {
      if (signal.aborted) throw error
      this.ctx.logger.warn(`cursor agent loop: summarize recovery failed: ${errorChain(error)}`)
      return false
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** Execute one step as one Cursor run, mirroring its tools into the Session log. */
  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const phase = this.phase
    const { turn, abort: { signal } } = phase
    let currentStep = phase.step
    signal.throwIfAborted()

    const currentMessageIds = new Set(decision.messages.map(message => message.id))
    for (const message of decision.messages) {
      this.session.append('user/message', message, { surfaceOp: 'append' })
    }
    this.logRequest(decision.selection)
    const attachments = this.loopCtx.get('attachments')
    const payload = await buildPromptPayload(
      decision.messages,
      attachments,
      this.services.promptImageTarget,
      signal,
      (message) => { this.ctx.logger.warn(message) },
    )
    signal.throwIfAborted()
    if (payload.text.length === 0 && payload.images.length === 0) return { kind: 'completed' }

    const cwd = this.services.defaultCwd ?? this.session.header.cwd ?? process.cwd()
    const resolver = this.loopCtx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)
    const llm = this.loopCtx.get('llm')
    if (resolver !== undefined && llm !== undefined && !resolver.supportsFast(decision.selection.model)) {
      // Ensure dynamic discovery has populated parameter metadata (including
      // `fast`) before resolving a model absent from the static fallback table.
      try {
        await llm.resolveModelInfo(decision.selection.provider, decision.selection.model)
      } catch {
        // Fallback resolution below handles unlisted or offline models cleanly.
      }
      signal.throwIfAborted()
    }
    const fastMode = this.projections.fastState().enabled
    const modelSpec = resolver !== undefined
      ? resolver.resolveModelSelection(decision.selection.model, decision.selection.reasoningEffort, { fastMode })
      : defaultModelSpec(decision.selection.model, decision.selection.reasoningEffort)
    let currentBound = await this.acquireHandle(modelSpec, cwd, currentMessageIds)
    signal.throwIfAborted()
    const planActive = this.projections.planState().active
    const mode: CursorAgentMode = planActive ? 'plan' : 'agent'
    const formatRequestText = (bootstrapPrefix: string | undefined, text: string): string => {
      const baseText = bootstrapPrefix === undefined ? text : `${bootstrapPrefix}\n\n${text}`
      return planActive && this.services.runtime === 'local'
        ? `${PLAN_MODE_PROMPT_HINT}\n\n${baseText}`
        : baseText
    }
    const initialRequestText = formatRequestText(currentBound.bootstrapPrefix, payload.text)
    let nextInvocation:
      | { readonly kind: 'send'; readonly input: CursorPromptInput }
      | { readonly kind: 'resume-turn' } = {
        kind: 'send',
        input: payload.images.length > 0
          ? { text: initialRequestText, images: payload.images }
          : initialRequestText,
      }

    let interactiveWaitCount = 0
    const planReviewState = {
      handledInteractively: false,
      approved: false,
      dismissed: false,
    }
    const reviewedPlanCallIds = new Set<string>()
    let fallbackCreatePlan: { readonly callId: ToolCallId; readonly plan: string } | undefined
    let cancelDismissedRun: (() => void) | undefined
    const loggedExitPlanCallIds = new Set<string>()
    const customTools: CursorCustomTools | undefined = planActive && this.services.runtime === 'local'
      ? buildPlanModeCustomTools({
        ctx: this.loopCtx,
        agent: this,
        signal,
        resolveLoggedCallId: rawCallId =>
          rawCallId !== undefined && loggedExitPlanCallIds.has(rawCallId) ? asToolCallId(rawCallId) : undefined,
        onInteractiveWaitStart: () => { interactiveWaitCount += 1 },
        onInteractiveWaitEnd: () => { interactiveWaitCount = Math.max(0, interactiveWaitCount - 1) },
        onApproved: (_plan, callId) => {
          planReviewState.handledInteractively = true
          planReviewState.approved = true
          if (callId !== undefined) reviewedPlanCallIds.add(callId)
          this.session.append('plan/mode', { active: false })
        },
        onDismissed: (callId) => {
          planReviewState.handledInteractively = true
          planReviewState.dismissed = true
          if (callId !== undefined) reviewedPlanCallIds.add(callId)
          cancelDismissedRun?.()
        },
        onRevise: (_feedback, callId) => {
          planReviewState.handledInteractively = true
          if (callId !== undefined) reviewedPlanCallIds.add(callId)
        },
      })
      : undefined

    let stepNeedsAdvance = false
    const advanceStepIfNeeded = (): void => {
      if (!stepNeedsAdvance) return
      this.session.append('step/end', { turn, step: currentStep })
      currentStep += 1
      phase.step = currentStep
      this.session.append('step/start', { turn, step: currentStep })
      stepNeedsAdvance = false
    }
    const commitSegment = (attempt: AssistantStreamAttempt, interrupted?: true): void => {
      const content = interrupted === true ? attempt.interruptedBlocks() : attempt.blocks()
      const message = createAssistantMessage({
        content,
        source: {
          provider: decision.selection.provider,
          model: decision.selection.model,
          ...attempt.replayState === undefined ? {} : { replayState: attempt.replayState },
        },
      })
      attempt.settle('assistant/message', () => this.session.append('assistant/message', {
        turn,
        step: attempt.step,
        message,
        ...interrupted === true ? { interrupted: true as const } : {},
        ...attempt.usage === undefined ? {} : { usage: attempt.usage },
        stream: attempt.stream,
      }, { surfaceOp: 'append' }).seq)
    }

    const settlePlanTransition = async (): Promise<void> => {
      if (planReviewState.approved) {
        this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [createPlanApprovedNotice()])
        return
      }
      if (!planActive || planReviewState.dismissed || fallbackCreatePlan === undefined) {
        return
      }
      if (reviewedPlanCallIds.has(fallbackCreatePlan.callId)) return
      reviewedPlanCallIds.add(fallbackCreatePlan.callId)
      const outcome = await runPlanReview({
        ctx: this.loopCtx,
        agent: this,
        plan: fallbackCreatePlan.plan,
        callId: fallbackCreatePlan.callId,
        signal,
      })
      signal.throwIfAborted()
      if (outcome.kind === 'approved') {
        this.session.append('plan/mode', { active: false })
        this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [createPlanApprovedNotice()])
      } else if (outcome.kind === 'revise') {
        planReviewState.handledInteractively = true
        this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [createPlanRevisionNotice(outcome.feedback)])
      } else if (outcome.kind === 'dismissed') {
        planReviewState.dismissed = true
      }
    }

    let transientRetries = 0
    let checkpointRecoveries = 0

    while (true) {
      let live: AssistantStreamAttempt | undefined
      let committedSegments = 0
      const toolDescriptions = new Map<string, string>()
      let lastTool: CursorLastToolSnapshot | undefined
      const heldCreatePlans = new Map<string, {
        readonly callId: string
        name: string
        args: unknown
        source?: CursorToolSource
      }>()
      const mirroredCreatePlanCallIds = new Set<string>()

      const ensureLive = (allowStepAdvance = true): AssistantStreamAttempt => {
        if (live === undefined) {
          if (allowStepAdvance) advanceStepIfNeeded()
          live = new AssistantStreamAttempt(
            this.session.id,
            ++this.assistantAttemptCounter,
            () => ++this.assistantStreamRevision,
            turn,
            currentStep,
            (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
          )
          live.start()
        }
        return live
      }

      const mapper = new CursorEventMapper({
        chunk: (chunk) => {
          if (live === undefined && chunk.type === 'finish') {
            if (chunk.reason.kind === 'stop' && committedSegments > 0) return
            if (chunk.reason.kind === 'aborted') return
            // Attach terminal error attempts to the current step instead of opening an empty phantom step.
            if (chunk.reason.kind === 'error') {
              ensureLive(false).push(chunk)
              return
            }
          }
          ensureLive().push(chunk)
        },
        beforeToolCall: () => {
          if (live === undefined) return
          if (live.blocks().length === 0) return
          live.push({ type: 'finish', reason: { kind: 'stop' } })
          commitSegment(live)
          committedSegments += 1
          live = undefined
        },
        toolCall: (callId: ToolCallId, name: string, argsJson: string) => {
          if (name === EXIT_PLAN_MODE_TOOL) loggedExitPlanCallIds.add(callId)
          toolDescriptions.set(callId, describeToolCall(name, argsJson))
          this.session.append('tool/call', { turn, step: currentStep, callId, name, arguments: argsJson })
        },
        toolResult: (callId: ToolCallId, output: string, isError: boolean, meta) => {
          const message = createToolResultMessage({
            callId,
            content: [{ type: 'text', text: output }],
            isError,
          })
          this.session.append('tool/result', {
            turn,
            step: currentStep,
            message,
            ...isError ? { error: { name: 'CursorToolError', code: 'TOOL_ERROR', reason: output } } : {},
          }, { surfaceOp: 'append' })
          const detail = toolDescriptions.get(callId)
          toolDescriptions.delete(callId)
          lastTool = {
            name: meta?.name ?? 'tool',
            ...detail === undefined ? {} : { detail },
            resultBytes: meta?.rawBytes ?? output.length,
          }
          if (!mapper.hasPendingTools) stepNeedsAdvance = true
        },
        debug: (message: string) => { this.ctx.logger.debug(`cursor agent loop: ${message}`) },
      })

      const rememberCreatePlan = (callId: string, args: unknown): void => {
        if (!planActive || planReviewState.approved || planReviewState.dismissed) return
        const extracted = extractPlanArg(args)
        if (extracted === undefined) return
        fallbackCreatePlan = { callId: asToolCallId(callId), plan: extracted }
      }
      const holdCreatePlan = (
        callId: string,
        name: string,
        args: unknown,
        source: CursorToolSource | undefined,
      ): void => {
        heldCreatePlans.set(callId, {
          callId,
          name,
          args,
          ...source === undefined ? {} : { source },
        })
      }
      const flushHeldCreatePlan = (callId: string, extraArgs?: unknown): void => {
        const held = heldCreatePlans.get(callId)
        if (held === undefined) return
        heldCreatePlans.delete(callId)
        const args = extractPlanArg(extraArgs) !== undefined
          ? extraArgs
          : extractPlanArg(held.args) !== undefined
            ? held.args
            : fallbackCreatePlan?.callId === asToolCallId(callId)
              ? { plan: fallbackCreatePlan.plan }
              : held.args
        rememberCreatePlan(callId, args)
        mirroredCreatePlanCallIds.add(callId)
        mapper.handle({
          type: 'tool-start',
          callId: held.callId,
          name: held.name,
          args,
          ...held.source === undefined ? {} : { source: held.source },
        })
      }
      const flushAllHeldCreatePlans = (): void => {
        for (const callId of [...heldCreatePlans.keys()]) flushHeldCreatePlan(callId)
      }
      const mirrorCursorEvent = (event: CursorRawEvent): void => {
        if (event.type === 'tool-start' && isCreatePlanInvocation(event.name, event.source)) {
          rememberCreatePlan(event.callId, event.args)
          if (mirroredCreatePlanCallIds.has(event.callId)) return
          if (extractPlanArg(event.args) === undefined) {
            holdCreatePlan(event.callId, event.name, event.args, event.source)
            return
          }
          heldCreatePlans.delete(event.callId)
          mirroredCreatePlanCallIds.add(event.callId)
          mapper.handle(event)
          return
        }
        if (event.type === 'tool-starts') {
          const ready: Array<(typeof event.calls)[number]> = []
          for (const call of event.calls) {
            if (!isCreatePlanInvocation(call.name, call.source)) {
              ready.push(call)
              continue
            }
            rememberCreatePlan(call.callId, call.args)
            if (mirroredCreatePlanCallIds.has(call.callId)) continue
            if (extractPlanArg(call.args) === undefined) {
              holdCreatePlan(call.callId, call.name, call.args, call.source)
              continue
            }
            heldCreatePlans.delete(call.callId)
            mirroredCreatePlanCallIds.add(call.callId)
            ready.push(call)
          }
          const [firstReady] = ready
          if (firstReady === undefined) return
          mapper.handle(ready.length === 1
            ? { type: 'tool-start', ...firstReady }
            : { type: 'tool-starts', calls: ready })
          return
        }
        if (event.type === 'tool-end' && (heldCreatePlans.has(event.callId) || isCreatePlanInvocation(event.name, event.source))) {
          rememberCreatePlan(event.callId, event.args)
          if (!mirroredCreatePlanCallIds.has(event.callId)) {
            const held = heldCreatePlans.get(event.callId)
            holdCreatePlan(
              event.callId,
              event.name,
              extractPlanArg(event.args) !== undefined ? event.args : (held?.args ?? event.args),
              event.source ?? held?.source,
            )
            flushHeldCreatePlan(event.callId, event.args)
          }
        }
        mapper.handle(event)
      }

      let run: CursorRunHandle | undefined
      let cancelSent = false
      const onAbort = (): void => {
        if (run === undefined || cancelSent) return
        cancelSent = true
        void run.cancel().catch((error: unknown) => {
          this.ctx.logger.warn(`cursor agent loop: cancelling the run failed: ${errorChain(error)}`)
        })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cancelDismissedRun = onAbort
      const isAborted = (): boolean => signal.aborted
      let runAcquired = false
      try {
        const baseCallOptions = {
          ...this.selectionOverrides(modelSpec, currentBound.hadCustomParams),
          ...customTools === undefined
            ? {}
            : { customTools, isWaitingForUser: () => interactiveWaitCount > 0 },
        }
        if (nextInvocation.kind === 'resume-turn' && currentBound.handle.resumeTurn !== undefined) {
          run = await currentBound.handle.resumeTurn(baseCallOptions)
        } else if (nextInvocation.kind === 'send') {
          run = await currentBound.handle.send(nextInvocation.input, { ...baseCallOptions, mode })
        } else {
          run = await currentBound.handle.send(initialRequestText, { ...baseCallOptions, mode })
        }
        runAcquired = true
        if (isAborted()) {
          onAbort()
          throw signal.reason
        }
        for await (const event of run.stream()) {
          if (isAborted()) break
          mirrorCursorEvent(event)
        }
        flushAllHeldCreatePlans()
        this.settleCursorRun(mapper, isAborted, planReviewState.dismissed)
      } catch (error: unknown) {
        flushAllHeldCreatePlans()
        if (isAborted()) {
          // Always settle pending mirrored tool calls even when `live` was already
          // committed before the tool started; otherwise `step/end` leaves open tools.
          mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
        } else if (planReviewState.dismissed && runAcquired) {
          mapper.succeedLocalCancel()
        } else if (runAcquired) {
          mapper.fail(failureOf(error))
        } else {
          throw error
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }

      if (isAborted()) {
        const abortedLive = live
        if (abortedLive !== undefined) {
          const content = abortedLive.interruptedBlocks()
          if (content.length > 0) {
            commitSegment(abortedLive, true)
            committedSegments += 1
          } else {
            abortedLive.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
              turn,
              step: abortedLive.step,
              stream: abortedLive.stream,
            }).seq)
          }
        }
        throw signal.reason
      }

      if (live === undefined && committedSegments > 0) {
        await settlePlanTransition()
        return { kind: 'completed' }
      }
      const activeLive = live ?? (() => {
        const created = ensureLive()
        created.push({ type: 'finish', reason: { kind: 'stop' } })
        return created
      })()
      const finish = activeLive.finish
      if (finish.kind === 'error') {
        activeLive.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
          turn,
          step: activeLive.step,
          stream: activeLive.stream,
        }).seq)

        const rawErrorCode = mapper.terminalErrorCode
        const failureKind = classifyCursorFailure(finish.failure, rawErrorCode, lastTool)
        if (
          failureKind === 'transient'
          && transientRetries < this.services.recovery.maxTransientRetries
          && currentBound.handle.resumeTurn !== undefined
        ) {
          const delayMs = this.services.recovery.retryBaseDelayMs * (2 ** transientRetries)
          transientRetries += 1
          this.ctx.logger.warn(
            `cursor agent loop: transient ${finish.failure.code} failure; retrying via resumeTurn (${String(transientRetries)}/${String(this.services.recovery.maxTransientRetries)}) after ${String(delayMs)} ms`,
          )
          await sleepAbortable(delayMs, signal)
          signal.throwIfAborted()
          stepNeedsAdvance = true
          nextInvocation = { kind: 'resume-turn' }
          continue
        }

        if (
          failureKind === 'resource-exhausted'
          && checkpointRecoveries < this.services.recovery.maxCheckpointRecoveries
        ) {
          checkpointRecoveries += 1
          this.ctx.logger.warn(
            `cursor agent loop: ${rawErrorCode ?? finish.failure.code} failure; attempting in-turn checkpoint recovery (${String(checkpointRecoveries)}/${String(this.services.recovery.maxCheckpointRecoveries)})`,
          )
          const summarized = await this.trySummarizeHandle(currentBound.handle, signal)
          signal.throwIfAborted()
          if (summarized) {
            const notice = createRecoveryNotice({
              failure: finish.failure,
              ...rawErrorCode === undefined ? {} : { rawErrorCode },
              strategy: 'summarize',
              ...lastTool === undefined ? {} : { lastTool },
            })
            stepNeedsAdvance = true
            advanceStepIfNeeded()
            this.session.append('user/message', notice, { surfaceOp: 'append' })
            const noticeText = notice.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
            nextInvocation = { kind: 'send', input: formatRequestText(undefined, noticeText) }
            continue
          }

          // Summarize failed or is unavailable: the Cursor checkpoint is poisoned, so switch to a clean agent.
          currentBound = await this.recreateHandle(modelSpec, cwd)
          signal.throwIfAborted()
          const notice = createRecoveryNotice({
            failure: finish.failure,
            ...rawErrorCode === undefined ? {} : { rawErrorCode },
            strategy: 'recreate',
            ...lastTool === undefined ? {} : { lastTool },
          })
          stepNeedsAdvance = true
          advanceStepIfNeeded()
          this.session.append('user/message', notice, { surfaceOp: 'append' })
          const noticeText = notice.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
          nextInvocation = { kind: 'send', input: formatRequestText(currentBound.bootstrapPrefix, noticeText) }
          continue
        }

        throw LlmError.fromFailure(finish.failure)
      }

      commitSegment(activeLive)
      committedSegments += 1
      if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }
      await settlePlanTransition()
      return { kind: 'completed' }
    }
  }

  /* jscpd:ignore-end */
  /**
   * Settle the mapper after a Cursor run ends. A user abort is an aborted
   * finish. Dismissing a plan review cancels the Cursor run so the turn can
   * end, and that local cancel is a successful stop. Any other `CANCELLED`
   * status remains a failure.
   * @param mapper - mapper for the run that just ended.
   * @param isAborted - whether the DSH turn signal is aborted.
   * @param dismissed - whether the user dismissed the plan review.
   */
  private settleCursorRun(
    mapper: CursorEventMapper,
    isAborted: () => boolean,
    dismissed: boolean,
  ): void {
    if (isAborted()) mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
    else if (dismissed) mapper.succeedLocalCancel()
    else mapper.succeed()
  }

  /** Per-send model and parameter override; forwards reasoning effort changes on live handles. */
  private selectionOverrides(
    modelSpec: CursorModelSelectionSpec,
    hadCustomParams: boolean,
  ): {
    readonly modelId?: string
    readonly modelParams?: readonly CursorModelParam[]
    readonly maxMode?: boolean
  } {
    const hasParams = modelSpec.params !== undefined && modelSpec.params.length > 0
    const needsOverride = hasParams
      || modelSpec.maxMode !== undefined
      || hadCustomParams
      || this.services.modelSwitchPolicy === 'pass-through'
    if (!needsOverride) return {}
    return {
      modelId: modelSpec.id,
      ...hasParams ? { modelParams: modelSpec.params } : {},
      ...modelSpec.maxMode === undefined ? {} : { maxMode: modelSpec.maxMode },
    }
  }

}
