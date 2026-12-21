import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId, AttachmentStore, ImageVariantId, type ImageAttachmentRef, type ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import CursorAgentLoop from '../src/index.ts'
import type {
  CursorAgentHandle,
  CursorCreateParams,
  CursorPromptInput,
  CursorRawEvent,
  CursorResumeParams,
  CursorRunHandle,
  CursorSdkBackend,
} from '../src/cursor-client.ts'
import {
  classifyCursorFailure,
  createRecoveryNotice,
  describeToolCall,
  mapCursorStatusErrorCode,
} from '../src/recovery.ts'

const ENV = 'TEST_CURSOR_RECOVERY_KEY'
const SESSION_ID = brandString<SessionId>('session-recovery')

interface ScriptedRun {
  readonly events: CursorRawEvent[]
  readonly hold?: Promise<void>
}

class RecoveryBackend implements CursorSdkBackend {
  readonly sendScripts: ScriptedRun[] = []
  readonly resumeTurnScripts: ScriptedRun[] = []
  readonly summarizeScripts: ScriptedRun[] = []
  readonly created: CursorCreateParams[] = []
  readonly prompts: CursorPromptInput[] = []
  resumeTurnCalls = 0
  summarizeCalls = 0
  closedAgents: string[] = []
  supportResumeTurn = true
  supportSummarize = true

  async create(params: CursorCreateParams): Promise<CursorAgentHandle> {
    this.created.push(params)
    return this.makeHandle(`cursor-${String(this.created.length)}`)
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    return this.makeHandle(params.agentId)
  }

  private runFrom(script: ScriptedRun): CursorRunHandle {
    return {
      stream: async function* () {
        for (const event of script.events) yield event
        if (script.hold !== undefined) await script.hold
      },
      cancel: async () => undefined,
    }
  }

  private makeHandle(agentId: string): CursorAgentHandle {
    return {
      agentId,
      send: async (prompt) => {
        this.prompts.push(prompt)
        return this.runFrom(this.sendScripts.shift() ?? { events: [] })
      },
      ...this.supportResumeTurn
        ? {
          resumeTurn: async () => {
            this.resumeTurnCalls += 1
            return this.runFrom(this.resumeTurnScripts.shift() ?? { events: [] })
          },
        }
        : {},
      ...this.supportSummarize
        ? {
          summarize: async () => {
            this.summarizeCalls += 1
            return this.runFrom(this.summarizeScripts.shift() ?? { events: [] })
          },
        }
        : {},
      close: async () => {
        this.closedAgents.push(agentId)
      },
    }
  }
}

async function createHarness(backend: CursorSdkBackend, overrides: Record<string, unknown> = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('cursorSdkBackend', backend)
  await ctx.plugin(CursorAgentLoop, {
    provider: 'cursor-sdk',
    apiKeyEnv: ENV,
    defaultModel: 'grok-4.7',
    runtime: 'local',
    autoReview: false,
    settingSources: ['project', 'user'],
    cloudRepos: [],
    cloudAutoCreatePR: false,
    stallTimeoutMs: 0,
    modelSwitchPolicy: 'pass-through',
    bootstrapHistoryMaxChars: 4_000,
    recovery: {
      maxTransientRetries: 1,
      maxCheckpointRecoveries: 1,
      retryBaseDelayMs: 5,
    },
    ...overrides,
  })
  return ctx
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

function promptText(prompt: CursorPromptInput | undefined): string {
  if (prompt === undefined) return ''
  return typeof prompt === 'string' ? prompt : prompt.text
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
  const records = JSON.parse(JSON.stringify(events)) as SessionFormatEvent[]
  restoreReleasedV4Artifact(
    { header: serializedHeader, inheritedEventCount: 0, events: records },
    KNOWN_SESSION_EVENT_TYPES,
  )
  return events
}

describe('recovery helpers', () => {
  it('maps raw Cursor error codes into canonical DSH failure codes', () => {
    expect(mapCursorStatusErrorCode('[RESOURCE_EXHAUSTED] Unable to reach')).toBe('RATE_LIMIT')
    expect(mapCursorStatusErrorCode('MAX_TOKENS')).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(mapCursorStatusErrorCode('AUTH_TOKEN_EXPIRED')).toBe('AUTH')
    expect(mapCursorStatusErrorCode(undefined)).toBe('TRANSPORT')
  })

  it('classifies fatal, resource-exhausted, and transient failures accurately', () => {
    expect(classifyCursorFailure({ message: 'bad key', code: 'AUTH' })).toBe('fatal')
    expect(classifyCursorFailure({ message: 'quota', code: 'QUOTA' }, 'PRO_USER_USAGE_LIMIT')).toBe('fatal')
    expect(classifyCursorFailure({ message: 'provider', code: 'RATE_LIMIT' }, '[RESOURCE_EXHAUSTED]')).toBe('resource-exhausted')
    expect(classifyCursorFailure(
      { message: 'provider', code: 'TRANSPORT' },
      undefined,
      { name: 'mcp', detail: 'chrome-devtools:take_screenshot', resultBytes: 246_000 },
    )).toBe('resource-exhausted')
    expect(classifyCursorFailure({ message: 'socket closed', code: 'TRANSPORT' })).toBe('transient')
  })

  it('formats MCP tool labels and model-facing recovery notices', () => {
    expect(describeToolCall('mcp', JSON.stringify({ providerIdentifier: 'chrome-devtools', toolName: 'take_screenshot' })))
      .toBe('chrome-devtools:take_screenshot')
    const notice = createRecoveryNotice({
      failure: { message: 'Unable to reach provider', code: 'RATE_LIMIT' },
      rawErrorCode: '[RESOURCE_EXHAUSTED]',
      strategy: 'recreate',
      lastTool: { name: 'mcp', detail: 'chrome-devtools:take_screenshot', resultBytes: 246_766 },
    })
    const text = notice.content[0]?.type === 'text' ? notice.content[0].text : ''
    expect(text).toContain('RESOURCE_EXHAUSTED')
    expect(text).toContain('chrome-devtools:take_screenshot')
    expect(text).toContain('Do NOT repeat large inline screenshots')
  })
})

describe('CursorLoopAgent in-turn recovery and empty-step prevention', () => {
  beforeEach(() => { process.env[ENV] = 'test-key' })
  afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

  it('retries a transient TRANSPORT failure via resumeTurn inside the same turn', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push({
      events: [{ type: 'status', status: 'ERROR', message: 'NGHTTP2_INTERNAL_ERROR' }],
    })
    backend.resumeTurnScripts.push({
      events: [{ type: 'text', text: 'Recovered after transient drop.' }],
    })

    const ctx = await createHarness(backend)
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } }))
    await idle

    expect(backend.created).toHaveLength(1)
    expect(backend.resumeTurnCalls).toBe(1)
    const events = await assertValidV4Log(agent.session)
    const turnEnd = events.find(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' ? turnEnd.data.reason : undefined).toEqual({ kind: 'completed' })
    const attempts = events.filter(event => event.type === 'assistant/attempt')
    expect(attempts).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('recovers from RESOURCE_EXHAUSTED via summarize() when compaction succeeds', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push(
      {
        events: [
          { type: 'tool-start', callId: 'c1', name: 'mcp', args: { providerIdentifier: 'chrome-devtools', toolName: 'take_screenshot' } },
          {
            type: 'tool-end',
            callId: 'c1',
            name: 'mcp',
            result: { status: 'success', value: { content: [{ image: { data: Buffer.alloc(120_000, 3) } }] } },
            isError: false,
          },
          { type: 'status', status: 'ERROR', errorCode: '[RESOURCE_EXHAUSTED]', message: 'Unable to reach the model provider' },
        ],
      },
      {
        events: [{ type: 'text', text: 'Continued after summarize.' }],
      },
    )
    backend.summarizeScripts.push({ events: [] })

    const ctx = await createHarness(backend)
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect page' }], source: { kind: 'user' } }))
    await idle

    expect(backend.created).toHaveLength(1)
    expect(backend.summarizeCalls).toBe(1)
    expect(backend.prompts).toHaveLength(2)
    expect(promptText(backend.prompts[1])).toContain('RESOURCE_EXHAUSTED')
    expect(promptText(backend.prompts[1])).toContain('chrome-devtools:take_screenshot')

    const events = await assertValidV4Log(agent.session)
    const turnEnd = events.find(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' ? turnEnd.data.reason : undefined).toEqual({ kind: 'completed' })
    const recoveryNotices = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'cursor-recovery')
    expect(recoveryNotices).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('recreates a clean Cursor agent when RESOURCE_EXHAUSTED poisons the checkpoint and summarize() also fails', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push(
      {
        events: [
          { type: 'tool-start', callId: 'c1', name: 'edit', args: { path: 'src/index.ts' } },
          { type: 'tool-end', callId: 'c1', name: 'edit', result: { ok: true }, isError: false },
          { type: 'tool-start', callId: 'c2', name: 'mcp', args: { providerIdentifier: 'chrome-devtools', toolName: 'take_screenshot' } },
          {
            type: 'tool-end',
            callId: 'c2',
            name: 'mcp',
            result: { status: 'success', value: { content: [{ image: { data: { type: 'Buffer', data: new Array(200_000).fill(1) } } }] } },
            isError: false,
          },
          { type: 'status', status: 'ERROR', errorCode: '[RESOURCE_EXHAUSTED]', message: 'Unable to reach the model provider' },
        ],
      },
      {
        events: [{ type: 'text', text: 'Finished on clean agent.' }],
      },
    )
    // Summarize also hits RESOURCE_EXHAUSTED because the checkpoint is poisoned.
    backend.summarizeScripts.push({
      events: [{ type: 'status', status: 'ERROR', errorCode: '[RESOURCE_EXHAUSTED]', message: 'Unable to reach the model provider' }],
    })

    const ctx = await createHarness(backend)
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'implement feature and verify' }], source: { kind: 'user' } }))
    await idle

    expect(backend.created).toHaveLength(2)
    expect(backend.closedAgents).toEqual(['cursor-1'])
    expect(backend.summarizeCalls).toBe(1)
    expect(backend.prompts).toHaveLength(2)
    const secondPrompt = promptText(backend.prompts[1])
    expect(secondPrompt).toContain('<<<conversation-history')
    expect(secondPrompt).toContain('edit(src/index.ts)')
    expect(secondPrompt).toContain('chrome-devtools:take_screenshot')
    expect(secondPrompt).toContain('Do NOT repeat large inline screenshots')

    const events = await assertValidV4Log(agent.session)
    const turnEnd = events.find(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' ? turnEnd.data.reason : undefined).toEqual({ kind: 'completed' })

    // Verify the mirrored screenshot tool/result was sanitized in the Session log (not 200k array numbers).
    const toolResults = events.filter(event => event.type === 'tool/result')
    const screenshotLog = toolResults[1]?.type === 'tool/result' ? toolResults[1].data.message.content[0] : undefined
    expect(screenshotLog?.type === 'text' ? screenshotLog.text.length : Infinity).toBeLessThan(1_000)
    expect(screenshotLog?.type === 'text' ? screenshotLog.text : '').toContain('"omittedBytes":200000')
    await ctx.fiber.dispose()
  })

  it('stops honestly once recovery budget is exhausted and does not open a phantom empty step', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push({
      events: [
        { type: 'tool-start', callId: 'c1', name: 'read', args: { path: 'a.ts' } },
        { type: 'tool-end', callId: 'c1', name: 'read', result: { text: 'ok' }, isError: false },
        { type: 'status', status: 'ERROR', errorCode: '[RESOURCE_EXHAUSTED]', message: 'still exhausted' },
      ],
    })

    const ctx = await createHarness(backend, {
      recovery: { maxTransientRetries: 0, maxCheckpointRecoveries: 0, retryBaseDelayMs: 0 },
    })
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'read file' }], source: { kind: 'user' } }))
    await idle

    const events = await assertValidV4Log(agent.session)
    const stepStarts = events.filter(event => event.type === 'step/start')
    expect(stepStarts.map(event => event.data.step)).toEqual([1])
    const attempts = events.filter(event => event.type === 'assistant/attempt')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.data.step).toBe(1)
    const turnEnd = events.find(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' ? turnEnd.data.reason.kind : undefined).toBe('error')
    await ctx.fiber.dispose()
  })

  it('never retries fatal AUTH failures', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push({
      events: [{ type: 'status', status: 'ERROR', errorCode: 'AUTH_TOKEN_EXPIRED', message: 'token expired' }],
    })

    const ctx = await createHarness(backend)
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await idle

    expect(backend.created).toHaveLength(1)
    expect(backend.resumeTurnCalls).toBe(0)
    expect(backend.summarizeCalls).toBe(0)
    const events = await assertValidV4Log(agent.session)
    const turnEnd = events.find(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' && turnEnd.data.reason.kind === 'error' ? turnEnd.data.reason.error.code : undefined)
      .toBe('AUTH')
    await ctx.fiber.dispose()
  })

  it('uses AttachmentStore.readImageRequest when projecting user-attached images for Cursor prompts', async () => {
    const backend = new RecoveryBackend()
    backend.sendScripts.push({ events: [{ type: 'text', text: 'saw projected image' }] })
    const targets: ImageRequestTarget[] = []

    class StubAttachments extends AttachmentStore {
      readonly imageLimits = {
        maxImageBytes: 10_000_000,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 10_000_000,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
      }
      validateImage(): Promise<void> { return Promise.resolve() }
      saveImage(): Promise<ImageAttachmentRef> { return Promise.reject(/* plain-error: unused test stub */ new Error('unused')) }
      readImage(): Promise<never> { return Promise.reject(/* plain-error: readImageRequest should win */ new Error('readImage should not be called')) }
      override async readImageRequest(ref: ImageAttachmentRef, target: ImageRequestTarget) {
        targets.push(target)
        return {
          variantId: ImageVariantId('v-1'),
          attachment: ref,
          data: new Uint8Array([1, 2, 3, 4]),
          mediaType: 'image/jpeg' as const,
          bytes: 4,
          width: 640,
          height: 480,
          depth: 'uchar' as const,
          space: 'srgb' as const,
          hasAlpha: false,
        }
      }
    }

    const ctx = await createHarness(backend, {
      promptImageTarget: { maxDimension: 800, maxBytes: 180_000, targetBytes: 100_000 },
    })
    await ctx.plugin(StubAttachments)
    const { agent } = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'grok-4.7' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'check screenshot' },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('att-1'),
            mediaType: 'image/png',
            bytes: 300_000,
            width: 1920,
            height: 1080,
            name: 'shot.png',
          },
        },
      ],
    }))
    await idle

    expect(targets).toEqual([{ width: 800, height: 800, maxImageBytes: 180_000, imageTargetBytes: 100_000 }])
    const prompt = backend.prompts[0]
    expect(typeof prompt).toBe('object')
    if (typeof prompt === 'object') {
      expect(prompt.images).toEqual([{
        data: Buffer.from([1, 2, 3, 4]).toString('base64'),
        mimeType: 'image/jpeg',
      }])
    }
    await ctx.fiber.dispose()
  })
})
