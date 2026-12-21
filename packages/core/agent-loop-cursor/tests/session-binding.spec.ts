import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmError, createAssistantMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  CursorAgentMissingError,
  type CursorAgentHandle,
  type CursorCreateParams,
  type CursorPromptInput,
  type CursorResumeParams,
  type CursorRunHandle,
  type CursorSdkBackend,
} from '../src/cursor-client.ts'
import {
  CursorSessionBindings,
  FileBindingStore,
  buildBootstrapPrefix,
  type BindingSettings,
} from '../src/session-binding.ts'

const SESSION_ID = brandString<SessionId>('session-1')

function sessionStub(history: Session['deriveMessages'] = () => []): Session {
  return { id: SESSION_ID, deriveMessages: history } as never
}

function settings(overrides: Partial<BindingSettings> = {}): BindingSettings {
  return {
    apiKeyEnv: 'TEST_CURSOR_API_KEY',
    runtime: 'local',
    autoReview: false,
    settingSources: ['project', 'user'],
    cloudRepos: [],
    cloudAutoCreatePR: false,
    mcpServers: undefined,
    modelSwitchPolicy: 'recreate',
    bootstrapHistoryMaxChars: 4_000,
    ...overrides,
  }
}

class FakeBackend implements CursorSdkBackend {
  readonly created: CursorCreateParams[] = []
  readonly resumed: CursorResumeParams[] = []
  readonly prompts: CursorPromptInput[] = []
  resumeError: Error | undefined
  createGate: Promise<void> | undefined

  async create(params: CursorCreateParams): Promise<CursorAgentHandle> {
    this.created.push(params)
    if (this.createGate !== undefined) await this.createGate
    return this.handle(`cursor-${String(this.created.length)}`)
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    this.resumed.push(params)
    if (this.resumeError !== undefined) throw this.resumeError
    return this.handle(params.agentId)
  }

  private handle(agentId: string): CursorAgentHandle {
    return {
      agentId,
      send: async (prompt: CursorPromptInput) => {
        this.prompts.push(prompt)
        const run: CursorRunHandle = {
          stream: async function* () { return },
          cancel: async () => undefined,
        }
        return run
      },
      close: async () => undefined,
    }
  }
}

function makeBindings(
  backend: FakeBackend,
  overrides: Partial<BindingSettings> = {},
  store: FileBindingStore = new FileBindingStore(undefined),
) {
  return new CursorSessionBindings(new Context(), backend, settings(overrides), store)
}

describe('session bindings', () => {
  it('SB-01 creates and persists a binding on first contact', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const store = new FileBindingStore(undefined)
    const bindings = makeBindings(backend, {}, store)
    const bound = await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    expect(bound.handle.agentId).toBe('cursor-1')
    expect(bound.bootstrapPrefix).toBeUndefined()
    expect(backend.created[0]).toMatchObject({ apiKey: 'key-123', modelId: 'composer-2.5', cwd: '/repo' })
    await expect(store.get(SESSION_ID)).resolves.toMatchObject({ cursorAgentId: 'cursor-1', modelId: 'composer-2.5' })
    const second = await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    expect(second.handle.agentId).toBe('cursor-1')
  })

  it('SB-02 resumes a recorded agent and forwards autoReview and mcpServers', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const mcpServers = { docs: { type: 'http', url: 'https://mcp.example.com' } }
    const bindings = makeBindings(backend, { autoReview: true, mcpServers })
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    expect(backend.created).toHaveLength(1)
    expect(backend.resumed).toHaveLength(1)
    expect(backend.resumed[0]).toMatchObject({
      agentId: 'cursor-1',
      autoReview: true,
      mcpServers,
    })
  })

  it('SB-03 recreates an expired agent and replays bounded history', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const bindings = makeBindings(backend)
    const history = () => [
      createUserMessage({ content: [{ type: 'text', text: 'earlier question' }], source: { kind: 'user' } }),
      createAssistantMessage({ content: [{ type: 'text', text: 'earlier answer' }], source: { provider: 'cursor-sdk', model: 'composer-2.5' } }),
    ]
    await bindings.getOrCreateAgent({ session: sessionStub(history), modelId: 'composer-2.5', cwd: '/repo' })
    backend.resumeError = new CursorAgentMissingError('cursor agent is gone')
    const bound = await bindings.getOrCreateAgent({ session: sessionStub(history), modelId: 'composer-2.5', cwd: '/repo' })
    expect(backend.created).toHaveLength(2)
    expect(bound.handle.agentId).toBe('cursor-2')
    expect(bound.bootstrapPrefix).toContain('earlier question')
    expect(bound.bootstrapPrefix).toContain('earlier answer')
  })

  it('SB-04 propagates authentication failures instead of recreating', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const bindings = makeBindings(backend)
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    backend.resumeError = new LlmError('bad key', 'AUTH')
    await expect(bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' }))
      .rejects.toThrow('bad key')
    expect(backend.created).toHaveLength(1)
  })

  it('SB-05 recreates the agent when the model changes under the recreate policy', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const bindings = makeBindings(backend)
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    const bound = await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'gpt-5', cwd: '/repo' })
    expect(backend.created).toHaveLength(2)
    expect(backend.created[1]?.modelId).toBe('gpt-5')
    expect(bound.handle.agentId).toBe('cursor-2')
  })

  it('SB-05b passes the model through without recreating and updates the stored modelId', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const store = new FileBindingStore(undefined)
    const bindings = makeBindings(backend, { modelSwitchPolicy: 'pass-through' }, store)
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'gpt-5', cwd: '/repo' })
    expect(backend.created).toHaveLength(1)
    expect(backend.resumed).toHaveLength(1)
    expect(backend.resumed[0]?.modelId).toBe('gpt-5')
    await expect(store.get(SESSION_ID)).resolves.toMatchObject({ modelId: 'gpt-5' })
  })

  it('SB-07 records a pass-through model change without calling backend.resume', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const store = new FileBindingStore(undefined)
    const bindings = makeBindings(backend, { modelSwitchPolicy: 'pass-through' }, store)
    await bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    await bindings.recordModelChange(SESSION_ID, 'claude-sonnet-5-5')
    expect(backend.resumed).toHaveLength(0)
    await expect(store.get(SESSION_ID)).resolves.toMatchObject({ modelId: 'claude-sonnet-5-5' })
  })

  it('SB-06 serializes concurrent creation for one Session', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const backend = new FakeBackend()
    const gate = Promise.withResolvers<undefined>()
    backend.createGate = gate.promise
    const bindings = makeBindings(backend)
    const first = bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    const second = bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' })
    gate.resolve(undefined)
    const [a, b] = await Promise.all([first, second])
    expect(backend.created).toHaveLength(1)
    expect(a.handle.agentId).toBe(b.handle.agentId)
  })

  it('fails loud without a Cursor API key', async () => {
    Reflect.deleteProperty(process.env, 'TEST_CURSOR_API_KEY')
    const backend = new FakeBackend()
    const bindings = makeBindings(backend)
    await expect(bindings.getOrCreateAgent({ session: sessionStub(), modelId: 'composer-2.5', cwd: '/repo' }))
      .rejects.toMatchObject({ code: 'AUTH' })
  })
})

describe('bootstrap prefix', () => {
  it('labels history and keeps the newest bounded tail', () => {
    const history = () => [
      createUserMessage({ content: [{ type: 'text', text: 'A'.repeat(200) }], source: { kind: 'user' } }),
      createAssistantMessage({ content: [{ type: 'text', text: 'B'.repeat(200) }], source: { provider: 'cursor-sdk', model: 'composer-2.5' } }),
    ]
    const prefix = buildBootstrapPrefix(sessionStub(history), 120)
    expect(prefix).toContain('reference only')
    expect(prefix).toContain('B'.repeat(120))
    expect(prefix).not.toContain('A'.repeat(190))
  })

  it('returns undefined for an empty history', () => {
    expect(buildBootstrapPrefix(sessionStub(), 100)).toBeUndefined()
  })

  it('excludes in-flight message ids and bootstraps seeded/forked sessions with no prior binding', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const prior = createUserMessage({ content: [{ type: 'text', text: 'inherited prompt' }], source: { kind: 'user' } })
    const current = createUserMessage({ content: [{ type: 'text', text: 'new fork question' }], source: { kind: 'user' } })
    const history = () => [
      prior,
      createAssistantMessage({ content: [{ type: 'text', text: 'inherited answer' }], source: { provider: 'cursor-sdk', model: 'composer-2.5' } }),
      current,
    ]
    const backend = new FakeBackend()
    const bindings = makeBindings(backend)
    const bound = await bindings.getOrCreateAgent({
      session: sessionStub(history),
      modelId: 'composer-2.5',
      cwd: '/repo',
      excludeMessageIds: new Set([current.id]),
    })
    expect(bound.bootstrapPrefix).toContain('User: inherited prompt')
    expect(bound.bootstrapPrefix).toContain('Assistant: inherited answer')
    expect(bound.bootstrapPrefix).not.toContain('new fork question')
  })

  it('recreateAgent replaces a poisoned binding and replays recent tool actions', async () => {
    process.env.TEST_CURSOR_API_KEY = 'key-123'
    const history = () => [
      createUserMessage({ content: [{ type: 'text', text: 'fix layout' }], source: { kind: 'user' } }),
      createAssistantMessage({
        content: [
          { type: 'tool-call', id: brandString<ToolCallId>('tc-1'), name: 'edit', arguments: '{"path":"src/app.tsx"}' },
        ],
        source: { provider: 'cursor-sdk', model: 'composer-2.5' },
      }),
    ]
    const store = new FileBindingStore(undefined)
    const backend = new FakeBackend()
    const bindings = makeBindings(backend, {}, store)
    const first = await bindings.getOrCreateAgent({ session: sessionStub(history), modelId: 'composer-2.5', cwd: '/repo' })
    expect(first.handle.agentId).toBe('cursor-1')

    const recreated = await bindings.recreateAgent({ session: sessionStub(history), modelId: 'composer-2.5', cwd: '/repo' })
    expect(recreated.handle.agentId).toBe('cursor-2')
    expect(recreated.bootstrapPrefix).toContain('edit(src/app.tsx)')
    await expect(store.get(SESSION_ID)).resolves.toMatchObject({ cursorAgentId: 'cursor-2' })
  })
})
