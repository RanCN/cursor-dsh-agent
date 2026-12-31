import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import CodexAgentLoop from '../src/index.ts'
import {
  CodexThreadMissingError,
  type CodexAppServerBackend,
  type CodexRawEvent,
  type CodexThreadParams,
  type CodexTurnHandle,
  type CodexTurnParams,
  type CodexUserInput,
} from '../src/codex-client.ts'
import { CodexExecSignalError, PENDING_EXEC_THREAD_ID } from '../src/codex-exec-client.ts'

const SESSION_ID = brandString<SessionId>('codex-session-1')

interface TurnScript {
  readonly events: CodexRawEvent[]
  readonly hold?: Promise<void>
  readonly throwError?: Error
}

class ScriptedCodexBackend implements CodexAppServerBackend {
  readonly startedThreads: CodexThreadParams[] = []
  readonly resumedThreads: { readonly threadId: string; readonly params: CodexThreadParams }[] = []
  readonly turns: CodexTurnParams[] = []
  readonly steered: CodexUserInput[][] = []
  readonly compacted: string[] = []
  readonly scripts: TurnScript[] = []
  nextThreadSeq = 1
  usePendingThreadId = false
  interrupted = 0
  missingThreadOnResume = false

  async startThread(params: CodexThreadParams): Promise<string> {
    this.startedThreads.push(params)
    if (this.usePendingThreadId) return PENDING_EXEC_THREAD_ID
    return `thr_${String(this.nextThreadSeq++)}`
  }

  async resumeThread(threadId: string, params: CodexThreadParams): Promise<void> {
    this.resumedThreads.push({ threadId, params })
    if (this.missingThreadOnResume) {
      this.missingThreadOnResume = false
      throw new CodexThreadMissingError(`Codex thread "${threadId}" missing`)
    }
  }

  async startTurn(params: CodexTurnParams): Promise<CodexTurnHandle> {
    this.turns.push(params)
    const script = this.scripts.shift() ?? { events: [{ type: 'turn-completed', status: 'completed' }] }
    const turnId = `turn_${String(this.turns.length)}`
    return {
      turnId,
      stream: async function* () {
        yield { type: 'turn-started', turnId }
        for (const event of script.events) yield event
        if (script.throwError !== undefined) throw script.throwError
        if (script.hold !== undefined) await script.hold
      },
      steer: async (input) => {
        this.steered.push([...input])
      },
      interrupt: async () => {
        this.interrupted += 1
      },
      pauseStallWatchdog: () => {},
      resumeStallWatchdog: () => {},
    }
  }

  async compactThread(threadId: string): Promise<void> {
    this.compacted.push(threadId)
  }

  async listModels() {
    return []
  }

  async dispose(): Promise<void> {}
}

interface HarnessOverrides {
  readonly transport?: 'app-server' | 'exec'
  readonly maxTransientRetries?: number
  readonly maxExecSigkillContinuations?: number
  readonly retryBaseDelayMs?: number
}

async function createHarness(
  backend: CodexAppServerBackend,
  askResponder?: (req: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>,
  overrides: HarnessOverrides = {},
) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  if (askResponder !== undefined) {
    ctx.provide('userQuestions', { ask: askResponder } as never)
  }
  ctx.provide('codexAppServerBackend', backend)
  await ctx.plugin(CodexAgentLoop, {
    provider: 'codex-app-server',
    transport: overrides.transport ?? 'app-server',
    command: 'codex',
    extraArgs: [],
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'high',
    reasoningSummary: 'auto',
    permissionMode: 'approve-for-me',
    sandbox: 'workspace-write',
    enableTurnSteer: true,
    stallTimeoutMs: 0,
    disposeGraceMs: 50,
    bootstrapHistoryMaxChars: 4_000,
    recovery: {
      maxTransientRetries: overrides.maxTransientRetries ?? 1,
      maxCompactRecoveries: 1,
      maxExecSigkillContinuations: overrides.maxExecSigkillContinuations ?? 0,
      retryBaseDelayMs: overrides.retryBaseDelayMs ?? 0,
    },
  })
  return ctx
}

async function createAgent(ctx: Context): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SESSION_ID,
    agentOptions: { provider: 'codex-app-server', model: 'gpt-6.3-astra' },
  })
  return handle.agent
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function eventOf<T extends SessionEvent['type']>(
  events: readonly SessionEvent[],
  type: T,
): Extract<SessionEvent, { type: T }>[] {
  return events.filter((event): event is Extract<SessionEvent, { type: T }> => event.type === type)
}

describe('codex agent loop', () => {
  it('records the standard turn lifecycle and streams frames', async () => {
    const backend = new ScriptedCodexBackend()
    backend.scripts.push({
      events: [
        { type: 'reasoning-summary-delta', itemId: 'r1', text: 'thinking' },
        { type: 'text-delta', itemId: 'm1', text: 'Hello from Codex' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)
    const frames: AssistantStreamFrame[] = []
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent) frames.push(frame)
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'hi')
    await idle

    expect(backend.startedThreads).toHaveLength(1)
    expect(backend.turns[0]?.threadId).toBe('thr_1')
    expect(backend.turns[0]?.permissionMode).toBe('approve-for-me')
    expect(frames[0]?.type).toBe('start')
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
    await ctx.fiber.dispose()
  })

  it('reuses the bound thread across turns and recreates with history prefix when missing', async () => {
    const backend = new ScriptedCodexBackend()
    backend.scripts.push({ events: [{ type: 'text-delta', itemId: 'm1', text: 'first' }, { type: 'turn-completed', status: 'completed' }] })
    backend.scripts.push({ events: [{ type: 'text-delta', itemId: 'm2', text: 'second' }, { type: 'turn-completed', status: 'completed' }] })
    backend.scripts.push({ events: [{ type: 'text-delta', itemId: 'm3', text: 'recovered' }, { type: 'turn-completed', status: 'completed' }] })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)

    let idle = waitForIdle(ctx, agent)
    send(agent, 'turn one')
    await idle

    idle = waitForIdle(ctx, agent)
    send(agent, 'turn two')
    await idle

    backend.missingThreadOnResume = true
    idle = waitForIdle(ctx, agent)
    send(agent, 'turn three')
    await idle

    expect(backend.startedThreads).toHaveLength(2)
    expect(backend.turns[1]?.threadId).toBe('thr_1')
    expect(backend.turns[2]?.threadId).toBe('thr_2')
    const firstInput = backend.turns[2]?.input[0]
    expect(firstInput?.type === 'text' ? firstInput.text : '').toContain('<<<conversation-history')
    await ctx.fiber.dispose()
  })

  it('auto-compacts and retries when Codex reports contextWindowExceeded', async () => {
    const backend = new ScriptedCodexBackend()
    backend.scripts.push({
      events: [{
        type: 'turn-completed',
        status: 'failed',
        error: { message: 'Context window exceeded', codexErrorInfo: 'contextWindowExceeded' },
      }],
    })
    backend.scripts.push({
      events: [
        { type: 'text-delta', itemId: 'm1', text: 'Compacted and succeeded' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'big task')
    await idle

    expect(backend.compacted).toEqual(['thr_1'])
    expect(backend.turns).toHaveLength(2)
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
    await ctx.fiber.dispose()
  })

  it('bridges Plan Mode into collaborationMode plan, exit_plan_mode, and approval execution', async () => {
    const backend = new ScriptedCodexBackend()
    backend.scripts.push({
      events: [
        { type: 'plan-delta', itemId: 'p1', text: '# Implementation Plan\n\n1. Build module' },
        { type: 'item-completed', item: { type: 'plan', id: 'p1', text: '# Implementation Plan\n\n1. Build module' } },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    backend.scripts.push({
      events: [
        { type: 'text-delta', itemId: 'm2', text: 'Implemented step 1.' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend, async () => ({
      answers: [{ id: 'plan-review', selected: ['Approve'] }],
    }))
    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'plan this feature')
    await idle

    expect(backend.turns).toHaveLength(2)
    expect(backend.turns[0]?.collaborationMode?.mode).toBe('plan')
    expect(backend.turns[1]?.collaborationMode?.mode).toBe('default')
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'tool/call').some(c => c.data.name === 'exit_plan_mode')).toBe(true)
    const lastPlanEvent = eventOf(events, 'plan/mode').at(-1)
    expect(lastPlanEvent?.data.active).toBe(false)
    await ctx.fiber.dispose()
  })

  it('steers an active turn via turn/steer and interrupts cleanly on cancel', async () => {
    const backend = new ScriptedCodexBackend()
    const hold = Promise.withResolvers<undefined>()
    backend.scripts.push({
      events: [{ type: 'text-delta', itemId: 'm1', text: 'Working...' }],
      hold: hold.promise,
    })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'start long work')
    await new Promise(resolve => setTimeout(resolve, 25))
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'also check edge cases' }], source: { kind: 'user' } }))
    await new Promise(resolve => setTimeout(resolve, 25))
    agent.cancel({ kind: 'user' })
    hold.resolve(undefined)
    await idle

    expect(backend.steered).toHaveLength(1)
    expect(backend.steered[0]?.[0]).toEqual({ type: 'text', text: 'also check edge cases', text_elements: [] })
    expect(backend.interrupted).toBe(1)
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    await ctx.fiber.dispose()
  })

  it('persists the bound thread immediately even when turn 1 fails mid-turn', async () => {
    const backend = new ScriptedCodexBackend()
    backend.scripts.push({
      events: [{ type: 'text-delta', itemId: 'm1', text: 'partial progress' }],
      throwError: new Error('Codex app-server exited (code=null, signal=SIGKILL)'),
    })
    backend.scripts.push({
      events: [
        { type: 'text-delta', itemId: 'm2', text: 'resumed cleanly' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)

    let idle = waitForIdle(ctx, agent)
    send(agent, 'turn one')
    await idle

    idle = waitForIdle(ctx, agent)
    send(agent, 'continue')
    await idle

    expect(backend.startedThreads).toHaveLength(1)
    expect(backend.resumedThreads.map(r => r.threadId)).toEqual(['thr_1'])
    expect(backend.turns[1]?.threadId).toBe('thr_1')
    await ctx.fiber.dispose()
  })

  it('binds threadId emitted via thread-started in exec mode and recovers on missing resume thread', async () => {
    const backend = new ScriptedCodexBackend()
    backend.usePendingThreadId = true
    backend.scripts.push({
      events: [
        { type: 'thread-started', threadId: 'thr_exec_42' },
        { type: 'text-delta', itemId: 'm1', text: 'first exec reply' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    backend.scripts.push({
      events: [],
      throwError: new CodexThreadMissingError('Codex thread "thr_exec_42" is no longer available'),
    })
    backend.scripts.push({
      events: [
        { type: 'thread-started', threadId: 'thr_exec_43' },
        { type: 'text-delta', itemId: 'm2', text: 'rebound exec reply' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend)
    const agent = await createAgent(ctx)

    let idle = waitForIdle(ctx, agent)
    send(agent, 'hello exec')
    await idle

    idle = waitForIdle(ctx, agent)
    send(agent, 'follow up')
    await idle

    expect(backend.turns[0]?.threadId).toBe(PENDING_EXEC_THREAD_ID)
    expect(backend.turns[1]?.threadId).toBe('thr_exec_42')
    expect(backend.turns[2]?.threadId).toBe(PENDING_EXEC_THREAD_ID)
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    await ctx.fiber.dispose()
  })

  it('auto-continues up to maxExecSigkillContinuations times in-turn when codex exec exits with SIGKILL', async () => {
    const backend = new ScriptedCodexBackend()
    backend.usePendingThreadId = true
    backend.scripts.push({
      events: [
        { type: 'thread-started', threadId: 'thr_exec_sigkill_1' },
        { type: 'text-delta', itemId: 'm1', text: 'Started running checks.' },
        {
          type: 'item-started',
          item: { type: 'commandExecution', id: 'cmd_1', command: 'pnpm test' },
        },
      ],
      throwError: new CodexExecSignalError('Codex exec exited (code=null, signal=SIGKILL)', 'SIGKILL'),
    })
    backend.scripts.push({
      events: [
        { type: 'text-delta', itemId: 'm2', text: 'Still working on it.' },
      ],
      throwError: new CodexExecSignalError('Codex exec exited (code=null, signal=SIGKILL)', 'SIGKILL'),
    })
    backend.scripts.push({
      events: [
        { type: 'text-delta', itemId: 'm3', text: 'Finished after two SIGKILL recoveries.' },
        { type: 'turn-completed', status: 'completed' },
      ],
    })
    const ctx = await createHarness(backend, undefined, {
      transport: 'exec',
      maxExecSigkillContinuations: 2,
    })
    const agent = await createAgent(ctx)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'run the long task')
    await idle

    expect(backend.turns).toHaveLength(3)
    expect(backend.turns[0]?.threadId).toBe(PENDING_EXEC_THREAD_ID)
    expect(backend.turns[1]?.threadId).toBe('thr_exec_sigkill_1')
    expect(backend.turns[2]?.threadId).toBe('thr_exec_sigkill_1')
    const secondInput = backend.turns[1]?.input[0]
    expect(secondInput?.type === 'text' ? secondInput.text : '').toContain('SIGKILL')

    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end')).toHaveLength(1)
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
    expect(eventOf(events, 'step/start').map(e => e.data.step)).toEqual([1, 2, 3])
    expect(eventOf(events, 'step/end').map(e => e.data.step)).toEqual([1, 2, 3])

    const toolResults = eventOf(events, 'tool/result')
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.data.message.isError).toBe(true)

    const recoveryNotices = eventOf(events, 'user/message').filter(e => e.data.source.kind === 'codex-recovery')
    expect(recoveryNotices).toHaveLength(2)
    expect(recoveryNotices[0]?.data.source).toMatchObject({ kind: 'codex-recovery', form: 'notice' })

    const assistantMessages = eventOf(events, 'assistant/message')
    expect(assistantMessages.some(m => m.data.interrupted === true)).toBe(true)
    expect(assistantMessages.at(-1)?.data.message.content).toEqual([
      { type: 'text', text: 'Finished after two SIGKILL recoveries.' },
    ])
    await ctx.fiber.dispose()
  })

  it('fails the turn after exhausting maxExecSigkillContinuations and ignores non-SIGKILL signals', async () => {
    const backend = new ScriptedCodexBackend()
    backend.usePendingThreadId = true
    const sigkill = new CodexExecSignalError('Codex exec exited (code=null, signal=SIGKILL)', 'SIGKILL')
    backend.scripts.push({
      events: [{ type: 'thread-started', threadId: 'thr_exec_exhaust' }, { type: 'text-delta', itemId: 'm1', text: 'part 1' }],
      throwError: sigkill,
    })
    backend.scripts.push({
      events: [{ type: 'text-delta', itemId: 'm2', text: 'part 2' }],
      throwError: sigkill,
    })
    backend.scripts.push({
      events: [{ type: 'text-delta', itemId: 'm3', text: 'part 3' }],
      throwError: sigkill,
    })
    backend.scripts.push({
      events: [{ type: 'text-delta', itemId: 'm4', text: 'sigterm partial' }],
      throwError: new CodexExecSignalError('Codex exec exited (code=null, signal=SIGTERM)', 'SIGTERM'),
    })
    const ctx = await createHarness(backend, undefined, {
      transport: 'exec',
      maxExecSigkillContinuations: 2,
    })
    const agent = await createAgent(ctx)

    let idle = waitForIdle(ctx, agent)
    send(agent, 'keep getting killed')
    await idle

    expect(backend.turns).toHaveLength(3)
    let events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toMatchObject({
      kind: 'error',
      error: { code: 'TRANSPORT' },
    })

    idle = waitForIdle(ctx, agent)
    send(agent, 'hit sigterm')
    await idle

    expect(backend.turns).toHaveLength(4)
    events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toMatchObject({
      kind: 'error',
      error: { code: 'TRANSPORT' },
    })
    await ctx.fiber.dispose()
  })

  it('does not leave an orphan recovery step when cancelled during SIGKILL continuation backoff', async () => {
    const backend = new ScriptedCodexBackend()
    backend.usePendingThreadId = true
    backend.scripts.push({
      events: [
        { type: 'thread-started', threadId: 'thr_exec_cancel' },
        { type: 'text-delta', itemId: 'm1', text: 'partial before kill' },
      ],
      throwError: new CodexExecSignalError('Codex exec exited (code=null, signal=SIGKILL)', 'SIGKILL'),
    })
    const ctx = await createHarness(backend, undefined, {
      transport: 'exec',
      maxExecSigkillContinuations: 2,
      retryBaseDelayMs: 5_000,
    })
    const agent = await createAgent(ctx)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'start and cancel during backoff')
    await new Promise(resolve => setTimeout(resolve, 40))
    agent.cancel({ kind: 'user' })
    await idle

    expect(backend.turns).toHaveLength(1)
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'step/start').map(e => e.data.step)).toEqual([1])
    expect(eventOf(events, 'step/end').map(e => e.data.step)).toEqual([1])
    expect(eventOf(events, 'user/message').filter(e => e.data.source.kind === 'codex-recovery')).toHaveLength(0)
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    await ctx.fiber.dispose()
  })
})
