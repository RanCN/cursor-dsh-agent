/**
 * Comagic-driven Agent: queues turns and step-boundary input exactly like the
 * default loop, but each step is one `comagic run` whose tools Comagic
 * executes and whose calls this driver mirrors into the Session log.
 *
 * @module @deepseek-ai/dsh-agent-loop-comagic/agent
 */

/* jscpd:ignore-start -- shared driver imports match the Cursor and default loops. */
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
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
/* jscpd:ignore-end */
import { ComagicEventMapper } from './event-mapper.ts'
import {
  ComagicSessionMissingError,
  type ComagicCliBackend,
  type ComagicRunHandle,
} from './comagic-client.ts'
import { buildBootstrapPrefix, type ComagicSessionBindings } from './session-binding.ts'
import { ComagicLoopInbox, type InboxProjectionState } from './inbox.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxProjectionState
}

/** Runtime collaborators the agent needs in addition to its loop context. */
export interface ComagicLoopAgentServices {
  /** Durable Session-to-Comagic-session bindings. */
  readonly bindings: ComagicSessionBindings
  /** Replaceable CLI backend. */
  readonly backend: ComagicCliBackend
  /** Provider route recorded in request headers. */
  readonly provider: string
  /** Model used when the Session has no selection. */
  readonly defaultModel: string
  /** Primary Comagic agent used for ordinary turns. */
  readonly defaultAgent: string
  /** Working directory override; the Session header or process directory wins otherwise. */
  readonly defaultCwd: string | undefined
  /** Whether `comagic run` receives `--auto`. */
  readonly autoApprove: boolean
  /** Bound on the replayed history prefix after a rebind. */
  readonly bootstrapHistoryMaxChars: number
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

/** Structured failure facts for one Comagic run that ended in error. */
function failureOf(error: unknown): LlmFailure {
  return error instanceof LlmError
    ? error.failure
    : { message: errorChain(error), code: 'UNKNOWN' }
}

/** Build prompt text for Comagic from admitted user messages. */
function buildPromptText(
  messages: readonly UserMessage[],
  attachments: AttachmentStore | undefined,
): string {
  const messageTexts: string[] = []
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
        case 'image':
          parts.push(`[Attached image: ${block.attachment.name ?? 'unnamed'}]`)
          break
        default:
          break
      }
    }
    const joined = parts.join('\n').trim()
    if (joined.length > 0) messageTexts.push(joined)
  }
  return messageTexts.join('\n\n')
}
/* jscpd:ignore-end */

/** Drives one Session through Comagic runs at turn and step boundaries. */
export class ComagicLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: ComagicLoopInbox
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

  constructor(
    private readonly loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
    private readonly services: ComagicLoopAgentServices,
  ) {
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ComagicLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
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
   * activity.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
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
        ? { kind: 'error', error: failureOf(error) }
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
  /* jscpd:ignore-end */

  /** Execute one step as one Comagic run, mirroring its tools into the Session log. */
  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const phase = this.phase
    const { turn, abort: { signal } } = phase
    const currentStep = phase.step
    signal.throwIfAborted()

    const currentMessageIds = new Set(decision.messages.map(message => message.id))
    for (const message of decision.messages) {
      this.session.append('user/message', message, { surfaceOp: 'append' })
    }
    this.logRequest(decision.selection)
    const attachments = this.loopCtx.get('attachments')
    const payload = buildPromptText(decision.messages, attachments)
    signal.throwIfAborted()
    if (payload.length === 0) return { kind: 'completed' }

    const cwd = this.services.defaultCwd ?? this.session.header.cwd ?? process.cwd()
    const bound = await this.resolveSession(cwd, currentMessageIds)
    signal.throwIfAborted()
    const prompt = bound.bootstrapPrefix === undefined ? payload : `${bound.bootstrapPrefix}\n\n${payload}`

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

    const mapper = new ComagicEventMapper({
      chunk: (chunk) => {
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
        if (live === undefined) return
        if (live.blocks().length === 0) return
        live.push({ type: 'finish', reason: { kind: 'stop' } })
        const content = live.blocks()
        const message = createAssistantMessage({
          content,
          source: { provider: decision.selection.provider, model: decision.selection.model },
        })
        const committed = live
        committed.settle('assistant/message', () => this.session.append('assistant/message', {
          turn,
          step: currentStep,
          message,
          ...committed.usage === undefined ? {} : { usage: committed.usage },
          stream: committed.stream,
        }, { surfaceOp: 'append' }).seq)
        committedSegments += 1
        live = undefined
      },
      toolCall: (callId: ToolCallId, name: string, argsJson: string) => {
        this.session.append('tool/call', { turn, step: currentStep, callId, name, arguments: argsJson })
      },
      toolResult: (callId: ToolCallId, output: string, isError: boolean) => {
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text: output }],
          isError,
        })
        this.session.append('tool/result', {
          turn,
          step: currentStep,
          message,
          ...isError ? { error: { name: 'ComagicToolError', code: 'TOOL_ERROR', reason: output } } : {},
        }, { surfaceOp: 'append' })
      },
      debug: (message: string) => { this.ctx.logger.debug(`comagic agent loop: ${message}`) },
    })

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

    const runOnce = async (sessionId: string | undefined, text: string): Promise<string | undefined> => {
      let run: ComagicRunHandle | undefined
      let cancelSent = false
      const onAbort = (): void => {
        if (run === undefined || cancelSent) return
        cancelSent = true
        void run.cancel().catch((error: unknown) => {
          this.ctx.logger.warn(`comagic agent loop: cancelling the run failed: ${errorChain(error)}`)
        })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      let reportedSessionId = sessionId
      const isAborted = (): boolean => signal.aborted
      try {
        run = await this.services.backend.run({
          prompt: text,
          modelId: decision.selection.model,
          agent: this.services.defaultAgent,
          cwd,
          autoApprove: this.services.autoApprove,
          ...sessionId === undefined ? {} : { sessionId },
          signal,
        })
        if (isAborted()) {
          onAbort()
          throw signal.reason
        }
        for await (const event of run.stream()) {
          if (isAborted()) break
          if (event.type === 'init') reportedSessionId = event.sessionId
          mapper.handle(event)
        }
        if (isAborted()) mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
        else mapper.succeed()
        return reportedSessionId
      } catch (error: unknown) {
        if (isAborted()) mapper.abort({ message: 'the run was cancelled', code: 'ABORTED' })
        else mapper.fail(failureOf(error))
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    }

    try {
      let reported: string | undefined
      try {
        reported = await runOnce(bound.sessionId, prompt)
      } catch (error: unknown) {
        if (!(error instanceof ComagicSessionMissingError) || bound.sessionId === undefined) throw error
        this.ctx.logger.warn(`comagic agent loop: ${error.message}; recreating the session for ${this.session.id}`)
        await this.services.bindings.clear(this.session.id)
        const prefix = buildBootstrapPrefix(this.session, this.services.bootstrapHistoryMaxChars, currentMessageIds)
        const retryPrompt = prefix === undefined ? payload : `${prefix}\n\n${payload}`
        reported = await runOnce(undefined, retryPrompt)
      }
      if (reported !== undefined) {
        await this.services.bindings.record(this.session, reported, decision.selection.model, cwd)
      }
    } catch (error: unknown) {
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
    }

    if (signal.aborted) {
      this.settleAbortedAttempt(live, turn, commitSegment)
      throw signal.reason
    }

    if (live === undefined && committedSegments > 0) return { kind: 'completed' }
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
      throw LlmError.fromFailure(finish.failure)
    }
    commitSegment(activeLive)
    if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }
    return { kind: 'completed' }
  }

  /**
   * Persist the visible interrupted prefix, or an empty attempt, after cancellation.
   * @param live - in-flight assistant attempt, if the run produced one.
   * @param turn - durable turn owning the attempt.
   * @param commitSegment - writes the interrupted assistant message.
   */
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

  /** Resolve the Comagic session for this step, recreating when cwd changed. */
  private async resolveSession(
    cwd: string,
    excludeMessageIds: ReadonlySet<string>,
  ): Promise<{ readonly sessionId: string | undefined; readonly bootstrapPrefix: string | undefined }> {
    const existing = await this.services.bindings.get(this.session.id)
    if (existing !== undefined && (existing.cwd ?? cwd) === cwd) {
      return { sessionId: existing.comagicSessionId, bootstrapPrefix: undefined }
    }
    if (existing !== undefined) await this.services.bindings.clear(this.session.id)
    const bootstrapPrefix = existing === undefined && this.session.deriveMessages().length === 0
      ? undefined
      : buildBootstrapPrefix(this.session, this.services.bootstrapHistoryMaxChars, excludeMessageIds)
    return { sessionId: undefined, bootstrapPrefix }
  }
}
