import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import UserQuestionService, {
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import CursorAgentLoop from '../src/index.ts'
import {
  normalizeCursorToolInvocation,
  toRawEvents,
  withStallTimeout,
  type CursorAgentHandle,
  type CursorCreateParams,
  type CursorCustomTools,
  type CursorPromptInput,
  type CursorRawEvent,
  type CursorResumeParams,
  type CursorRunHandle,
  type CursorSdkBackend,
} from '../src/cursor-client.ts'
import { ASK_USER_QUESTION_TOOL, EXIT_PLAN_MODE_TOOL } from '../src/plan-mode.ts'

const ENV = 'TEST_CURSOR_PLAN_KEY'
const SESSION_ID = brandString<SessionId>('session-plan-1')

type SendOpts = Parameters<CursorAgentHandle['send']>[1]

interface PlanScript {
  readonly run: (options: SendOpts) => AsyncIterable<CursorRawEvent>
}

class PlanScriptedBackend implements CursorSdkBackend {
  readonly scripts: PlanScript[] = []
  readonly prompts: CursorPromptInput[] = []
  readonly sendOptions: SendOpts[] = []
  cancelled = 0

  async create(_params: CursorCreateParams): Promise<CursorAgentHandle> {
    return this.handle('cursor-plan-1')
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    return this.handle(params.agentId)
  }

  private handle(agentId: string): CursorAgentHandle {
    return {
      agentId,
      send: async (prompt, options) => {
        this.prompts.push(prompt)
        this.sendOptions.push(options)
        const script = this.scripts.shift() ?? {
          run: async function* () { yield { type: 'text', text: 'ok' } },
        }
        let runCancelled = false
        return {
          stream: async function* () {
            yield* script.run(options)
            if (runCancelled) yield { type: 'status', status: 'CANCELLED' }
          },
          cancel: async () => {
            this.cancelled += 1
            runCancelled = true
          },
        } satisfies CursorRunHandle
      },
      close: async () => undefined,
    }
  }
}

async function harness(backend: CursorSdkBackend) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  ctx.provide('cursorSdkBackend', backend)
  await ctx.plugin(CursorAgentLoop, {
    provider: 'cursor-sdk',
    apiKeyEnv: ENV,
    defaultModel: 'composer-2.5',
    runtime: 'local',
    autoReview: false,
    settingSources: ['project', 'user'],
    cloudRepos: [],
    cloudAutoCreatePR: false,
    stallTimeoutMs: 0,
    modelSwitchPolicy: 'pass-through',
    bootstrapHistoryMaxChars: 4_000,
  })
  return ctx
}

async function createAgent(ctx: Context): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SESSION_ID,
    agentOptions: { provider: 'cursor-sdk', model: 'composer-2.5' },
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

function sendPrompt(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function eventOf<T extends SessionEvent['type']>(
  events: readonly SessionEvent[],
  type: T,
): Extract<SessionEvent, { type: T }>[] {
  return events.filter((event): event is Extract<SessionEvent, { type: T }> => event.type === type)
}

async function assertValidV4Log(session: Session): Promise<readonly SessionEvent[]> {
  const events = await session.readEvents()
  const header = session.header
  const serializedHeader = JSON.parse(JSON.stringify({
    version: 4,
    id: header.id,
    createdAt: header.createdAt,
    isSeeded: header.isSeeded,
    delegationDepth: header.delegationDepth ?? 0,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
  })) as SessionFormatHeader
  const serializedEvents = JSON.parse(JSON.stringify(events)) as SessionFormatEvent[]
  restoreReleasedV4Artifact(
    { header: serializedHeader, inheritedEventCount: 0, events: serializedEvents },
    KNOWN_SESSION_EVENT_TYPES,
  )
  return events
}

function customToolsOf(options: SendOpts): CursorCustomTools {
  if (options?.customTools === undefined) throw new Error('expected customTools to be provided in plan mode')
  return options.customTools
}

beforeEach(() => { process.env[ENV] = 'test-cursor-key' })
afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

describe('cursor tool invocation normalization', () => {
  it('unwraps custom-user-tools MCP envelopes for exit_plan_mode and ask_user_question', () => {
    const normalized = normalizeCursorToolInvocation('mcp', {
      providerIdentifier: 'custom-user-tools',
      toolName: EXIT_PLAN_MODE_TOOL,
      args: { plan: '# Ship it\n\n1. Do A' },
    })
    expect(normalized).toEqual({
      name: EXIT_PLAN_MODE_TOOL,
      args: { plan: '# Ship it\n\n1. Do A' },
      source: 'custom-tool',
    })

    const rawEvents = toRawEvents({
      type: 'tool_call',
      agent_id: 'a1',
      run_id: 'r1',
      call_id: 'call-1',
      name: 'mcp',
      status: 'running',
      args: {
        providerIdentifier: 'custom-user-tools',
        toolName: ASK_USER_QUESTION_TOOL,
        args: { questions: [{ question: 'Pick one' }] },
      },
    })
    expect(rawEvents).toEqual([{
      type: 'tool-start',
      callId: 'call-1',
      name: ASK_USER_QUESTION_TOOL,
      args: { questions: [{ question: 'Pick one' }] },
      source: 'custom-tool',
    }])
  })

  it('normalizes built-in Cursor createPlan into exit_plan_mode with a leading # heading', () => {
    const rawEvents = toRawEvents({
      type: 'tool_call',
      agent_id: 'a1',
      run_id: 'r1',
      call_id: 'call-cp',
      name: 'createPlan',
      status: 'running',
      args: { plan: 'Step 1: edit foo.ts' },
    })
    expect(rawEvents).toEqual([{
      type: 'tool-start',
      callId: 'call-cp',
      name: EXIT_PLAN_MODE_TOOL,
      args: { plan: '# Plan\n\nStep 1: edit foo.ts' },
      source: 'cursor-create-plan',
    }])
  })

  it('keeps completed createPlan arguments on the mirrored tool-end event', () => {
    const rawEvents = toRawEvents({
      type: 'tool_call',
      agent_id: 'a1',
      run_id: 'r1',
      call_id: 'call-cp',
      name: 'createPlan',
      status: 'completed',
      args: { plan: '# Ship it\n\n1. Do A' },
      result: {},
    })
    expect(rawEvents).toEqual([{
      type: 'tool-end',
      callId: 'call-cp',
      name: EXIT_PLAN_MODE_TOOL,
      result: {},
      isError: false,
      args: { plan: '# Ship it\n\n1. Do A' },
      source: 'cursor-create-plan',
    }])
  })
})

describe('withStallTimeout interactive wait suspension', () => {
  it('defers timeout while isWaitingForUser returns true', async () => {
    let waiting = true
    let cancelled = 0
    const pending = Promise.withResolvers<string>()
    const raced = withStallTimeout(
      pending.promise,
      30,
      async () => { cancelled += 1 },
      () => waiting,
    )
    await new Promise(resolve => setTimeout(resolve, 80))
    waiting = false
    pending.resolve('done')
    await expect(raced).resolves.toBe('done')
    expect(cancelled).toBe(0)
  })
})

describe('cursor agent loop plan mode', () => {
  it('passes mode: plan and customTools while plan/mode is active, then mode: agent when off', async () => {
    const backend = new PlanScriptedBackend()
    backend.scripts.push({
      run: async function* () { yield { type: 'text', text: 'exploring in plan mode' } },
    })
    backend.scripts.push({
      run: async function* () { yield { type: 'text', text: 'acting in agent mode' } },
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)

    agent.session.append('plan/mode', { active: true })
    const firstIdle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan this change')
    await firstIdle

    expect(backend.sendOptions[0]?.mode).toBe('plan')
    expect(backend.sendOptions[0]?.customTools?.[EXIT_PLAN_MODE_TOOL]).toBeDefined()
    expect(backend.sendOptions[0]?.customTools?.[ASK_USER_QUESTION_TOOL]).toBeDefined()
    expect(backend.prompts[0]).toContain('DSH Plan Mode Instructions')

    agent.session.append('plan/mode', { active: false })
    const secondIdle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'now execute')
    await secondIdle

    expect(backend.sendOptions[1]?.mode).toBe('agent')
    expect(backend.sendOptions[1]?.customTools).toBeUndefined()
    expect(backend.prompts[1]).toBe('now execute')

    await assertValidV4Log(agent.session)
    await ctx.fiber.dispose()
  })

  it('approves exit_plan_mode, exits plan mode, and auto-executes in mode: agent in the next step', async () => {
    const backend = new PlanScriptedBackend()
    const seenRequests: AskUserQuestionRequest[] = []
    let sawWaitingDuringReview = false

    backend.scripts.push({
      run: async function* (options) {
        const tools = customToolsOf(options)
        const plan = '# Refactor Auth\n\n1. Update middleware.'
        yield { type: 'text', text: 'Here is the proposed plan.' }
        yield { type: 'tool-start', callId: 'call-exit-1', name: EXIT_PLAN_MODE_TOOL, args: { plan }, source: 'custom-tool' }
        const result = await tools[EXIT_PLAN_MODE_TOOL]!.execute({ plan }, { toolCallId: 'call-exit-1' })
        yield { type: 'tool-end', callId: 'call-exit-1', name: EXIT_PLAN_MODE_TOOL, result, isError: false, source: 'custom-tool' }
      },
    })
    backend.scripts.push({
      run: async function* () {
        yield { type: 'text', text: 'Implemented the approved plan.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (request): Promise<AskUserQuestionAnswer> => {
      seenRequests.push(request)
      sawWaitingDuringReview = backend.sendOptions[0]?.isWaitingForUser?.() === true
      return { answers: [{ id: 'plan-review', selected: ['Approve'] }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'design auth refactor')
    await idle

    expect(sawWaitingDuringReview).toBe(true)
    expect(backend.sendOptions[0]?.isWaitingForUser?.()).toBe(false)
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.questions[0]?.intent).toMatchObject({
      kind: 'plan-review',
      approve: 'Approve',
      callId: 'call-exit-1',
    })
    expect(backend.sendOptions).toHaveLength(2)
    expect(backend.sendOptions[0]?.mode).toBe('plan')
    expect(backend.sendOptions[1]?.mode).toBe('agent')
    expect(backend.sendOptions[1]?.customTools).toBeUndefined()

    const events = await assertValidV4Log(agent.session)
    const planEvents = eventOf(events, 'plan/mode')
    expect(planEvents.map(event => event.data.active)).toEqual([true, false])
    const toolCalls = eventOf(events, 'tool/call')
    expect(toolCalls[0]?.data.name).toBe(EXIT_PLAN_MODE_TOOL)
    await ctx.fiber.dispose()
  })

  it('keeps plan mode active when user dismisses review or requests revision', async () => {
    const backend = new PlanScriptedBackend()
    let revisionResult: unknown
    backend.scripts.push({
      run: async function* (options) {
        const tools = customToolsOf(options)
        const plan1 = '# Draft 1\n\nInitial'
        yield { type: 'tool-start', callId: 'call-rev-1', name: EXIT_PLAN_MODE_TOOL, args: { plan: plan1 }, source: 'custom-tool' }
        revisionResult = await tools[EXIT_PLAN_MODE_TOOL]!.execute({ plan: plan1 }, { toolCallId: 'call-rev-1' })
        yield { type: 'tool-end', callId: 'call-rev-1', name: EXIT_PLAN_MODE_TOOL, result: revisionResult, isError: true, source: 'custom-tool' }

        const plan2 = '# Draft 2\n\nUpdated'
        yield { type: 'tool-start', callId: 'call-rev-2', name: EXIT_PLAN_MODE_TOOL, args: { plan: plan2 }, source: 'custom-tool' }
        const dismissedResult = await tools[EXIT_PLAN_MODE_TOOL]!.execute({ plan: plan2 }, { toolCallId: 'call-rev-2' })
        yield { type: 'tool-end', callId: 'call-rev-2', name: EXIT_PLAN_MODE_TOOL, result: dismissedResult, isError: false, source: 'custom-tool' }
      },
    })

    const ctx = await harness(backend)
    let callCount = 0
    ctx.on('user-questions/request', async (): Promise<AskUserQuestionAnswer> => {
      callCount += 1
      if (callCount === 1) {
        return { answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'Add rollback steps' }] }
      }
      throw new UserQuestionError('dismissed', 'ASK_CANCELLED')
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan migration')
    await idle

    expect(revisionResult).toMatchObject({ isError: true })
    expect(JSON.stringify(revisionResult)).toContain('Add rollback steps')
    expect(backend.sendOptions).toHaveLength(1)
    expect(backend.cancelled).toBeGreaterThan(0)

    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'plan/mode').map(event => event.data.active)).toEqual([true])
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    expect(JSON.stringify(events)).not.toContain('Cursor run was cancelled')
    await ctx.fiber.dispose()
  })

  it('bridges ask_user_question custom tool to ctx.userQuestions', async () => {
    const backend = new PlanScriptedBackend()
    let toolOutput: unknown
    backend.scripts.push({
      run: async function* (options) {
        const tools = customToolsOf(options)
        const args = {
          questions: [{
            id: 'db',
            header: 'Storage',
            question: 'Which backend?',
            options: [{ label: 'SQLite' }, { label: 'JSON' }],
          }],
        }
        yield { type: 'tool-start', callId: 'call-ask-1', name: ASK_USER_QUESTION_TOOL, args, source: 'custom-tool' }
        toolOutput = await tools[ASK_USER_QUESTION_TOOL]!.execute(args, { toolCallId: 'call-ask-1' })
        yield { type: 'tool-end', callId: 'call-ask-1', name: ASK_USER_QUESTION_TOOL, result: toolOutput, isError: false, source: 'custom-tool' }
        yield { type: 'text', text: 'Got it, using SQLite.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (request): Promise<AskUserQuestionAnswer> => {
      expect(request.questions[0]?.question).toBe('Which backend?')
      return { answers: [{ id: 'db', selected: ['SQLite'] }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan storage')
    await idle

    expect(JSON.stringify(toolOutput)).toContain('SQLite')
    await assertValidV4Log(agent.session)
    await ctx.fiber.dispose()
  })

  it('runs fallback post-run review when Cursor emits built-in createPlan', async () => {
    const backend = new PlanScriptedBackend()
    backend.scripts.push({
      run: async function* () {
        yield {
          type: 'tool-start',
          callId: 'call-cp-1',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan: '# Builtin Plan\n\n1. Step A' },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-end',
          callId: 'call-cp-1',
          name: EXIT_PLAN_MODE_TOOL,
          result: {},
          isError: false,
          source: 'cursor-create-plan',
        }
      },
    })
    backend.scripts.push({
      run: async function* () {
        yield { type: 'text', text: 'Executed builtin plan.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (request): Promise<AskUserQuestionAnswer> => {
      expect(request.questions[0]?.intent).toMatchObject({
        kind: 'plan-review',
        approve: 'Approve',
        callId: 'call-cp-1',
      })
      return { answers: [{ id: 'plan-review', selected: ['Approve'] }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan via builtin createPlan')
    await idle

    expect(backend.sendOptions).toHaveLength(2)
    expect(backend.sendOptions[0]?.mode).toBe('plan')
    expect(backend.sendOptions[1]?.mode).toBe('agent')

    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'plan/mode').map(event => event.data.active)).toEqual([true, false])
    await ctx.fiber.dispose()
  })

  it('logs the complete createPlan markdown when the first start carries an empty plan', async () => {
    const backend = new PlanScriptedBackend()
    const plan = '# Streamed Plan\n\n1. Keep the full markdown.'
    backend.scripts.push({
      run: async function* () {
        yield {
          type: 'tool-start',
          callId: 'call-cp-empty',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan: '' },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-start',
          callId: 'call-cp-empty',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-end',
          callId: 'call-cp-empty',
          name: EXIT_PLAN_MODE_TOOL,
          result: {},
          isError: false,
          source: 'cursor-create-plan',
        }
      },
    })
    backend.scripts.push({
      run: async function* () {
        yield { type: 'text', text: 'Executed streamed plan.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (request): Promise<AskUserQuestionAnswer> => {
      expect(request.questions[0]?.detail).toBe(plan)
      expect(request.questions[0]?.intent).toMatchObject({
        kind: 'plan-review',
        callId: 'call-cp-empty',
      })
      return { answers: [{ id: 'plan-review', selected: ['Approve'] }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan via streamed createPlan')
    await idle

    const events = await assertValidV4Log(agent.session)
    const toolCalls = eventOf(events, 'tool/call').filter(event => event.data.name === EXIT_PLAN_MODE_TOOL)
    expect(toolCalls).toHaveLength(1)
    expect(JSON.parse(toolCalls[0]!.data.arguments)).toEqual({ plan })
    await ctx.fiber.dispose()
  })

  it('logs createPlan markdown from the completed event when earlier starts were empty', async () => {
    const backend = new PlanScriptedBackend()
    const plan = '# Completed Plan\n\n1. Recover args at tool end.'
    backend.scripts.push({
      run: async function* () {
        yield {
          type: 'tool-start',
          callId: 'call-cp-end',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan: '' },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-end',
          callId: 'call-cp-end',
          name: EXIT_PLAN_MODE_TOOL,
          result: {},
          isError: false,
          args: { plan },
          source: 'cursor-create-plan',
        }
      },
    })
    backend.scripts.push({
      run: async function* () {
        yield { type: 'text', text: 'Executed completed plan.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (request): Promise<AskUserQuestionAnswer> => {
      expect(request.questions[0]?.detail).toBe(plan)
      return { answers: [{ id: 'plan-review', selected: ['Approve'] }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan via completed createPlan args')
    await idle

    const events = await assertValidV4Log(agent.session)
    const toolCalls = eventOf(events, 'tool/call').filter(event => event.data.name === EXIT_PLAN_MODE_TOOL)
    expect(toolCalls).toHaveLength(1)
    expect(JSON.parse(toolCalls[0]!.data.arguments)).toEqual({ plan })
    await ctx.fiber.dispose()
  })

  it('keeps plan mode active when fallback createPlan review is dismissed', async () => {
    const backend = new PlanScriptedBackend()
    backend.scripts.push({
      run: async function* () {
        yield {
          type: 'tool-start',
          callId: 'call-cp-dismiss',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan: '# Builtin Plan\n\n1. Step A' },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-end',
          callId: 'call-cp-dismiss',
          name: EXIT_PLAN_MODE_TOOL,
          result: {},
          isError: false,
          source: 'cursor-create-plan',
        }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (): Promise<AskUserQuestionAnswer> => {
      throw new UserQuestionError('dismissed', 'ASK_CANCELLED')
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan via builtin createPlan')
    await idle

    expect(backend.sendOptions).toHaveLength(1)
    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'plan/mode').map(event => event.data.active)).toEqual([true])
    await ctx.fiber.dispose()
  })

  it('queues a revision notice when fallback createPlan review keeps planning', async () => {
    const backend = new PlanScriptedBackend()
    backend.scripts.push({
      run: async function* () {
        yield {
          type: 'tool-start',
          callId: 'call-cp-revise',
          name: EXIT_PLAN_MODE_TOOL,
          args: { plan: '# Builtin Plan\n\n1. Step A' },
          source: 'cursor-create-plan',
        }
        yield {
          type: 'tool-end',
          callId: 'call-cp-revise',
          name: EXIT_PLAN_MODE_TOOL,
          result: {},
          isError: false,
          source: 'cursor-create-plan',
        }
      },
    })
    backend.scripts.push({
      run: async function* () {
        yield { type: 'text', text: 'Revised after feedback.' }
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (): Promise<AskUserQuestionAnswer> => {
      return { answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'Add rollback steps' }] }
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan via builtin createPlan')
    await idle

    expect(backend.sendOptions.length).toBeGreaterThan(1)
    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'plan/mode').map(event => event.data.active)).toEqual([true])
    await ctx.fiber.dispose()
  })

  it('aborts pending plan review cleanly and preserves V4 validity on agent.cancel()', async () => {
    const backend = new PlanScriptedBackend()
    const reviewStarted = Promise.withResolvers<undefined>()
    backend.scripts.push({
      run: async function* (options) {
        const tools = customToolsOf(options)
        const plan = '# Long Plan\n\nDetails'
        yield { type: 'tool-start', callId: 'call-cancel-plan', name: EXIT_PLAN_MODE_TOOL, args: { plan }, source: 'custom-tool' }
        await tools[EXIT_PLAN_MODE_TOOL]!.execute({ plan }, { toolCallId: 'call-cancel-plan' })
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', (request): Promise<AskUserQuestionAnswer> => {
      reviewStarted.resolve(undefined)
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => {
          reject(new UserQuestionError('aborted', 'ASK_ABORTED'))
        }, { once: true })
      })
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan and cancel')
    await reviewStarted.promise
    agent.cancel({ kind: 'user' })
    await idle

    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'tool/result')[0]?.data.message.isError).toBe(true)
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
    await ctx.fiber.dispose()
  })

  it('completes the turn when dismissing a review makes the Cursor stream throw', async () => {
    const backend = new PlanScriptedBackend()
    backend.scripts.push({
      run: async function* (options) {
        const tools = customToolsOf(options)
        const plan = '# Dismiss Plan\n\nDetails'
        yield { type: 'tool-start', callId: 'call-dismiss-throw', name: EXIT_PLAN_MODE_TOOL, args: { plan }, source: 'custom-tool' }
        const dismissedResult = await tools[EXIT_PLAN_MODE_TOOL]!.execute({ plan }, { toolCallId: 'call-dismiss-throw' })
        yield { type: 'tool-end', callId: 'call-dismiss-throw', name: EXIT_PLAN_MODE_TOOL, result: dismissedResult, isError: false, source: 'custom-tool' }
        throw new Error('Cursor stream ended after cancel')
      },
    })

    const ctx = await harness(backend)
    ctx.on('user-questions/request', async (): Promise<AskUserQuestionAnswer> => {
      throw new UserQuestionError('dismissed', 'ASK_CANCELLED')
    })

    const agent = await createAgent(ctx)
    agent.session.append('plan/mode', { active: true })
    const idle = waitForIdle(ctx, agent)
    sendPrompt(agent, 'plan and dismiss')
    await idle

    expect(backend.cancelled).toBeGreaterThan(0)
    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'plan/mode').map(event => event.data.active)).toEqual([true])
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    expect(JSON.stringify(events)).not.toContain('Cursor run was cancelled')
    await ctx.fiber.dispose()
  })
})
