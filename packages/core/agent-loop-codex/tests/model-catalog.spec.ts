import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRegistry from '@deepseek-ai/dsh-llm'
import * as catalogPlugin from '../src/model-catalog.ts'
import { listCodexModels, type CodexModelDiscovery } from '../src/codex-client.ts'

describe('Codex virtual model catalog', () => {
  it('exposes dynamically discovered models with reasoning efforts and image modality', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRegistry)
    const discovery: CodexModelDiscovery = {
      listModels: async () => [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT-6.3 Astra',
          description: 'Live model',
          hidden: false,
          isDefault: true,
          inputModalities: ['text', 'image'],
          defaultReasoningEffort: 'ultra',
          supportedReasoningEfforts: [
            { id: 'high' },
            { id: 'ultra' },
          ],
        },
        {
          id: 'internal-hidden',
          displayName: 'Hidden',
          hidden: true,
          isDefault: false,
          inputModalities: ['text'],
          supportedReasoningEfforts: [],
        },
      ],
    }
    ctx.provide(catalogPlugin.CODEX_MODEL_DISCOVERY_KEY, discovery)
    await ctx.plugin(catalogPlugin, {
      provider: 'codex-app-server',
      displayName: 'Codex App Server',
      command: 'codex',
      extraArgs: [],
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 60_000,
      models: [{
        id: 'fallback-model',
        name: 'Fallback',
        description: 'Static',
        contextWindow: 200_000,
      }],
    })

    const listed = await ctx.llm.listModels('codex-app-server')
    expect(listed.map(m => m.id)).toEqual(['gpt-6.3-astra'])
    expect(listed[0]?.inputModalities).toEqual(['text', 'image'])

    const resolved = await ctx.llm.resolveModelInfo('codex-app-server', 'gpt-6.3-astra')
    expect(resolved.context?.contextWindow).toBe(200_000)
    expect(resolved.reasoning?.defaultEffort).toBe('ultra')
    expect(resolved.reasoning?.efforts.map(e => e.name)).toEqual(['High', 'Ultra'])
    await ctx.fiber.dispose()
  })

  it('falls back to static models when dynamic discovery fails', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRegistry)
    ctx.provide(catalogPlugin.CODEX_MODEL_DISCOVERY_KEY, {
      listModels: async () => { throw new Error('codex binary unavailable') },
    })
    await ctx.plugin(catalogPlugin, {
      provider: 'codex-app-server',
      displayName: 'Codex App Server',
      command: 'codex',
      extraArgs: [],
      dynamicDiscovery: true,
      discoveryCacheTtlMs: 0,
      models: [{
        id: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        description: 'Fallback model',
        contextWindow: 200_000,
        defaultReasoningEffort: 'high',
        reasoningEfforts: [{ id: 'high', name: 'High' }],
      }],
    })

    const listed = await ctx.llm.listModels('codex-app-server')
    expect(listed.map(m => m.id)).toEqual(['gpt-6.3-astra'])
    const resolved = await ctx.llm.resolveModelInfo('codex-app-server', 'gpt-6.3-astra')
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    await ctx.fiber.dispose()
  })

  it('reuses codexAgentLoop.backend inside listCodexModels instead of spawning a duplicate server', async () => {
    const ctx = new Context()
    let calls = 0
    ctx.provide('codexAgentLoop', {
      backend: {
        listModels: async () => {
          calls += 1
          return [{
            id: 'gpt-6.3-astra',
            displayName: 'GPT-6.3 Astra',
            hidden: false,
            isDefault: true,
            inputModalities: ['text', 'image'],
            supportedReasoningEfforts: [],
          }]
        },
      },
    } as never)

    const models = await listCodexModels(ctx, 'codex', [], 1_000)
    expect(calls).toBe(1)
    expect(models.map(m => m.id)).toEqual(['gpt-6.3-astra'])
    await ctx.fiber.dispose()
  })
})
