import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import CommandsService from '@deepseek-ai/dsh-commands'
import LlmRuntime, { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import CursorAgentLoop from '../src/index.ts'
import * as ModelCatalog from '../src/model-catalog.ts'
import {
  CURSOR_MODEL_PARAM_RESOLVER_KEY,
  type CursorAgentHandle,
  type CursorCreateParams,
  type CursorPromptInput,
  type CursorResumeParams,
  type CursorRunHandle,
  type CursorSdkBackend,
} from '../src/cursor-client.ts'
import { parseFastToggleArg } from '../src/fast-mode.ts'

const ENV = 'TEST_CURSOR_FAST_KEY'
const SESSION_ID = brandString<SessionId>('session-fast-1')

type SendOpts = Parameters<CursorAgentHandle['send']>[1]

class RecordingBackend implements CursorSdkBackend {
  readonly created: CursorCreateParams[] = []
  readonly sendOptions: SendOpts[] = []

  async create(params: CursorCreateParams): Promise<CursorAgentHandle> {
    this.created.push(params)
    return this.handle('cursor-fast-1')
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    return this.handle(params.agentId)
  }

  private handle(agentId: string): CursorAgentHandle {
    return {
      agentId,
      send: async (_prompt: CursorPromptInput, options?: SendOpts) => {
        this.sendOptions.push(options)
        return {
          stream: async function* () { yield { type: 'text', text: 'ok' } },
          cancel: async () => undefined,
        } satisfies CursorRunHandle
      },
      close: async () => undefined,
    }
  }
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

const LIVE_MODELS = [
  {
    id: 'composer-2.5',
    displayName: 'Composer 2.5',
    parameters: [
      { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true', displayName: 'Fast' }] },
    ],
    variants: [
      { params: [{ id: 'fast', value: 'true' }], displayName: 'Composer 2.5', isDefault: true },
      { params: [{ id: 'fast', value: 'false' }], displayName: 'Composer 2.5' },
    ],
  },
  {
    id: 'grok-4.7',
    displayName: 'Grok 4.7',
    parameters: [
      { id: 'context', displayName: 'Context', values: [{ value: '256k' }, { value: '500k' }] },
      {
        id: 'reasoning_effort',
        displayName: 'Effort',
        values: [{ value: 'medium', displayName: 'Medium' }, { value: 'high', displayName: 'High' }],
      },
      { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true', displayName: 'Fast' }] },
    ],
    variants: [
      {
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'medium' },
          { id: 'fast', value: 'false' },
        ],
        displayName: 'Grok 4.7 Medium',
      },
      {
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'medium' },
          { id: 'fast', value: 'true' },
        ],
        displayName: 'Grok 4.7 Medium Fast',
      },
      {
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'false' },
        ],
        displayName: 'Grok 4.7 High',
      },
      {
        params: [
          { id: 'context', value: '500k' },
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'true' },
        ],
        displayName: 'Grok 4.7 High Fast',
        isDefault: true,
        isMaxMode: true,
      },
    ],
  },
  {
    id: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    parameters: [
      { id: 'effort', displayName: 'Effort', values: [{ value: 'low' }, { value: 'high' }] },
    ],
  },
]

beforeEach(() => { process.env[ENV] = 'test-cursor-key' })
afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

describe('parseFastToggleArg', () => {
  it('parses explicit on/off, bare toggle, and rejects unknown values', () => {
    expect(parseFastToggleArg('', false)).toBe(true)
    expect(parseFastToggleArg('', true)).toBe(false)
    expect(parseFastToggleArg('on', false)).toBe(true)
    expect(parseFastToggleArg('OFF', true)).toBe(false)
    expect(parseFastToggleArg('maybe', false)).toBeNull()
  })
})

describe('Cursor Fast mode parameter resolution & /fast command', () => {
  it('explicitly sends fast=false by default even when Cursor server isDefault is fast=true', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.provide(ModelCatalog.CURSOR_MODEL_DISCOVERY_KEY, { listModels: async () => LIVE_MODELS })
    await ctx.plugin(ModelCatalog, {
      provider: 'cursor-sdk',
      displayName: 'Cursor SDK',
      apiKeyEnv: ENV,
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 60_000,
      models: [],
    })
    await ctx.llm.listModels('cursor-sdk')

    const resolver = ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)
    expect(resolver).toBeDefined()
    expect(resolver?.supportsFast('composer-2.5')).toBe(true)
    expect(resolver?.supportsFast('grok-4.7')).toBe(true)
    expect(resolver?.supportsFast('claude-sonnet-5-5')).toBe(false)

    // composer-2.5 defaults to fast=false despite server isDefault being fast=true
    expect(resolver?.resolveModelSelection('composer-2.5', undefined)).toEqual({
      id: 'composer-2.5',
      params: [{ id: 'fast', value: 'false' }],
    })
    expect(resolver?.resolveModelSelection('composer-2.5', undefined, { fastMode: true })).toEqual({
      id: 'composer-2.5',
      params: [{ id: 'fast', value: 'true' }],
    })

    // grok-4.7 combines reasoning_effort with fast=false by default and fast=true when enabled
    expect(resolver?.resolveModelSelection('grok-4.7', undefined)).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'reasoning_effort', value: 'high' },
        { id: 'fast', value: 'false' },
      ],
    })
    expect(resolver?.resolveModelSelection('grok-4.7', 'medium', { fastMode: false })).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'reasoning_effort', value: 'medium' },
        { id: 'fast', value: 'false' },
      ],
    })
    expect(resolver?.resolveModelSelection('grok-4.7', 'medium', { fastMode: true })).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'reasoning_effort', value: 'medium' },
        { id: 'fast', value: 'true' },
      ],
    })

    // Non-fast model never receives a fast param even if fastMode=true
    expect(resolver?.resolveModelSelection('claude-sonnet-5-5', 'high', { fastMode: true })).toEqual({
      id: 'claude-sonnet-5-5',
      params: [{ id: 'effort', value: 'high' }],
    })
    expect(resolver?.resolveModelSelection('claude-sonnet-5-5', undefined, { fastMode: true })).toEqual({
      id: 'claude-sonnet-5-5',
    })

    await ctx.fiber.dispose()
  })

  it('defaults to fast=false in agent runs, toggles via /fast on|off, and stays V4 valid', async () => {
    const backend = new RecordingBackend()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(CommandsService)
    await ctx.plugin(LlmRuntime)
    ctx.provide('cursorSdkBackend', backend)
    ctx.provide(ModelCatalog.CURSOR_MODEL_DISCOVERY_KEY, { listModels: async () => LIVE_MODELS })
    await ctx.plugin(ModelCatalog, {
      provider: 'cursor-sdk',
      displayName: 'Cursor SDK',
      apiKeyEnv: ENV,
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 60_000,
      models: [{ id: 'composer-2.5', name: 'Composer 2.5', contextWindow: 200_000, supportsFast: true }],
    })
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

    const handle = await ctx.agents.create({
      sessionId: SESSION_ID,
      agentOptions: { provider: 'cursor-sdk', model: 'composer-2.5' },
    })
    const agent = handle.agent

    // Turn 1: default OFF -> explicitly sends fast=false
    const idle1 = waitForIdle(ctx, agent)
    send(agent, 'first')
    await idle1
    expect(backend.created[0]?.modelParams).toEqual([{ id: 'fast', value: 'false' }])
    expect(backend.sendOptions[0]?.modelParams).toEqual([{ id: 'fast', value: 'false' }])

    // Turn on Fast via /fast on
    const signal = new AbortController().signal
    const onResult = await ctx.commands.execute(agent, '/fast on', [], signal)
    expect(onResult?.result.kind).toBe('success')

    const idle2 = waitForIdle(ctx, agent)
    send(agent, 'second')
    await idle2
    expect(backend.sendOptions[1]?.modelParams).toEqual([{ id: 'fast', value: 'true' }])

    // Switch to grok-4.7 medium -> keeps Fast ON and forwards both reasoning_effort and fast=true
    agent.model.select({
      provider: 'cursor-sdk',
      model: 'grok-4.7',
      reasoningEffort: brandString<ReasoningEffortId>('medium'),
    })
    const idle3 = waitForIdle(ctx, agent)
    send(agent, 'third')
    await idle3
    expect(backend.sendOptions[2]?.modelParams).toEqual([
      { id: 'context', value: '256k' },
      { id: 'reasoning_effort', value: 'medium' },
      { id: 'fast', value: 'true' },
    ])

    // Turn off Fast via /fast off
    const offResult = await ctx.commands.execute(agent, '/fast off', [], signal)
    expect(offResult?.result.kind).toBe('success')
    const idle4 = waitForIdle(ctx, agent)
    send(agent, 'fourth')
    await idle4
    expect(backend.sendOptions[3]?.modelParams).toEqual([
      { id: 'context', value: '256k' },
      { id: 'reasoning_effort', value: 'medium' },
      { id: 'fast', value: 'false' },
    ])

    // Switch to non-fast model -> /fast on returns error and no fast param is sent
    agent.model.select({ provider: 'cursor-sdk', model: 'claude-sonnet-5-5' })
    const unsupportedResult = await ctx.commands.execute(agent, '/fast on', [], signal)
    expect(unsupportedResult?.result.kind).toBe('error')

    await assertValidV4Log(agent.session)
    await ctx.fiber.dispose()
  })
})
