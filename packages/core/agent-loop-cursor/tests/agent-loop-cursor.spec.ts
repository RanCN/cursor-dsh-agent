import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { AttachmentId, type FileAttachmentRef, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import CursorAgentLoop from '../src/index.ts'
import * as ModelCatalog from '../src/model-catalog.ts'
import type {
  CursorAgentHandle,
  CursorCreateParams,
  CursorPromptInput,
  CursorRawEvent,
  CursorResumeParams,
  CursorRunHandle,
  CursorSdkBackend,
} from '../src/cursor-client.ts'

const ENV = 'TEST_CURSOR_API_KEY'
const SESSION_ID = brandString<SessionId>('session-1')

/** One run script: yielded events, optionally held open until cancellation. */
interface Script {
  readonly events: CursorRawEvent[]
  readonly hold?: Promise<void>
  readonly throwOnHold?: Error
  readonly sendGate?: Promise<void>
}

class ScriptedBackend implements CursorSdkBackend {
  readonly scripts: Script[] = []
  readonly created: CursorCreateParams[] = []
  readonly resumed: CursorResumeParams[] = []
  readonly prompts: CursorPromptInput[] = []
  readonly sendOptions: Array<Parameters<CursorAgentHandle['send']>[1]> = []
  cancelled = 0
  closed = 0

  async create(params: CursorCreateParams): Promise<CursorAgentHandle> {
    this.created.push(params)
    return this.handle(`cursor-${String(this.created.length)}`)
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    this.resumed.push(params)
    return this.handle(params.agentId)
  }

  private handle(agentId: string): CursorAgentHandle {
    return {
      agentId,
      send: async (prompt: CursorPromptInput, options?: Parameters<CursorAgentHandle['send']>[1]) => {
        this.prompts.push(prompt)
        this.sendOptions.push(options)
        const script = this.scripts.shift() ?? { events: [] }
        if (script.sendGate !== undefined) await script.sendGate
        const run: CursorRunHandle = {
          stream: async function* () {
            for (const event of script.events) yield event
            if (script.hold !== undefined) await script.hold
            if (script.throwOnHold !== undefined) throw script.throwOnHold
          },
          cancel: async () => {
            this.cancelled += 1
          },
        }
        return run
      },
      close: async () => {
        this.closed += 1
      },
    }
  }
}

async function harness(backend: CursorSdkBackend, overrides: Record<string, unknown> = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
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
    modelSwitchPolicy: 'recreate',
    bootstrapHistoryMaxChars: 4_000,
    ...overrides,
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

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function types(events: readonly SessionEvent[]): string[] {
  return events.map(event => event.type)
}

function eventOf<T extends SessionEvent['type']>(events: readonly SessionEvent[], type: T): Extract<SessionEvent, { type: T }>[] {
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

beforeEach(() => { process.env[ENV] = 'test-cursor-key' })
afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

describe('cursor agent loop', () => {
  it('AL-01 records the standard turn and step lifecycle', async () => {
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
    expect(backend.prompts[0]).toBe('hi')
    expect(backend.created[0]).toMatchObject({ modelId: 'composer-2.5', apiKey: 'test-cursor-key' })
    await ctx.fiber.dispose()
  })

  it('AL-02 publishes contiguous assistant-stream frames', async () => {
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
    const end = frames.at(-1)
    expect(end?.type === 'end' ? end.outcome.kind : undefined).toBe('committed')
    expect(end?.type === 'end' && end.outcome.kind === 'committed' ? end.outcome.eventType : undefined)
      .toBe('assistant/message')
    const chunks = frames.flatMap(frame => frame.type === 'chunk' ? [frame.chunk.type] : [])
    expect(chunks).toContain('reasoning-delta')
    expect(chunks).toContain('text-delta')
    await ctx.fiber.dispose()
  })

  it('AL-03 mirrors Cursor tool calls without a DSH tool registry', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({
      events: [
        { type: 'tool-start', callId: 'call-1', name: 'read', args: { path: 'a.ts' } },
        { type: 'tool-end', callId: 'call-1', name: 'read', result: 'contents', isError: false },
        { type: 'text', text: 'done' },
      ],
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'read it')
    await idle

    const events = await assertValidV4Log(agent.session)
    const call = eventOf(events, 'tool/call')[0]
    const result = eventOf(events, 'tool/result')[0]
    const assistantMessages = eventOf(events, 'assistant/message')
    expect(assistantMessages[0]?.data.message.content).toEqual([
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.ts"}' },
    ])
    expect(call?.data).toMatchObject({ callId: 'call-1', name: 'read', arguments: '{"path":"a.ts"}' })
    expect(result?.data.message.isError).toBe(false)
    expect(types(events).indexOf('tool/call')).toBeLessThan(types(events).indexOf('tool/result'))
    expect(ctx.get('tools')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('AL-04 cancels an active run and records the interrupted prefix', async () => {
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

  it('AL-05 consumes steering as the next step of the same turn', async () => {
    const backend = new ScriptedBackend()
    const hold = Promise.withResolvers<undefined>()
    backend.scripts.push({ events: [{ type: 'text', text: 'first' }], hold: hold.promise })
    backend.scripts.push({ events: [{ type: 'text', text: 'second' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'start')
    await new Promise(resolve => setTimeout(resolve, 20))
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'more' }], source: { kind: 'user' } }))
    hold.resolve(undefined)
    await idle

    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/start')).toHaveLength(1)
    expect(eventOf(events, 'step/start')).toHaveLength(2)
    expect(backend.prompts).toEqual(['start', 'more'])
    await ctx.fiber.dispose()
  })

  it('AL-05b queues a follow-up as the next turn', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'first' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'second' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'one')
    send(agent, 'two')
    await idle

    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/start')).toHaveLength(2)
    expect(backend.prompts).toEqual(['one', 'two'])
    await ctx.fiber.dispose()
  })

  it('AL-07 applies a recorded model selection on the next turn', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'first' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'second' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const first = waitForIdle(ctx, agent)
    send(agent, 'one')
    await first
    agent.model.select({ provider: 'cursor-sdk', model: 'gpt-5' })
    const second = waitForIdle(ctx, agent)
    send(agent, 'two')
    await second

    const events = await agent.session.readEvents()
    const headers = eventOf(events, 'request/header')
    expect(headers.at(-1)?.data.header.config.model).toBe('gpt-5')
    expect(backend.created).toHaveLength(2)
    expect(backend.created[1]?.modelId).toBe('gpt-5')
    await ctx.fiber.dispose()
  })

  it('AL-08 drains live agents when the factory unloads', async () => {
    const backend = new ScriptedBackend()
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    await expect(ctx.fiber.dispose()).resolves.toBeUndefined()
    expect(agent.status).toBe('idle')
  })

  it('reuses the live Cursor handle across turns without leaking handles', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'r1' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'r2' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'r3' }] })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)

    for (const text of ['t1', 't2', 't3']) {
      const idle = waitForIdle(ctx, agent)
      send(agent, text)
      await idle
    }

    expect(backend.created).toHaveLength(1)
    expect(backend.resumed).toHaveLength(0)
    expect(backend.closed).toBe(0)
    await ctx.fiber.dispose()
    expect(backend.closed).toBe(1)
  })

  it('surfaces Cursor status ERROR as a failed turn instead of completed', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({
      events: [{ type: 'status', status: 'ERROR', message: 'upstream model rejected request' }],
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'trigger error')
    await idle

    const events = await agent.session.readEvents()
    const turnEnd = eventOf(events, 'turn/end').at(-1)
    expect(turnEnd?.data.reason).toMatchObject({
      kind: 'error',
      error: { message: 'upstream model rejected request' },
    })
    expect(eventOf(events, 'assistant/message')).toHaveLength(0)
    expect(eventOf(events, 'assistant/attempt')).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('cancels the run and skips live.start when cancelled during send()', async () => {
    const backend = new ScriptedBackend()
    const sendGate = Promise.withResolvers<undefined>()
    backend.scripts.push({ events: [{ type: 'text', text: 'late' }], sendGate: sendGate.promise })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const frames: AssistantStreamFrame[] = []
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent) frames.push(frame)
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'slow send')
    await new Promise(resolve => setTimeout(resolve, 20))
    agent.cancel({ kind: 'user' })
    sendGate.resolve(undefined)
    await idle

    expect(backend.cancelled).toBe(1)
    expect(frames).toHaveLength(0)
    const events = await agent.session.readEvents()
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
    await ctx.fiber.dispose()
  })

  it('AL-06 persists bindings through bindingFallbackPath and resumes across instances', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cursor-binding-test-'))
    const bindingFile = join(dir, 'bindings.json')
    try {
      const backend1 = new ScriptedBackend()
      backend1.scripts.push({ events: [{ type: 'text', text: 'turn 1 reply' }] })
      const ctx1 = await harness(backend1, { bindingFallbackPath: bindingFile })
      const agent1 = await createAgent(ctx1)
      const idle1 = waitForIdle(ctx1, agent1)
      send(agent1, 'remember this')
      await idle1
      const seedEvents = await agent1.session.readEvents()
      await ctx1.fiber.dispose()

      const backend2 = new ScriptedBackend()
      backend2.scripts.push({ events: [{ type: 'text', text: 'turn 2 reply' }] })
      const ctx2 = await harness(backend2, { bindingFallbackPath: bindingFile })
      const data2 = await ctx2.sessionData.create(SESSION_ID, undefined, { seed: seedEvents })
      const handle2 = await ctx2.agents.createFromData(data2, {
        mode: 'restore',
        agentOptions: { provider: 'cursor-sdk', model: 'composer-2.5' },
      })
      const idle2 = waitForIdle(ctx2, handle2.agent)
      send(handle2.agent, 'follow up after restart')
      await idle2

      expect(backend2.created).toHaveLength(0)
      expect(backend2.resumed).toHaveLength(1)
      expect(backend2.resumed[0]?.agentId).toBe('cursor-1')
      await ctx2.fiber.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('commits intermediate assistant messages before tool calls in chronological order', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({
      events: [
        { type: 'text', text: 'Checking file' },
        { type: 'tool-start', callId: 'call-seq', name: 'Read', args: { path: 'x.ts' } },
        { type: 'tool-end', callId: 'call-seq', name: 'Read', result: 'ok', isError: false },
        { type: 'text', text: 'All done' },
      ],
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'inspect x.ts')
    await idle

    const allEvents = await assertValidV4Log(agent.session)
    const events = allEvents.filter(event =>
      event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result',
    )
    expect(types(events)).toEqual(['assistant/message', 'tool/call', 'tool/result', 'assistant/message'])
    const messages = eventOf(events, 'assistant/message')
    expect(messages[0]?.data.step).toBe(1)
    expect(messages[0]?.data.message.content).toEqual([
      { type: 'text', text: 'Checking file' },
      { type: 'tool-call', id: 'call-seq', name: 'Read', arguments: '{"path":"x.ts"}' },
    ])
    expect(messages[1]?.data.step).toBe(2)
    expect(messages[1]?.data.message.content).toEqual([{ type: 'text', text: 'All done' }])
    expect(eventOf(allEvents, 'step/start').map(e => e.data.step)).toEqual([1, 2])
    expect(eventOf(allEvents, 'step/end').map(e => e.data.step)).toEqual([1, 2])
    await ctx.fiber.dispose()
  })

  it('produces V4-valid logs across multi-round, parallel, and textless tool calls', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({
      events: [
        { type: 'thinking', text: 'inspecting repo' },
        { type: 'tool-start', callId: 'c1', name: 'read', args: { path: 'a.ts' } },
        { type: 'tool-end', callId: 'c1', name: 'read', result: 'ok', isError: false },
        // Overlapping parallel tool calls (second arrives before first completes).
        { type: 'text', text: 'Running two checks' },
        { type: 'tool-start', callId: 'c2', name: 'shell', args: { cmd: 'ls' } },
        { type: 'tool-start', callId: 'c3', name: 'read', args: { path: 'b.ts' } },
        { type: 'tool-end', callId: 'c3', name: 'read', result: 'b', isError: false },
        { type: 'tool-end', callId: 'c2', name: 'shell', result: 'files', isError: false },
        // Immediate batched tool-starts with no preceding text.
        {
          type: 'tool-starts',
          calls: [
            { callId: 'c4', name: 'grep', args: { pattern: 'foo' } },
            { callId: 'c5', name: 'read', args: { path: 'c.ts' } },
          ],
        },
        { type: 'tool-end', callId: 'c4', name: 'grep', result: [], isError: false },
        { type: 'tool-end', callId: 'c5', name: 'read', result: 'c', isError: false },
        { type: 'text', text: 'Finished all checks' },
      ],
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'check everything')
    await idle

    const events = await assertValidV4Log(agent.session)
    expect(eventOf(events, 'step/start').map(e => e.data.step)).toEqual([1, 2, 3, 4])
    expect(eventOf(events, 'step/end').map(e => e.data.step)).toEqual([1, 2, 3, 4])
    expect(eventOf(events, 'tool/call')).toHaveLength(5)
    expect(eventOf(events, 'tool/result')).toHaveLength(5)
    const finalMessage = eventOf(events, 'assistant/message').at(-1)
    expect(finalMessage?.data.step).toBe(4)
    expect(finalMessage?.data.message.content).toEqual([{ type: 'text', text: 'Finished all checks' }])
    await ctx.fiber.dispose()
  })

  it('settles pending tools and keeps V4 log valid when aborted with a thrown stream error mid-tool', async () => {
    const backend = new ScriptedBackend()
    const hold = Promise.withResolvers<undefined>()
    backend.scripts.push({
      events: [
        { type: 'text', text: 'Starting shell' },
        { type: 'tool-start', callId: 'c-abort', name: 'shell', args: { cmd: 'sleep 99' } },
      ],
      hold: hold.promise,
      throwOnHold: new Error('stream aborted by remote'),
    })
    const ctx = await harness(backend)
    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    send(agent, 'run slow command')
    await new Promise(resolve => setTimeout(resolve, 20))
    agent.cancel({ kind: 'user' })
    hold.resolve(undefined)
    await idle

    const events = await assertValidV4Log(agent.session)
    const results = eventOf(events, 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0]?.data.message.toolCallId).toBe('c-abort')
    expect(results[0]?.data.message.isError).toBe(true)
    expect(eventOf(events, 'turn/end').at(-1)?.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
    await ctx.fiber.dispose()
  })

  it('does not duplicate the current user message in bootstrapPrefix when recreating on model switch', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'first reply' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'second reply' }] })
    const ctx = await harness(backend, { modelSwitchPolicy: 'recreate' })
    const agent = await createAgent(ctx)

    const first = waitForIdle(ctx, agent)
    send(agent, 'turn one prompt')
    await first

    agent.model.select({ provider: 'cursor-sdk', model: 'gpt-5' })
    const second = waitForIdle(ctx, agent)
    send(agent, 'turn two prompt')
    await second

    const secondPrompt = backend.prompts[1]
    expect(typeof secondPrompt).toBe('string')
    if (typeof secondPrompt === 'string') {
      expect(secondPrompt).toContain('User: turn one prompt')
      expect(secondPrompt).toContain('Assistant: first reply')
      expect(secondPrompt.split('turn two prompt')).toHaveLength(2)
    }
    await assertValidV4Log(agent.session)
    await ctx.fiber.dispose()
  })

  it('forwards readable file handle paths and inline base64 images to Cursor SDK', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'saw attachments' }] })
    const ctx = await harness(backend)
    const imageRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('sha256:1111111111111111111111111111111111111111111111111111111111111111'),
      mediaType: 'image/png',
      bytes: 4,
      width: 10,
      height: 10,
      name: 'shot.png',
    }
    const fileRef: FileAttachmentRef = {
      attachmentId: AttachmentId('sha256:2222222222222222222222222222222222222222222222222222222222222222'),
      bytes: 12,
      name: 'notes.txt',
    }
    ctx.provide('attachments', {
      fileHostPath: () => '/tmp/dsh-files/notes.txt',
      readImage: async () => ({ ref: imageRef, data: new Uint8Array([1, 2, 3, 4]) }),
    } as never)

    const agent = await createAgent(ctx)
    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({
      content: [
        { type: 'text', text: 'review these' },
        { type: 'file', attachment: fileRef },
        { type: 'image', attachment: imageRef },
      ],
      source: { kind: 'user' },
    }))
    await idle

    const sent = backend.prompts[0]
    expect(typeof sent).toBe('object')
    if (typeof sent === 'object') {
      expect(sent.text).toContain('review these')
      expect(sent.text).toContain('/tmp/dsh-files/notes.txt')
      expect(sent.images).toEqual([{ data: 'AQIDBA==', mimeType: 'image/png' }])
    }
    await ctx.fiber.dispose()
  })

  it('forwards reasoningEffort changes on the same model without recreating the live Cursor agent', async () => {
    const backend = new ScriptedBackend()
    backend.scripts.push({ events: [{ type: 'text', text: 'low reply' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'max reply' }] })
    backend.scripts.push({ events: [{ type: 'text', text: 'default reply' }] })

    const ctx = await harness(backend)
    await ctx.plugin(LlmRuntime)
    ctx.provide(ModelCatalog.CURSOR_MODEL_DISCOVERY_KEY, {
      listModels: async () => [
        {
          id: 'composer-next',
          displayName: 'Composer Next',
          parameters: [
            {
              id: 'reasoning',
              values: [
                { value: 'low', displayName: 'Low' },
                { value: 'max', displayName: 'Max' },
              ],
            },
          ],
          variants: [
            { params: [{ id: 'reasoning', value: 'low' }], displayName: 'Low', isDefault: true },
            { params: [{ id: 'reasoning', value: 'max' }], displayName: 'Max', isMaxMode: true },
          ],
        },
      ],
    })
    await ctx.plugin(ModelCatalog, {
      provider: 'cursor-sdk',
      displayName: 'Cursor SDK',
      apiKeyEnv: ENV,
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 60_000,
      models: [],
    })
    await ctx.llm.listModels('cursor-sdk')

    const handle = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: {
        provider: 'cursor-sdk',
        model: 'composer-next',
        reasoningEffort: brandString<ReasoningEffortId>('low'),
      },
    })
    const agent = handle.agent

    const first = waitForIdle(ctx, agent)
    send(agent, 'step 1')
    await first

    agent.model.select({
      provider: 'cursor-sdk',
      model: 'composer-next',
      reasoningEffort: brandString<ReasoningEffortId>('max'),
    })
    const second = waitForIdle(ctx, agent)
    send(agent, 'step 2')
    await second

    agent.model.select({
      provider: 'cursor-sdk',
      model: 'composer-next',
    })
    const third = waitForIdle(ctx, agent)
    send(agent, 'step 3')
    await third

    expect(backend.created).toHaveLength(1)
    expect(backend.resumed).toHaveLength(0)
    expect(backend.created[0]).toMatchObject({
      modelId: 'composer-next',
      modelParams: [{ id: 'reasoning', value: 'low' }],
    })
    expect(backend.sendOptions[0]).toEqual({
      modelId: 'composer-next',
      modelParams: [{ id: 'reasoning', value: 'low' }],
      mode: 'agent',
    })
    expect(backend.sendOptions[1]).toEqual({
      modelId: 'composer-next',
      modelParams: [{ id: 'reasoning', value: 'max' }],
      maxMode: true,
      mode: 'agent',
    })
    expect(backend.sendOptions[2]).toEqual({
      modelId: 'composer-next',
      mode: 'agent',
    })

    const headers = eventOf(await agent.session.readEvents(), 'request/header')
    expect(headers.map(event => event.data.header.config.reasoningEffort)).toEqual(['low', 'max', undefined])
    await ctx.fiber.dispose()
  })
})
