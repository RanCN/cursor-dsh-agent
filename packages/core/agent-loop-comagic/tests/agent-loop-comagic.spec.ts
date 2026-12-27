import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import ComagicAgentLoop from '../src/index.ts'
import type {
  ComagicCliBackend,
  ComagicRawEvent,
  ComagicRunHandle,
  ComagicRunParams,
} from '../src/comagic-client.ts'

const SESSION_ID = brandString<SessionId>('session-1')

interface Script {
  readonly events: ComagicRawEvent[]
  readonly sessionId?: string
  readonly hold?: Promise<void>
}

class ScriptedBackend implements ComagicCliBackend {
  readonly scripts: Script[] = []
  readonly runs: ComagicRunParams[] = []
  cancelled = 0

  async run(params: ComagicRunParams): Promise<ComagicRunHandle> {
    this.runs.push(params)
    const script = this.scripts.shift() ?? { events: [] }
    const sessionId = script.sessionId ?? params.sessionId ?? 'ses_scripted'
    return {
      stream: async function* () {
        yield { type: 'init', sessionId }
        for (const event of script.events) yield event
        if (script.hold !== undefined) await script.hold
      },
      cancel: async () => {
        this.cancelled += 1
      },
    }
  }
}

async function harness(backend: ComagicCliBackend) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('comagicCliBackend', backend)
  await ctx.plugin(ComagicAgentLoop, {
    provider: 'comagic-cli',
    command: 'comagic',
    defaultModel: 'comagic-gateway/deepseek-v4p1-flash',
    defaultAgent: 'build',
    autoApprove: true,
    stallTimeoutMs: 0,
    disposeGraceMs: 50,
    bootstrapHistoryMaxChars: 4_000,
  })
  return ctx
}

async function createAgent(ctx: Context): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SESSION_ID,
    agentOptions: { provider: 'comagic-cli', model: 'comagic-gateway/deepseek-v4p1-flash' },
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

function types(events: readonly SessionEvent[]): string[] {
  return events.map(event => event.type)
}

function eventOf<T extends SessionEvent['type']>(events: readonly SessionEvent[], type: T): Extract<SessionEvent, { type: T }>[] {
  return events.filter((event): event is Extract<SessionEvent, { type: T }> => event.type === type)
}

describe('comagic agent loop', () => {
  it('records the standard turn and step lifecycle', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'Hello there' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'hi')
    await idle

    const events = (await agent.session.readEvents()).filter(event => event.type !== 'agent/inbox/spliced')
    expect(types(events)).toEqual([
      'turn/start', 'step/start', 'user/message', 'request/header', 'request/context',
      'assistant/message', 'step/end', 'turn/end',
    ])
    expect(eventOf(events, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
    expect(backend.runs[0]?.prompt).toBe('hi')
    expect(backend.runs[0]?.autoApprove).toBe(true)
    expect(backend.runs[0]?.agent).toBe('build')
    await ctx.fiber.dispose()
  })

  it('publishes contiguous assistant-stream frames', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'thinking', text: 'plan' }, { type: 'text', text: 'answer' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const frames: AssistantStreamFrame[] = []
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent) frames.push(frame)
    })
    const idle = waitForIdle(ctx, agent)
    send(agent, 'hi')
    await idle

    expect(frames[0]?.type).toBe('start')
    expect(frames.map(frame => frame.revision)).toEqual(frames.map((_frame, index) => index + 1))
    const chunks = frames.flatMap(frame => frame.type === 'chunk' ? [frame.chunk.type] : [])
    expect(chunks).toContain('reasoning-delta')
    expect(chunks).toContain('text-delta')
    await ctx.fiber.dispose()
  })

  it('mirrors Comagic tool calls without a DSH tool registry', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({
      events: [
        {
          type: 'tool',
          callId: 'call-1',
          name: 'read',
          args: { path: 'a.ts' },
          status: 'completed',
          output: 'contents',
        },
        { type: 'text', text: 'done' },
      ],
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'read it')
    await idle

    const events = await agent.session.readEvents()
    const call = eventOf(events, 'tool/call')[0]
    const result = eventOf(events, 'tool/result')[0]
    expect(call?.data).toMatchObject({ callId: 'call-1', name: 'read', arguments: '{"path":"a.ts"}' })
    expect(result?.data.message.isError).toBe(false)
    expect(ctx.get('tools')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('resumes the bound Comagic session on the next turn', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ sessionId: 'ses_bound', events: [{ type: 'text', text: 'first' }] })
    backend.scripts.push({ sessionId: 'ses_bound', events: [{ type: 'text', text: 'second' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    let idle = waitForIdle(ctx, agent)
    send(agent, 'one')
    await idle
    idle = waitForIdle(ctx, agent)
    send(agent, 'two')
    await idle

    expect(backend.runs).toHaveLength(2)
    expect(backend.runs[0]?.sessionId).toBeUndefined()
    expect(backend.runs[1]?.sessionId).toBe('ses_bound')
    await ctx.fiber.dispose()
  })

  it('cancels an active run and records the interrupted prefix', async () => {
    const backend = new ScriptedBackend()
    const hold = Promise.withResolvers<undefined>()
    backend.scripts.push({ events: [{ type: 'text', text: 'partial' }], hold: hold.promise })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'long task')
    await new Promise(resolve => setTimeout(resolve, 20))
    agent.cancel({ kind: 'user' })
    hold.resolve(undefined)
    await idle

    const events = await agent.session.readEvents()
    const message = eventOf(events, 'assistant/message').at(-1)
    expect(message?.data.interrupted).toBe(true)
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    expect(backend.cancelled).toBe(1)
    expect(agent.status).toBe('idle')
    await ctx.fiber.dispose()
  })
})
