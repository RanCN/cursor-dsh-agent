import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { type StreamChunk } from '@deepseek-ai/dsh-llm'
import { CURSOR_MODEL_PARAM_RESOLVER_KEY } from '../src/cursor-client.ts'
import * as ModelCatalog from '../src/model-catalog.ts'

const ENV = 'TEST_CURSOR_CATALOG_KEY'

afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

async function harness(options: {
  dynamicDiscovery?: boolean
  discoveryCacheTtlMs?: number
  discover?: ModelCatalog.CursorModelDiscovery['listModels']
  models?: ModelCatalog.CursorModelCatalogEntry[]
} = {}) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  if (options.discover !== undefined) {
    ctx.provide(ModelCatalog.CURSOR_MODEL_DISCOVERY_KEY, { listModels: options.discover })
  }
  const plugin = await ctx.plugin(ModelCatalog, {
    provider: 'cursor-sdk',
    displayName: 'Cursor SDK',
    apiKeyEnv: ENV,
    dynamicDiscovery: options.dynamicDiscovery ?? false,
    discoveryCacheTtlMs: options.discoveryCacheTtlMs ?? 300_000,
    models: options.models ?? [
      {
        id: 'composer-2.5',
        name: 'Composer 2.5',
        description: 'first-party',
        contextWindow: 200_000,
        reasoningParamId: 'effort',
        defaultReasoningEffort: 'medium',
        reasoningEfforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
      },
      { id: 'gpt-5', name: 'GPT-5 (Cursor)', contextWindow: 200_000 },
    ],
  })
  return { ctx, plugin }
}

describe('cursor model catalog', () => {
  it('MC-01 registers the provider route and its models', async () => {
    const { ctx } = await harness()
    expect(ctx.llm.listProviders()).toContainEqual({ id: 'cursor-sdk', name: 'Cursor SDK' })
    expect(ctx.llm.listConfigurableProviders()).toContainEqual({
      provider: 'cursor-sdk',
      displayName: 'Cursor SDK',
      settingsNs: 'llm-cursor-catalog',
      settingsPath: [],
      nativeAuth: { env: [ENV], oauth: true },
    })
    const models = await ctx.llm.listModels('cursor-sdk')
    expect(models.map(model => model.id)).toEqual(['composer-2.5', 'gpt-5'])
    expect(models[0]?.inputModalities).toEqual(['text', 'image'])
  })

  it('MC-02 resolves an unlisted model id with fallback metadata', async () => {
    const { ctx } = await harness()
    const model = await ctx.llm.resolveModelInfo('cursor-sdk', 'future-model')
    expect(model).toMatchObject({ provider: 'cursor-sdk', id: 'future-model', name: 'future-model' })
    expect(model.context?.contextWindow).toBeGreaterThan(0)
  })

  it('MC-03 refuses raw ctx.llm.stream() calls', async () => {
    const { ctx } = await harness()
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({ provider: 'cursor-sdk', model: 'composer-2.5', messages: [] })) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    const finish = chunks[0]
    expect(finish?.type === 'finish' ? finish.reason : undefined).toMatchObject({
      kind: 'error',
      failure: { code: 'UNSUPPORTED_OPTION' },
    })
  })

  it('MC-04 withdraws the route when the plugin unloads', async () => {
    const { ctx, plugin } = await harness()
    expect(ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)).toBeDefined()
    await plugin.dispose()
    expect(ctx.llm.listProviders().map(provider => provider.id)).not.toContain('cursor-sdk')
    expect(ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)).toBeUndefined()
  })

  it('MC-05 discovers live models and caches them for discoveryCacheTtlMs', async () => {
    process.env[ENV] = 'live-key'
    let calls = 0
    const { ctx } = await harness({
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 60_000,
      discover: async (apiKey) => {
        calls += 1
        expect(apiKey).toBe('live-key')
        return [
          { id: 'composer-next', displayName: 'Composer Next', description: 'live model' },
        ]
      },
    })
    const first = await ctx.llm.listModels('cursor-sdk')
    const second = await ctx.llm.listModels('cursor-sdk')
    expect(calls).toBe(1)
    expect(first.map(model => model.id)).toEqual(['composer-next'])
    expect(second[0]?.name).toBe('Composer Next')
    const resolved = await ctx.llm.resolveModelInfo('cursor-sdk', 'composer-next')
    expect(resolved.name).toBe('Composer Next')
  })

  it('MC-06 falls back to static models when key is absent or discovery fails', async () => {
    const withoutKey = await harness({
      dynamicDiscovery: true,
      discover: async () => [{ id: 'should-not-run', displayName: 'Never' }],
    })
    expect((await withoutKey.ctx.llm.listModels('cursor-sdk')).map(model => model.id))
      .toEqual(['composer-2.5', 'gpt-5'])

    process.env[ENV] = 'live-key'
    const failing = await harness({
      dynamicDiscovery: true,
      discover: async () => { throw new Error('offline') },
    })
    expect((await failing.ctx.llm.listModels('cursor-sdk')).map(model => model.id))
      .toEqual(['composer-2.5', 'gpt-5'])
  })

  it('MC-07 exposes static reasoning efforts and resolves model parameters', async () => {
    const { ctx } = await harness()
    const resolved = await ctx.llm.resolveModelInfo('cursor-sdk', 'composer-2.5')
    expect(resolved.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    })
    const withoutReasoning = await ctx.llm.resolveModelInfo('cursor-sdk', 'gpt-5')
    expect(withoutReasoning.reasoning).toBeUndefined()

    const resolver = ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)
    expect(resolver?.resolveModelSelection('composer-2.5', undefined)).toEqual({ id: 'composer-2.5' })
    expect(resolver?.resolveModelSelection('composer-2.5', 'high')).toEqual({
      id: 'composer-2.5',
      params: [{ id: 'effort', value: 'high' }],
    })
  })

  it('MC-08 extracts dynamic SDK parameters and variants including defaultEffort and maxMode', async () => {
    process.env[ENV] = 'live-key'
    const { ctx } = await harness({
      dynamicDiscovery: true,
      discover: async () => [
        {
          id: 'composer-next',
          displayName: 'Composer Next',
          parameters: [
            {
              id: 'reasoning',
              displayName: 'Reasoning Effort',
              values: [
                { value: 'low', displayName: 'Low' },
                { value: 'high', displayName: 'High' },
                { value: 'max', displayName: 'Max' },
              ],
            },
          ],
          variants: [
            { params: [{ id: 'reasoning', value: 'low' }], displayName: 'Composer Next Low' },
            { params: [{ id: 'reasoning', value: 'high' }], displayName: 'Composer Next High', isDefault: true },
            {
              params: [{ id: 'reasoning', value: 'max' }],
              displayName: 'Composer Next Max',
              description: 'Deepest thinking',
              isMaxMode: true,
            },
          ],
        },
      ],
    })

    const resolved = await ctx.llm.resolveModelInfo('cursor-sdk', 'composer-next')
    expect(resolved.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max', description: 'Deepest thinking' },
      ],
      defaultEffort: 'high',
    })

    const resolver = ctx.get(CURSOR_MODEL_PARAM_RESOLVER_KEY)
    expect(resolver?.resolveModelSelection('composer-next', 'low')).toEqual({
      id: 'composer-next',
      params: [{ id: 'reasoning', value: 'low' }],
    })
    expect(resolver?.resolveModelSelection('composer-next', 'max')).toEqual({
      id: 'composer-next',
      params: [{ id: 'reasoning', value: 'max' }],
      maxMode: true,
    })
  })

  it('MC-09 extracts efforts from variants when parameters are absent and hides picker for non-reasoning models', async () => {
    process.env[ENV] = 'live-key'
    const { ctx } = await harness({
      dynamicDiscovery: true,
      discover: async () => [
        {
          id: 'variant-only',
          displayName: 'Variant Only',
          variants: [
            { params: [{ id: 'effort', value: 'low' }], displayName: 'Low' },
            { params: [{ id: 'effort', value: 'xhigh' }], displayName: 'Extra High', isDefault: true },
          ],
        },
        {
          id: 'fast-only',
          displayName: 'Fast Only',
          parameters: [
            { id: 'fast', displayName: 'Fast Mode', values: [{ value: 'true' }, { value: 'false' }] },
          ],
        },
      ],
    })

    const variantModel = await ctx.llm.resolveModelInfo('cursor-sdk', 'variant-only')
    expect(variantModel.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'xhigh', name: 'Extra High' },
      ],
      defaultEffort: 'xhigh',
    })
    const fastModel = await ctx.llm.resolveModelInfo('cursor-sdk', 'fast-only')
    expect(fastModel.reasoning).toBeUndefined()
  })
})
