/**
 * Codex-driven Agent: queues turns and step-boundary input like the default
 * loop, drives each step through a persistent Codex thread on the long-lived
 * `codex app-server` process, mirrors Codex tools into DSH's native card
 * formats, and bridges interactive questions, approvals, and Plan Mode.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/agent
 */

/* jscpd:ignore-start -- shared driver imports match the Cursor, Comagic, and default loops. */
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { isAttachmentError } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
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
import type { LlmCallConfig, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
  errorChain,
  fileHandleText,
} from '@deepseek-ai/dsh-llm'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { RequestContext, Session, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
/* jscpd:ignore-end */
import {
  CodexThreadMissingError,
  type CodexAppServerBackend,
  type CodexThreadParams,
  type CodexTurnHandle,
  type CodexUserInput,
} from './codex-client.ts'
import { isCodexExecSigkillError, PENDING_EXEC_THREAD_ID } from './codex-exec-client.ts'
import type {
  CodexPermissionMode,
  CodexPromptImageTargetConfig,
  CodexReasoningSummary,
  CodexRecoveryConfig,
  CodexSandboxMode,
} from './config.ts'
import { CodexEventMapper } from './event-mapper.ts'
import { ASK_USER_QUESTION_TOOL, createCodexInteractionHandler } from './interaction-bridge.ts'
import { CodexLoopInbox, type InboxProjectionState } from './inbox.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import {
  EXIT_PLAN_MODE_TOOL,
  buildCollaborationMode,
  createPlanApprovedNotice,
  createPlanRevisionNotice,
  normalizePlanMarkdown,
  runPlanReview,
  type CodexPlanState,
} from './plan-mode.ts'
import {
  classifyCodexFailure,
  createExecSigkillContinuationNotice,
  failureOfError,
  isTurnNotSteerableError,
  sleepAbortable,
} from './recovery.ts'
import { buildBootstrapPrefix, type CodexSessionBindings } from './session-binding.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxProjectionState
  /** Committed `plan/mode` state folded from the Session log. */
  readonly planState: () => CodexPlanState
}

/** Runtime collaborators the agent needs in addition to its loop context. */
export interface CodexLoopAgentServices {
  /** Durable Session-to-Codex-thread bindings. */
  readonly bindings: CodexSessionBindings
  /** Long-lived Codex app-server backend. */
  readonly backend: CodexAppServerBackend
  /** Provider route recorded in request headers. */
  readonly provider: string
  /** Model used when the Session has no selection. */
  readonly defaultModel: string
  /** Default reasoning effort when the Session has not selected one. */
  readonly defaultReasoningEffort: string | undefined
  /** Reasoning summary mode passed to `turn/start`. */
  readonly reasoningSummary: CodexReasoningSummary
  /** Permission and approval routing policy. */
  readonly permissionMode: CodexPermissionMode
  /** Sandbox mode under `on-request` and `never`. */
  readonly sandbox: CodexSandboxMode
  /** Optional service tier override. */
  readonly serviceTier: string | undefined
  /** Working directory override; the Session header or process directory wins otherwise. */
  readonly defaultCwd: string | undefined
  /** Whether mid-turn `steer` attempts `turn/steer` on the live Codex turn. */
  readonly enableTurnSteer: boolean
  /** Bound on the replayed history prefix after a rebind. */
  readonly bootstrapHistoryMaxChars: number
  /** In-turn transient retry and automatic compaction policy. */
  readonly recovery: CodexRecoveryConfig
  /** Compression budget when projecting user-attached images for `localImage`. */
  readonly promptImageTarget: CodexPromptImageTargetConfig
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

/** Temporary image files materialized for one Codex turn and cleaned up afterwards. */
interface MaterializedInputs {
  readonly inputs: CodexUserInput[]
  readonly tempPaths: readonly string[]
}

const IMAGE_TEMP_ROOT = join(tmpdir(), 'dsh-codex-images')

function extensionForMediaType(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case 'image/png': return '.png'
    case 'image/jpeg':
    case 'image/jpg': return '.jpg'
    case 'image/webp': return '.webp'
    case 'image/gif': return '.gif'
    default: return '.png'
  }
}

/** Read and project one user-attached image into a temporary local file for Codex `localImage`. */
async function materializePromptImage(
  attachments: AttachmentStore,
  ref: Parameters<AttachmentStore['readImage']>[0],
  target: CodexPromptImageTargetConfig,
  signal: AbortSignal,
): Promise<string> {
  let bytes: Uint8Array
  let mediaType: string
  if (typeof attachments.readImageRequest === 'function') {
    const requestTarget: ImageRequestTarget = {
      width: target.maxDimension,
      height: target.maxDimension,
      maxImageBytes: target.maxBytes,
      imageTargetBytes: target.targetBytes,
    }
    try {
      const projected = await attachments.readImageRequest(ref, requestTarget, signal)
      bytes = projected.data
      mediaType = projected.mediaType
    } catch (error: unknown) {
      if (signal.aborted) throw error
      if (!isAttachmentError(error) || error.code !== 'ATTACHMENT_PROJECTION_UNSUPPORTED') throw error
      const stored = await attachments.readImage(ref, signal)
      bytes = stored.data
      mediaType = stored.ref.mediaType
    }
  } else {
    const stored = await attachments.readImage(ref, signal)
    bytes = stored.data
    mediaType = stored.ref.mediaType
  }
  await mkdir(IMAGE_TEMP_ROOT, { recursive: true })
  const filePath = join(IMAGE_TEMP_ROOT, `${randomUUID()}${extensionForMediaType(mediaType)}`)
  await writeFile(filePath, bytes, { mode: 0o600 })
  return filePath
}

/** Build ordered Codex `UserInput` items from admitted DSH user messages. */
async function buildUserInputs(
  messages: readonly UserMessage[],
  attachments: AttachmentStore | undefined,
  promptImageTarget: CodexPromptImageTargetConfig,
  signal: AbortSignal,
  warn: (message: string) => void,
): Promise<MaterializedInputs> {
  const inputs: CodexUserInput[] = []
  const tempPaths: string[] = []
  for (const message of messages) {
    const textParts: string[] = []
    const flushText = (): void => {
      const joined = textParts.join('\n').trim()
      textParts.length = 0
      if (joined.length > 0) {
        inputs.push({ type: 'text', text: joined, text_elements: [] })
      }
    }
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          textParts.push(block.text)
          break
        case 'file': {
          const hostPath = attachments?.fileHostPath(block.attachment)
          textParts.push(fileHandleText(block.attachment, hostPath))
          break
        }
        case 'image': {
          if (attachments !== undefined && block.offloaded !== true) {
            try {
              const path = await materializePromptImage(attachments, block.attachment, promptImageTarget, signal)
              tempPaths.push(path)
              flushText()
              inputs.push({ type: 'localImage', path })
              break
            } catch (error: unknown) {
              if (signal.aborted) throw error
              warn(`codex agent loop: failed to project image attachment ${block.attachment.attachmentId}: ${errorChain(error)}`)
            }
          }
          textParts.push(`[Attached image: ${block.attachment.name ?? 'unnamed'}]`)
          break
        }
        default:
          break
      }
    }
    flushText()
  }
  return { inputs, tempPaths }
}

/** Remove temporary image files materialized for one Codex turn. */
async function cleanupTempPaths(paths: readonly string[]): Promise<void> {
  await Promise.all(paths.map(path => rm(path, { force: true }).catch((_rmError: unknown) => {
    // Temp file cleanup is best-effort after the turn ends.
  })))
}

/* jscpd:ignore-start -- cancellation cause extraction matches the default loop. */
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
/* jscpd:ignore-end */

/** Drives one Session through persistent Codex app-server threads. */
export class CodexLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: CodexLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  /** Active Codex turn handle when a turn is currently streaming, used for `turn/steer`. */
  private activeTurn: CodexTurnHandle | undefined
  /** Whether the preceding Codex turn used `collaborationMode: "plan"`. */
  private lastTurnUsedPlanMode = false
  private readonly planState: () => CodexPlanState

  constructor(
    private readonly loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
    private readonly services: CodexLoopAgentServices,
  ) {
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new CodexLoopInbox(projections.inbox, session, this.dispatch)
    this.planState = projections.planState
    this.phase = { kind: 'idle', lastTurn }
  }

  /* jscpd:ignore-start -- phase transitions and status publication are the shared lifecycle contract. */
  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    if (
      this.services.enableTurnSteer
      && resolvedTarget === 'next-step'
      && wakeup
      && this.phase.kind === 'running'
      && !this.phase.abort.signal.aborted
      && this.activeTurn !== undefined
    ) {
      void this.trySteerActiveTurn(message, this.activeTurn, this.phase.abort.signal)
      return
    }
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
   * Submit steering for the active turn or the nearest step boundary.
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

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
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
      const cause = abortedCancelCause(signal)
      turnEnds = cause === undefined
        ? { kind: 'error', error: failureOfError(error) }
        : { kind: 'aborted', reason: cause }
      try {
        this.inbox.returnClaims()
      } catch (returnError: unknown) {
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
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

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
  /* jscpd:ignore-end */

  /** Attempt to inject steering input into the currently running Codex turn, falling back to inbox queuing. */
  private async trySteerActiveTurn(
    message: UserMessage,
    handle: CodexTurnHandle,
    signal: AbortSignal,
  ): Promise<void> {
    const attachments = this.loopCtx.get('attachments')
    let materialized: MaterializedInputs | undefined
    try {
      materialized = await buildUserInputs(
        [message],
        attachments,
        this.services.promptImageTarget,
        signal,
        (text) => { this.ctx.logger.warn(text) },
      )
      if (materialized.inputs.length === 0) return
      await handle.steer(materialized.inputs)
      this.session.append('user/message', message, { surfaceOp: 'append' })
    } catch (error: unknown) {
      if (!isTurnNotSteerableError(error)) {
        this.ctx.logger.debug(`codex agent loop: turn/steer failed, queuing for next step: ${errorChain(error)}`)
      }
      if (!this.lifetimeSignal.aborted) {
        this.inbox.splice('next-step', Infinity, 0, [message])
        this.wakeDriver(false)
      }
    } finally {
      if (materialized !== undefined) {
        void cleanupTempPaths(materialized.tempPaths)
      }
    }
  }

  /* jscpd:ignore-start -- shared step framing and segment settlement mirror the Cursor and Comagic drivers. */
  /** Execute one step as one Codex app-server turn with recovery and Plan Mode review. */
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
    const materialized = await buildUserInputs(
      decision.messages,
      attachments,
      this.services.promptImageTarget,
      signal,
      (text) => { this.ctx.logger.warn(text) },
    )
    signal.throwIfAborted()
    if (materialized.inputs.length === 0) {
      await cleanupTempPaths(materialized.tempPaths)
      return { kind: 'completed' }
    }

    const cwd = this.services.defaultCwd ?? this.session.header.cwd ?? process.cwd()
    const resolvedEffort = decision.selection.reasoningEffort ?? this.services.defaultReasoningEffort
    const threadParams: CodexThreadParams = {
      cwd,
      model: decision.selection.model,
      permissionMode: this.services.permissionMode,
      sandbox: this.services.sandbox,
      ...this.services.serviceTier === undefined ? {} : { serviceTier: this.services.serviceTier },
    }

    let live: AssistantStreamAttempt | undefined
    let committedSegments = 0
    const ensureLive = (): AssistantStreamAttempt => {
      if (live === undefined) {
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

    const advanceStep = (): void => {
      this.session.append('step/end', { turn, step: currentStep })
      currentStep += 1
      phase.step = currentStep
      this.session.append('step/start', { turn, step: currentStep })
    }

    const commitSegment = (attempt: AssistantStreamAttempt, interrupted?: true): void => {
      const content = interrupted === true ? attempt.interruptedBlocks() : attempt.blocks()
      const message = createAssistantMessage({
        content,
        source: { provider: decision.selection.provider, model: decision.selection.model },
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

    const flushPrecedingAssistant = (): void => {
      if (live === undefined) return
      if (live.blocks().length === 0) return
      live.push({ type: 'finish', reason: { kind: 'stop' } })
      const committed = live
      commitSegment(committed)
      committedSegments += 1
      live = undefined
    }

    const logMirroredToolCall = (callId: ToolCallId, name: string, argsJson: string): void => {
      this.session.append('tool/call', { turn, step: currentStep, callId, name, arguments: argsJson })
    }

    const logMirroredToolResult = (callId: ToolCallId, output: string, isError: boolean, meta?: JsonValue): void => {
      const message = createToolResultMessage({
        callId,
        content: [{ type: 'text', text: output }],
        isError,
      })
      this.session.append('tool/result', {
        turn,
        step: currentStep,
        message,
        ...isError ? { error: { name: 'CodexToolError', code: 'TOOL_ERROR', reason: output } } : {},
        ...meta === undefined ? {} : { meta },
      }, { surfaceOp: 'append' })
    }

    const planActive = this.planState().active
    const collaborationMode = planActive || this.lastTurnUsedPlanMode
      ? buildCollaborationMode(planActive, decision.selection.model, resolvedEffort)
      : undefined

    const runAttempt = async (
      threadId: string,
      inputs: readonly CodexUserInput[],
      shouldDeferFailure: (error: unknown, producedOutput: boolean) => boolean,
      onThreadStarted?: (resolvedThreadId: string) => void,
    ): Promise<{ readonly mapper: CodexEventMapper; readonly producedOutput: boolean }> => {
      let producedOutput = false
      let currentHandle: CodexTurnHandle | undefined
      const mapper = new CodexEventMapper({
        chunk: (chunk) => {
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
            producedOutput = true
          }
          if (live === undefined && chunk.type === 'finish') {
            if (chunk.reason.kind === 'stop' && committedSegments > 0) return
            if (chunk.reason.kind === 'aborted') return
            if (chunk.reason.kind === 'error') {
              ensureLive().push(chunk)
              return
            }
          }
          ensureLive().push(chunk)
        },
        beforeToolCall: () => {
          producedOutput = true
          flushPrecedingAssistant()
        },
        toolCall: logMirroredToolCall,
        toolResult: logMirroredToolResult,
        debug: (message: string) => { this.ctx.logger.debug(`codex agent loop: ${message}`) },
      })

      const interactionHandler = createCodexInteractionHandler({
        ctx: this.loopCtx,
        agent: this,
        permissionMode: this.services.permissionMode,
        signal,
        onInteractiveWaitStart: () => { currentHandle?.pauseStallWatchdog() },
        onInteractiveWaitEnd: () => { currentHandle?.resumeStallWatchdog() },
        onQuestionCall: (callId, argsJson) => {
          flushPrecedingAssistant()
          logMirroredToolCall(callId, ASK_USER_QUESTION_TOOL, argsJson)
        },
        onQuestionResult: (callId, output, isError) => {
          logMirroredToolResult(callId, output, isError)
        },
      })

      let interruptSent = false
      const onAbort = (): void => {
        if (currentHandle === undefined || interruptSent) return
        interruptSent = true
        void currentHandle.interrupt().catch((error: unknown) => {
          this.ctx.logger.warn(`codex agent loop: interrupting turn failed: ${errorChain(error)}`)
        })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const isAborted = (): boolean => signal.aborted
      try {
        currentHandle = await this.services.backend.startTurn({
          threadId,
          input: inputs,
          cwd,
          model: decision.selection.model,
          ...resolvedEffort === undefined ? {} : { effort: resolvedEffort },
          summary: this.services.reasoningSummary,
          permissionMode: this.services.permissionMode,
          sandbox: this.services.sandbox,
          ...this.services.serviceTier === undefined ? {} : { serviceTier: this.services.serviceTier },
          ...collaborationMode === undefined ? {} : { collaborationMode },
          onServerRequest: interactionHandler,
          signal,
        })
        this.activeTurn = currentHandle
        if (isAborted()) {
          onAbort()
          throw signal.reason
        }
        for await (const event of currentHandle.stream()) {
          if (isAborted()) break
          if (event.type === 'thread-started') {
            onThreadStarted?.(event.threadId)
          }
          mapper.handle(event)
        }
        if (isAborted()) mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
        else mapper.succeed()
        return { mapper, producedOutput }
      } catch (error: unknown) {
        if (isAborted()) mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
        else if (!shouldDeferFailure(error, producedOutput)) mapper.fail(failureOfError(error))
        throw error
      } finally {
        if (this.activeTurn === currentHandle) this.activeTurn = undefined
        signal.removeEventListener('abort', onAbort)
      }
    }

    let finalMapper: CodexEventMapper | undefined
    let pendingBind: Promise<void> = Promise.resolve()
    const persistThreadBinding = (threadId: string): void => {
      if (threadId.length === 0 || threadId === PENDING_EXEC_THREAD_ID) return
      pendingBind = pendingBind
        .then(() => this.services.bindings.record(this.session, threadId, decision.selection.model, cwd))
        .catch((bindError: unknown) => {
          this.ctx.logger.warn(`codex agent loop: persisting thread binding failed: ${errorChain(bindError)}`)
        })
    }
    try {
      const bound = await this.resolveOrStartThread(cwd, threadParams, currentMessageIds, signal)
      signal.throwIfAborted()
      const inputsWithBootstrap = (prefix: string | undefined): readonly CodexUserInput[] => {
        if (prefix === undefined) return materialized.inputs
        return [{ type: 'text', text: prefix, text_elements: [] }, ...materialized.inputs]
      }

      let activeThreadId = bound.threadId
      let activeInputs = inputsWithBootstrap(bound.bootstrapPrefix)
      persistThreadBinding(activeThreadId)
      let transientRetries = 0
      let compactRecoveries = 0
      let execSigkillContinuations = 0
      let missingThreadRebound = false

      for (;;) {
        let attemptResult: { readonly mapper: CodexEventMapper; readonly producedOutput: boolean }
        try {
          attemptResult = await runAttempt(
            activeThreadId,
            activeInputs,
            (error, producedOutput) => {
              if (producedOutput || committedSegments > 0) return false
              if (error instanceof CodexThreadMissingError && !missingThreadRebound) return true
              const bucket = classifyCodexFailure(failureOfError(error))
              return bucket === 'transient' && transientRetries < this.services.recovery.maxTransientRetries
            },
            (resolvedThreadId) => {
              if (resolvedThreadId !== activeThreadId) {
                activeThreadId = resolvedThreadId
                persistThreadBinding(resolvedThreadId)
              }
            },
          )
        } catch (error: unknown) {
          if (signal.aborted) throw error
          if (error instanceof CodexThreadMissingError && !missingThreadRebound && live === undefined && committedSegments === 0) {
            missingThreadRebound = true
            this.ctx.logger.warn(`codex agent loop: ${error.message}; recreating Codex thread for ${this.session.id}`)
            await this.services.bindings.clear(this.session.id)
            const rebound = await this.resolveOrStartThread(cwd, threadParams, currentMessageIds, signal)
            activeThreadId = rebound.threadId
            activeInputs = inputsWithBootstrap(rebound.bootstrapPrefix)
            persistThreadBinding(activeThreadId)
            continue
          }
          const failure = failureOfError(error)
          const bucket = classifyCodexFailure(failure)
          if (bucket === 'transient' && transientRetries < this.services.recovery.maxTransientRetries && live === undefined && committedSegments === 0) {
            transientRetries += 1
            const delayMs = this.services.recovery.retryBaseDelayMs * (2 ** (transientRetries - 1))
            this.ctx.logger.warn(`codex agent loop: transient error (${failure.code}), retrying attempt ${String(transientRetries)} after ${String(delayMs)} ms`)
            await sleepAbortable(delayMs, signal)
            // Re-ensure the thread is loaded in case the app-server respawned.
            const rebound = await this.resolveOrStartThread(cwd, threadParams, currentMessageIds, signal)
            activeThreadId = rebound.threadId
            activeInputs = inputsWithBootstrap(rebound.bootstrapPrefix)
            persistThreadBinding(activeThreadId)
            continue
          }
          if (
            isCodexExecSigkillError(error)
            && execSigkillContinuations < this.services.recovery.maxExecSigkillContinuations
            && activeThreadId.length > 0
            && activeThreadId !== PENDING_EXEC_THREAD_ID
          ) {
            execSigkillContinuations += 1
            if (live !== undefined) {
              const interruptedLive = live
              live = undefined
              const content = interruptedLive.interruptedBlocks()
              if (content.length > 0) {
                commitSegment(interruptedLive, true)
                committedSegments += 1
              } else {
                interruptedLive.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
                  turn,
                  step: interruptedLive.step,
                  stream: interruptedLive.stream,
                }).seq)
              }
            }
            const delayMs = this.services.recovery.retryBaseDelayMs * (2 ** (execSigkillContinuations - 1))
            this.ctx.logger.warn(
              `codex agent loop: codex exec exited with SIGKILL on thread ${activeThreadId}; continuing (${String(execSigkillContinuations)}/${String(this.services.recovery.maxExecSigkillContinuations)}) after ${String(delayMs)} ms`,
            )
            await pendingBind
            await sleepAbortable(delayMs, signal)
            signal.throwIfAborted()
            advanceStep()
            const notice = createExecSigkillContinuationNotice(
              execSigkillContinuations,
              this.services.recovery.maxExecSigkillContinuations,
              failure,
            )
            this.session.append('user/message', notice, { surfaceOp: 'append' })
            const noticeText = notice.content
              .flatMap(block => block.type === 'text' ? [block.text] : [])
              .join('\n')
            activeInputs = [{ type: 'text', text: noticeText, text_elements: [] }]
            continue
          }
          throw error
        }

        const failure = attemptResult.mapper.failure
        if (failure !== undefined && attemptResult.mapper.status === 'failed') {
          const bucket = classifyCodexFailure(failure)
          if (bucket === 'context-window' && compactRecoveries < this.services.recovery.maxCompactRecoveries) {
            compactRecoveries += 1
            this.ctx.logger.warn(`codex agent loop: context window exceeded on thread ${activeThreadId}; running thread/compact/start`)
            live = undefined
            await this.services.backend.compactThread(activeThreadId, signal)
            continue
          }
          if (
            bucket === 'transient'
            && transientRetries < this.services.recovery.maxTransientRetries
            && !attemptResult.producedOutput
            && committedSegments === 0
          ) {
            transientRetries += 1
            live = undefined
            const delayMs = this.services.recovery.retryBaseDelayMs * (2 ** (transientRetries - 1))
            await sleepAbortable(delayMs, signal)
            continue
          }
        }
        finalMapper = attemptResult.mapper
        break
      }

      this.lastTurnUsedPlanMode = planActive
      persistThreadBinding(activeThreadId)
      await pendingBind
    } catch (error: unknown) {
      await pendingBind
      if (signal.aborted) {
        this.settleAbortedAttempt(live, turn, commitSegment)
        throw signal.reason
      }
      const activeLive = live
      if (activeLive !== undefined) {
        activeLive.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
          turn,
          step: activeLive.step,
          stream: activeLive.stream,
        }).seq)
      }
      throw error
    } finally {
      await cleanupTempPaths(materialized.tempPaths)
    }

    if (signal.aborted) {
      this.settleAbortedAttempt(live, turn, commitSegment)
      throw signal.reason
    }

    if (live !== undefined) {
      const activeLive = live
      const finish = activeLive.finish
      if (finish.kind === 'error') {
        activeLive.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
          turn,
          step: activeLive.step,
          stream: activeLive.stream,
        }).seq)
        throw LlmError.fromFailure(finish.failure)
      }
      commitSegment(activeLive)
      committedSegments += 1
      live = undefined
    } else if (committedSegments === 0) {
      const created = ensureLive()
      created.push({ type: 'finish', reason: { kind: 'stop' } })
      commitSegment(created)
      committedSegments += 1
      live = undefined
    }

    // Bridge Plan Mode output into DSH's `exit_plan_mode` card and `askPlanReview`.
    if (planActive && finalMapper.collectedPlan !== undefined) {
      await this.presentPlanForReview(finalMapper.collectedPlan, turn, currentStep, signal)
    }

    return { kind: 'completed' }
  }
  /* jscpd:ignore-end */

  /** Mirror a collected Codex plan as `exit_plan_mode` and run DSH's Plan review flow. */
  private async presentPlanForReview(
    rawPlan: string,
    turn: number,
    step: number,
    signal: AbortSignal,
  ): Promise<void> {
    const plan = normalizePlanMarkdown(rawPlan)
    if (plan.length === 0) return
    const callId = brandString<ToolCallId>(`codex-plan-${randomUUID()}`)
    this.session.append('tool/call', {
      turn,
      step,
      callId,
      name: EXIT_PLAN_MODE_TOOL,
      arguments: JSON.stringify({ plan }),
    })
    const outcome = await runPlanReview({
      ctx: this.loopCtx,
      agent: this,
      plan,
      callId,
      signal,
    })
    switch (outcome.kind) {
      case 'approved': {
        this.session.append('plan/mode', { active: false })
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'Plan approved — leaving plan mode and carrying out the plan.' }],
          isError: false,
        })
        this.session.append('tool/result', { turn, step, message }, { surfaceOp: 'append' })
        this.inbox.append('next-step', createPlanApprovedNotice())
        return
      }
      case 'revise': {
        const text = outcome.feedback.trim().length === 0
          ? 'The user chose to keep planning; revise the plan.'
          : `The user chose to keep planning; feedback: ${outcome.feedback.trim()}`
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text }],
          isError: true,
        })
        this.session.append('tool/result', {
          turn,
          step,
          message,
          error: { name: 'PlanRevisionRequested', code: 'PLAN_REVISION', reason: text },
        }, { surfaceOp: 'append' })
        this.inbox.append('next-step', createPlanRevisionNotice(outcome.feedback))
        return
      }
      case 'dismissed': {
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'The user dismissed the plan review; plan mode remains active.' }],
          isError: false,
        })
        this.session.append('tool/result', { turn, step, message }, { surfaceOp: 'append' })
        return
      }
      case 'unavailable': {
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text: outcome.reason }],
          isError: true,
        })
        this.session.append('tool/result', {
          turn,
          step,
          message,
          error: { name: 'PlanReviewUnavailable', code: 'NO_PROVIDER', reason: outcome.reason },
        }, { surfaceOp: 'append' })
        return
      }
    }
  }

  /* jscpd:ignore-start -- aborted-attempt settlement matches the Cursor and Comagic drivers. */
  /** Persist the visible interrupted prefix, or an empty attempt, after cancellation. */
  private settleAbortedAttempt(
    live: AssistantStreamAttempt | undefined,
    turn: number,
    commitSegment: (attempt: AssistantStreamAttempt, interrupted?: true) => void,
  ): void {
    if (live === undefined) return
    const content = live.interruptedBlocks()
    if (content.length > 0) commitSegment(live, true)
    else {
      live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
        turn,
        step: live.step,
        stream: live.stream,
      }).seq)
    }
  }
  /* jscpd:ignore-end */

  /** Resume an existing persistent Codex thread or start a new one (with bootstrap prefix on rebind). */
  private async resolveOrStartThread(
    cwd: string,
    threadParams: CodexThreadParams,
    excludeMessageIds: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<{ readonly threadId: string; readonly bootstrapPrefix: string | undefined }> {
    const existing = await this.services.bindings.get(this.session.id)
    if (existing !== undefined && (existing.cwd ?? cwd) === cwd) {
      try {
        await this.services.backend.resumeThread(existing.codexThreadId, threadParams, signal)
        return { threadId: existing.codexThreadId, bootstrapPrefix: undefined }
      } catch (error: unknown) {
        if (!(error instanceof CodexThreadMissingError)) throw error
        this.ctx.logger.warn(`codex agent loop: ${error.message}; creating a new Codex thread for ${this.session.id}`)
        await this.services.bindings.clear(this.session.id)
      }
    } else if (existing !== undefined) {
      await this.services.bindings.clear(this.session.id)
    }

    const threadId = await this.services.backend.startThread(threadParams, signal)
    const hasPriorHistory = existing !== undefined || this.session.deriveMessages().length > excludeMessageIds.size
    const bootstrapPrefix = hasPriorHistory
      ? buildBootstrapPrefix(this.session, this.services.bootstrapHistoryMaxChars, excludeMessageIds)
      : undefined
    return { threadId, bootstrapPrefix }
  }
}
