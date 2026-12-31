/**
 * Codex agent-loop plugin: creates scoped CodexLoopAgents over one long-lived
 * `codex app-server` process, publishes them through the agent/session
 * registries, and owns their ordered teardown.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex
 */
/* jscpd:ignore-start -- shared factory contract imports. */
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  CreateAgentFromDataOptions,
  CreateAgentOptions,
  ResumeAgentOptions,
  SessionStartSource,
  ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import type { Session, SessionHeader, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData, SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { CodexLoopAgent, type CodexLoopAgentServices } from './agent.ts'
import { inboxProjectionDefinition, type InboxProjectionState } from './inbox.ts'
import { codexPlanStateProjectionDefinition, type CodexPlanState } from './plan-mode.ts'
import { codexLoopConfigSchema, resolveCodexConfig, type Config, type ResolvedCodexConfig } from './config.ts'
import {
  CODEX_APP_SERVER_BACKEND_KEY,
  OfficialCodexAppServerBackend,
  type CodexAppServerBackend,
} from './codex-client.ts'
import { OfficialCodexExecBackend } from './codex-exec-client.ts'
import { CodexSessionBindings, FileBindingStore } from './session-binding.ts'
/* jscpd:ignore-end */

/* jscpd:ignore-start -- shared factory teardown contract; Codex additions live in agent.ts, codex-client.ts, and plan-mode.ts. */
/** Fiber states that cannot own or serve a new lifecycle. */
const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  FiberState.UNLOADING,
  FiberState.DISPOSED,
  FiberState.FAILED,
])

/** Re-throw one collected failure as itself, or several as one `AggregateError`. */
function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/** Factory-level ownership: live agent teardowns plus in-flight public create/resume work. */
class FactoryOwnership {
  private accepting = true
  private readonly teardown = new AbortController()
  private readonly liveAgents = new Set<() => Promise<void>>()
  private pendingWrappers = new Set<Promise<void>>()

  constructor(private readonly fiber: Context['fiber']) {}

  /** Aborts (reason: `agent loop is not active` error) when factory teardown begins. */
  get signal(): AbortSignal {
    return this.teardown.signal
  }

  isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state)
  }

  /** Track one live agent's shared teardown until it has run. */
  track(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose)
    return () => { this.liveAgents.delete(dispose) }
  }

  /** Join one public create/resume continuation; factory dispose awaits its settlement. */
  trackWrapper(job: Promise<unknown>): void {
    const settled = job.then(() => undefined, () => undefined)
    this.pendingWrappers.add(settled)
    const forget = () => { this.pendingWrappers.delete(settled) }
    void settled.then(forget, forget)
  }

  async dispose(): Promise<void> {
    this.accepting = false
    this.teardown.abort(new Error('agent loop is not active'))
    const settlements = await Promise.allSettled([
      ...[...this.liveAgents].map(dispose => dispose()),
      ...this.pendingWrappers,
    ])
    const failures: unknown[] = []
    for (const result of settlements) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    throwCollectedFailures(failures, 'agent loop disposal failed')
  }
}

/** Await `operation`, or throw the signal's reason as soon as it aborts. */
async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const toAbortError = (): Error => signal.reason instanceof Error
    ? signal.reason
    : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  if (signal.aborted) throw toAbortError()
  const aborted = Promise.withResolvers<never>()
  const listener = (): void => { aborted.reject(toAbortError()) }
  signal.addEventListener('abort', listener, { once: true })
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

/** Start an abortable operation and release a value that arrives after cancellation. */
async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  }
  const pending = Promise.resolve().then(operation)
  try {
    return await raceAbort(pending, signal, id)
  } catch (error: unknown) {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while the operation is awaited.
    if (signal.aborted && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined)
    }
    throw error
  }
}

/** Reject an output-token cap that cannot be represented exactly on the request wire. */
function assertAgentOptions(options: AgentOptions): void {
  if (options.maxTokens !== undefined
    && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) {
    throw new TypeError('agent maxTokens must be a positive safe integer')
  }
}

/** Acquired Session resources and composition inputs for one Agent initialization. */
interface AgentInitializationOptions {
  readonly session: Session
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly data: SessionData
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}
/* jscpd:ignore-end */

declare module '@deepseek-ai/cordis' {
  interface Context {
    codexAgentLoop: CodexAgentLoop
  }
}

/** Concrete Codex driver service that registers its creation factory on `ctx.agents`. */
export class CodexAgentLoop extends Service {
  static inject = ['agents', 'sessions', 'sessionProjections', 'sessionData']

  /** Runtime configuration schema for the Codex driver. */
  static Config: typeof codexLoopConfigSchema = codexLoopConfigSchema

  /** Resolved configuration owned by the Codex driver service. */
  readonly config: ResolvedCodexConfig
  private readonly ownership: FactoryOwnership
  /** Plain holder prevents Cordis from re-tracing the factory's dependency context through a caller shadow. */
  private readonly runtime: { ctx: Context }
  /* jscpd:ignore-start -- the factory adapter is the shared AgentFactory contract. */
  /** Plain factory registered on `ctx.agents`; delegates to the loop's private creation paths. */
  private readonly factory: AgentFactory = {
    createAgent: (ownerCtx, options) => this.createAgent(ownerCtx, options),
    resume: (ownerCtx, options) => this.resume(ownerCtx, options),
    createFromData: (ownerCtx, data, options) => this.createFromData(ownerCtx, data, options),
  }
  /* jscpd:ignore-end */
  /** Shared Codex app-server backend reused by sibling plugins such as `codexQuota`. */
  readonly backend: CodexAppServerBackend
  private readonly ownsBackend: boolean
  private readonly bindings: CodexSessionBindings
  private modelProjectionHandle!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjectionHandle!: ProjectionHandle<InboxProjectionState>
  private planProjectionHandle!: ProjectionHandle<CodexPlanState>

  /**
   * @param ctx - plugin context.
   * @param config - validated driver configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'codexAgentLoop')
    this.config = resolveCodexConfig(config)
    this.ownership = new FactoryOwnership(ctx.fiber)
    this.runtime = { ctx }
    const injectedBackend = ctx.get(CODEX_APP_SERVER_BACKEND_KEY)
    this.ownsBackend = injectedBackend === undefined
    if (injectedBackend !== undefined) {
      this.backend = injectedBackend
    } else if (this.config.transport === 'exec') {
      this.backend = new OfficialCodexExecBackend(ctx, this.config)
    } else {
      this.backend = new OfficialCodexAppServerBackend(ctx, this.config)
    }
    this.bindings = new CodexSessionBindings(ctx, new FileBindingStore(this.config.bindingFallbackPath))
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.runtime.ctx
    const ownership = this.ownership
    ctx.effect(() => () => ownership.dispose(), 'codexAgentLoop.transactions()')
    if (this.ownsBackend) {
      ctx.effect(() => () => this.backend.dispose(), 'codexAgentLoop.backend()')
    }
    await this.bindings.init()
    ctx.effect(() => () => this.bindings.dispose(), 'codexAgentLoop.bindings()')
    this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition)
    this.planProjectionHandle = await ctx.sessionProjections.register(codexPlanStateProjectionDefinition)
    ctx.effect(() => ctx.agents.setFactory(this.factory), 'codexAgentLoop.setFactory()')
  }

  /** Collaborators every created agent receives. */
  private agentServices(): CodexLoopAgentServices {
    return {
      bindings: this.bindings,
      backend: this.backend,
      provider: this.config.provider,
      defaultModel: this.config.defaultModel,
      defaultReasoningEffort: this.config.defaultReasoningEffort,
      reasoningSummary: this.config.reasoningSummary,
      permissionMode: this.config.permissionMode,
      sandbox: this.config.sandbox,
      serviceTier: this.config.serviceTier,
      defaultCwd: this.config.defaultCwd,
      enableTurnSteer: this.config.enableTurnSteer,
      bootstrapHistoryMaxChars: this.config.bootstrapHistoryMaxChars,
      recovery: this.config.recovery,
      promptImageTarget: this.config.promptImageTarget,
    }
  }

  /* jscpd:ignore-start -- create/resume transaction and rollback order are the shared factory contract. */
  private async initializeAgent(
    ownerCtx: Context,
    options: AgentInitializationOptions,
  ): Promise<AgentHandle> {
    const { session, agentOptions, source, data, setup, signal: callerSignal } = options
    const id = session.id
    const loopCtx = this.runtime.ctx

    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    }
    const onFactoryTeardown = (): void => { abort.abort(this.ownership.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: CodexLoopAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<void>()
    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(new Error(this.ownership.isActive()
        ? `agent "${id}" lifecycle disposed`
        : 'agent loop is not active'))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      const failures: unknown[] = []
      try {
        if (publication !== undefined) await publication.promise
        /* v8 ignore next -- Cordis effect teardown waits for synchronous setup before observing the machine slot. */
        if (machine === undefined) await machineReady.promise
        /* v8 ignore next -- setup failure untracks this disposer before resolving without a machine. */
        if (machine !== undefined) {
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          await machine.whenIdle()
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await machine?.scope.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await data.close()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        detachAgent?.()
        detachSession?.()
      } finally {
        untrack()
      }
      throwCollectedFailures(failures, `agent "${id}" disposal failed`)
    })())
    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: () => Promise<void> | void
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), unfollowScope?.()])
      }
    }
    const untrack = this.ownership.track(dispose)
    try {
      assertAgentOptions(agentOptions)
      ownerCtx.fiber.assertActive()
      /* v8 ignore next -- unreachable backstop for factory ownership */
      if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason })
      }
      const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
      const agentServices = this.agentServices()
      const projections = {
        modelSelection: this.modelProjectionHandle.readerFor(session),
        inbox: this.inboxProjectionHandle.readerFor(session),
        planState: this.planProjectionHandle.readerFor(session),
      }
      unfollowOwner = ownerCtx.effect(function* () {
        const created = machine = new CodexLoopAgent(
          loopCtx, id, agentOptions, session,
          projections,
          lastTurn, abort.signal,
          agentServices,
        )
        machineReady.resolve()
        if (!INACTIVE_STATES.has(loopCtx.fiber.state)) {
          unfollowScope = loopCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `codexAgentLoop.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }, `codexAgentLoop.lifecycle(${id})`)
    } catch (error: unknown) {
      machineReady.resolve()
      untrack()
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      await data.close().catch((_closeError: unknown) => {
        // Initialization failure remains primary when releasing the acquired handle fails.
      })
      throw error
    }

    const assertLive = (): void => {
      if (!abort.signal.aborted) return
      /* v8 ignore next -- unreachable String() arm */
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (machine === undefined) throw new Error(`agent "${id}" failed to initialize`)
      const agent = machine
      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          await this.appendUnstoredSuffix(data)
          assertLive()
          detachSession = agent.ctx.sessions.enter(session)
          agent.ctx.sessions.announce(session)
          assertLive()
          agent.inbox.restoreInterrupted()
          assertLive()
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
          assertLive()
          setupCommit?.commit()
          assertLive()
          detachAgent = loopCtx.agents.enter(agent)
          await loopCtx.agents.announce(agent, source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)
          return { agent, dispose }
        } catch (error: unknown) {
          agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        } finally {
          publication.resolve()
          publication = undefined
        }
      })
    } catch (error: unknown) {
      await dispose().catch((_disposeError: unknown) => {
        // Initialization failure remains primary after cleanup reaches quiescence.
      })
      throw error
    }
  }

  /**
   * Create an agent and session under one caller-supplied identity, owned by
   * the accessing fiber. Delegates to `ctx.agents.create()`.
   * @param id - shared agent/session identity.
   * @param options - concrete loop options.
   * @param meta - optional fresh-session workspace metadata.
   * @returns the published running agent.
   */
  async create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader, 'cwd'> = {}): Promise<Agent> {
    return (await this.ctx.agents.create({ sessionId: id, agentOptions: options, meta })).agent
  }

  private createStoredSession(
    id: SessionId,
    meta: SessionHeaderMeta | undefined,
    options: SessionDataCreateOptions = {},
  ): Promise<SessionData> {
    return this.runtime.ctx.sessionData.create(id, meta, options)
  }

  private async appendUnstoredSuffix(data: SessionData): Promise<void> {
    await data.flush()
  }

  private async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const sessionId = options.sessionId
    const meta = options.meta === undefined ? undefined : { ...options.meta }
    const published = (async () => {
      const data = options.signal === undefined
        ? await this.createStoredSession(sessionId, meta, options)
        : await raceAbortCall(
          () => this.createStoredSession(sessionId, meta, options),
          options.signal,
          sessionId,
          (abandoned) => { void abandoned.close().catch(() => {}) },
        )
      let session: Session
      try {
        session = this.runtime.ctx.sessions.prepare(data, { mode: 'create' })
      } catch (error: unknown) {
        await data.close().catch(() => {})
        throw error
      }
      using preparation = SessionPreparation.create(session)
      return await this.initializeAgent(ownerCtx, {
        session: preparation.session,
        data,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: 'startup',
      })
    })()
    this.ownership.trackWrapper(published)
    return published
  }

  private async createFromData(ownerCtx: Context, data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    const published = (async () => {
      let session: Session
      try {
        session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode })
        if (options.mode === 'restore' && options.signal?.aborted !== true) await this.appendUnstoredSuffix(data)
      } catch (error: unknown) {
        await data.close().catch(() => {})
        throw error
      }
      using preparation = SessionPreparation.create(session)
      return await this.initializeAgent(ownerCtx, {
        session: preparation.session,
        data,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: options.mode === 'create' ? 'startup' : 'resume',
      })
    })()
    this.ownership.trackWrapper(published)
    return published
  }

  private async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.runtime.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    return this.resumeWith(ownerCtx, options)
  }

  private resumeWith(
    ownerCtx: Context,
    options: ResumeAgentOptions,
  ): Promise<AgentHandle> {
    const id = options.resumeSessionId
    const published = (async () => {
      const ownerAbort = new AbortController()
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
      }, `codexAgentLoop.resume-load(${id})`)
      const fused = AbortSignal.any([
        ...options.signal === undefined ? [] : [options.signal],
        ownerAbort.signal,
        this.ownership.signal,
      ])
      let data: SessionData | undefined
      let preparation: SessionPreparation | undefined
      try {
        try {
          data = await raceAbortCall(
            () => this.runtime.ctx.sessionData.open(id, { mode: 'write', signal: fused }),
            fused,
            id,
            (abandoned) => { void abandoned.close() },
          )
          preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(data, { mode: 'restore' }))
          await this.appendUnstoredSuffix(data)
        } finally {
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.ownership.isActive()) throw new Error('agent loop is not active')
        const owned = data
        data = undefined
        return await this.initializeAgent(ownerCtx, {
          session: preparation.session,
          data: owned,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'resume',
        })
      } finally {
        preparation?.[Symbol.dispose]()
        await data?.close().catch(() => {})
      }
    })()
    this.ownership.trackWrapper(published)
    return published
  }
}
/* jscpd:ignore-end */

export default CodexAgentLoop
