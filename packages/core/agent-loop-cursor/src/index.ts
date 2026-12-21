/**
 * Cursor agent-loop plugin: creates scoped CursorLoopAgents, publishes them
 * through the agent/session registries, and owns their ordered teardown.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor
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
import { CursorLoopAgent, type CursorLoopAgentServices } from './agent.ts'
import {
  createCursorFastProjectionDefinition,
  registerFastCommand,
  type CursorFastUnitState,
} from './fast-mode.ts'
import { inboxProjectionDefinition, type InboxProjectionState } from './inbox.ts'
import { cursorPlanStateProjectionDefinition, type CursorPlanState } from './plan-mode.ts'
import { cursorLoopConfigSchema, resolveCursorConfig, type Config, type ResolvedCursorConfig } from './config.ts'
import {
  CURSOR_MODEL_PARAM_RESOLVER_KEY,
  CURSOR_SDK_BACKEND_KEY,
  OfficialCursorSdkBackend,
  type CursorSdkBackend,
} from './cursor-client.ts'
import { CursorSessionBindings, FileBindingStore, bindingSettingsOf } from './session-binding.ts'
/* jscpd:ignore-end */

/* jscpd:ignore-start -- shared factory teardown contract; Cursor additions live in agent.ts and session-binding.ts. */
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
    cursorAgentLoop: CursorAgentLoop
  }
}

/** Concrete Cursor driver service that registers its creation factory on `ctx.agents`. */
export class CursorAgentLoop extends Service {
  static inject = ['agents', 'sessions', 'sessionProjections', 'sessionData']

  /** Runtime configuration schema for the Cursor driver. */
  static Config: typeof cursorLoopConfigSchema = cursorLoopConfigSchema

  /** Resolved configuration owned by the Cursor driver service. */
  readonly config: ResolvedCursorConfig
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
  private readonly backend: CursorSdkBackend
  private readonly bindings: CursorSessionBindings
  private modelProjectionHandle!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjectionHandle!: ProjectionHandle<InboxProjectionState>
  private planProjectionHandle!: ProjectionHandle<CursorPlanState>
  private fastProjectionHandle!: ProjectionHandle<CursorFastUnitState>

  /**
   * @param ctx - plugin context.
   * @param config - validated driver configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'cursorAgentLoop')
    this.config = resolveCursorConfig(config)
    this.ownership = new FactoryOwnership(ctx.fiber)
    this.runtime = { ctx }
    this.backend = ctx.get(CURSOR_SDK_BACKEND_KEY) ?? new OfficialCursorSdkBackend(this.config.stallTimeoutMs)
    this.bindings = new CursorSessionBindings(
      ctx,
      this.backend,
      bindingSettingsOf(this.config),
      new FileBindingStore(this.config.bindingFallbackPath),
    )
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.runtime.ctx
    const ownership = this.ownership
    // Agent projections remain readable until teardown finishes.
    ctx.effect(() => () => ownership.dispose(), 'cursorAgentLoop.transactions()')
    await this.bindings.init()
    ctx.effect(() => () => this.bindings.dispose(), 'cursorAgentLoop.bindings()')
    const supportsFast = (modelId: string): boolean =>
      ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)?.supportsFast(modelId) === true
    this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition)
    this.planProjectionHandle = await ctx.sessionProjections.register(cursorPlanStateProjectionDefinition)
    this.fastProjectionHandle = await ctx.sessionProjections.register(createCursorFastProjectionDefinition({
      defaultModel: this.config.defaultModel,
      supportsFast,
    }))
    registerFastCommand(ctx, {
      defaultModel: this.config.defaultModel,
      supportsFast,
      readState: session => this.fastProjectionHandle.stateOf(session),
    })
    ctx.effect(() => ctx.agents.setFactory(this.factory), 'cursorAgentLoop.setFactory()')
  }

  /** Collaborators every created agent receives. */
  private agentServices(): CursorLoopAgentServices {
    return {
      bindings: this.bindings,
      provider: this.config.provider,
      runtime: this.config.runtime,
      defaultModel: this.config.defaultModel,
      defaultCwd: this.config.defaultCwd,
      modelSwitchPolicy: this.config.modelSwitchPolicy,
      recovery: this.config.recovery,
      promptImageTarget: this.config.promptImageTarget,
    }
  }

  /* jscpd:ignore-start -- create/resume transaction and rollback order are the shared factory contract. */
  /**
   * Own initialization and teardown from an acquired Session to a published Agent.
   * Registers factory teardown and caller cancellation before constructing the scope.
   * Failed initialization drains cleanup while retaining stored events and inbox input.
   * @param ownerCtx - caller context that owns the Agent lifecycle.
   * @param options - acquired Session and its data, loop options, start source, setup, and cancellation.
   * @returns the initialized Agent and its shared disposer.
   */
  private async initializeAgent(
    ownerCtx: Context,
    options: AgentInitializationOptions,
  ): Promise<AgentHandle> {
    const { session, agentOptions, source, data, setup, signal: callerSignal } = options
    const id = session.id
    const loopCtx = this.runtime.ctx

    // The caller's signal governs creation. Owner disposal and factory
    // shutdown can end the Agent's lifetime both during and after creation.
    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    }
    const onFactoryTeardown = (): void => { abort.abort(this.ownership.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: CursorLoopAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<void>()
    // Reverse teardown, memoized so every racing owner awaits one quiescence:
    // stop the machine, unwind the scope, drain and close the session's write
    // path, leave the registries, release bookkeeping.
    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(new Error(this.ownership.isActive()
        ? `agent "${id}" lifecycle disposed`
        : 'agent loop is not active'))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      // Teardown failures are collected, never swallowed: registry, scope,
      // and ownership cleanup always run to quiescence, then the memoized
      // disposal rejects with what failed so every racing owner observes it.
      const failures: unknown[] = []
      try {
        // Creation listeners retain the session and scope through their awaits.
        if (publication !== undefined) await publication.promise
        // Disposal IS a disposed-cause cancel followed by quiescence. New work
        // sent after this point is the sender's bug — the registries are about
        // to drop the agent, so nothing should still hold it.
        /* v8 ignore next -- Cordis effect teardown waits for synchronous setup before observing the machine slot. */
        if (machine === undefined) await machineReady.promise
        /* v8 ignore next -- setup failure untracks this disposer before resolving without a machine. */
        if (machine !== undefined) {
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          // A failed queue write must not release resources underneath work.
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
      // Close drains events already routed into the handle. The backend's
      // live-event listeners must stay mounted through driver shutdown to
      // receive all closing events. A failed final drain is retained here
      // rather than logged away.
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
      // Factory dispatch and resume's load barrier already require a live owner.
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
        fastState: this.fastProjectionHandle.readerFor(session),
      }
      unfollowOwner = ownerCtx.effect(function* () {
        const created = machine = new CursorLoopAgent(
          loopCtx, id, agentOptions, session,
          projections,
          lastTurn, abort.signal,
          agentServices,
        )
        machineReady.resolve()
        // Adopt the scope on its original fiber so it cannot unload before teardown.
        // A loop already unloading during minting owns the provisional scope itself.
        if (!INACTIVE_STATES.has(loopCtx.fiber.state)) {
          unfollowScope = loopCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `cursorAgentLoop.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }, `cursorAgentLoop.lifecycle(${id})`)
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
      // Every fused abort source carries an Error reason: onCallerAbort and
      // raceAbort wrap non-Error caller reasons, and the factory/lifecycle
      // owners abort with constructed Errors.
      /* v8 ignore next -- unreachable String() arm, see above */
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`)
      const agent = machine
      assertLive()

      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          await this.appendUnstoredSuffix(data)
          assertLive()
          detachSession = agent.ctx.sessions.enter(session)
          agent.ctx.sessions.announce(session)
          assertLive()
          // Writes are open after announce; a fresh Session holds no interrupted claim.
          agent.inbox.restoreInterrupted()
          assertLive()
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
          assertLive()
          setupCommit?.commit()
          assertLive()
          // The mounted backend routes announced live events into the active
          // write handle by session id; the loop only owns the handle itself.
          detachAgent = loopCtx.agents.enter(agent)
          await loopCtx.agents.announce(agent, source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)
          return { agent, dispose }
        } catch (error: unknown) {
          // Failed initialization must not release queued input into a new turn.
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
   * the accessing fiber. Delegates to `ctx.agents.create()`. When a persistence
   * backend is mounted, the session's durable identity and any seed are stored
   * before publication.
   * @param id - shared agent/session identity.
   * @param options - concrete loop options.
   * @param meta - optional fresh-session workspace metadata.
   * @returns the published running agent.
   */
  async create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader, 'cwd'> = {}): Promise<Agent> {
    return (await this.ctx.agents.create({ sessionId: id, agentOptions: options, meta })).agent
  }

  /**
   * Create a fresh session's data, which takes write ownership when persistence is mounted.
   * The constructor seed is stored before Session store entry. Setup then
   * appends through the live event feed; creation failure retains any events
   * already written to the handle.
   * @param id - the new session's identity.
   * @param meta - optional storage metadata folded into the new header.
   * @param options - seed, inherited cut, fork parent (whose log is stored at creation), and cancellation.
   * @returns the owned data.
   */
  private createStoredSession(
    id: SessionId,
    meta: SessionHeaderMeta | undefined,
    options: SessionDataCreateOptions = {},
  ): Promise<SessionData> {
    return this.runtime.ctx.sessionData.create(id, meta, options)
  }

  /**
   * Durably store the session events appended since the data's last write.
   * @param data - the session's owned data.
   */
  private async appendUnstoredSuffix(data: SessionData): Promise<void> {
    await data.flush()
  }

  /**
   * Create an owned agent on a caller-supplied session id.
   * @param ownerCtx - caller context that structurally owns the lifecycle.
   * @param options - identities, optional live parent, session seed/metadata, loop options, setup, and cancellation.
   * @returns the published handle.
   */
  private async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const sessionId = options.sessionId
    const meta = options.meta === undefined ? undefined : { ...options.meta }
    const published = (async () => {
      // raceAbortCall closes data that finishes creating after cancellation.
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

  /**
   * Create an owned agent on writable data handed over by the caller.
   * @param ownerCtx - caller context that structurally owns the lifecycle.
   * @param data - writable data that no Session was constructed from; closed on failure and at teardown.
   * @param options - mode, loop options, setup, and cancellation.
   * @returns the published handle.
   */
  private async createFromData(ownerCtx: Context, data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    const published = (async () => {
      let session: Session
      try {
        session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode })
        // A cancelled handover stores no resume marker; initializeAgent reports the cancellation.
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

  /**
   * Resume an owned agent from the configured persistence service.
   * @param ownerCtx - caller context that owns load, setup, and the live lifecycle.
   * @param options - persisted identity, optional live parent, loop options, setup, and cancellation.
   * @returns the published handle.
   */
  private async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.runtime.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    return this.resumeWith(ownerCtx, options)
  }

  /** Resume through the SessionData service after the caller has found a mounted persistence backend. */
  private resumeWith(
    ownerCtx: Context,
    options: ResumeAgentOptions,
  ): Promise<AgentHandle> {
    const id = options.resumeSessionId
    const published = (async () => {
      // The open and read may outlive their owner: race them against caller
      // cancellation, owner-fiber unload, and factory teardown so a
      // never-settling backend cannot pin the identity.
      const ownerAbort = new AbortController()
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
      }, `cursorAgentLoop.resume-load(${id})`)
      const fused = AbortSignal.any([
        ...options.signal === undefined ? [] : [options.signal],
        ownerAbort.signal,
        this.ownership.signal,
      ])
      let data: SessionData | undefined
      let preparation: SessionPreparation | undefined
      try {
        try {
          // Taking write ownership FIRST excludes a concurrent resume of the
          // same id (in this process, a live agent's handle holds the claim).
          data = await raceAbortCall(
            () => this.runtime.ctx.sessionData.open(id, { mode: 'write', signal: fused }),
            fused,
            id,
            (abandoned) => { void abandoned.close() },
          )
          // Reading the stored log, closing an interrupted final turn, and
          // storing the closers happen in SessionDataService.open (persisted
          // implementation: @deepseek-ai/dsh-session-data-persisted).
          preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(data, { mode: 'restore' }))
          await this.appendUnstoredSuffix(data)
        } finally {
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.ownership.isActive()) throw new Error('agent loop is not active')
        const owned = data
        data = undefined // initializeAgent owns the data through rollback and teardown.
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

export default CursorAgentLoop
