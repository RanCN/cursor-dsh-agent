/**
 * Virtual `comagic-cli` model catalog: registers a provider route so selectors
 * can list Comagic models without any local model adapter. When
 * `dynamicDiscovery` is enabled, live ids from `comagic models` supersede the
 * static fallback list.
 *
 * @module @deepseek-ai/dsh-agent-loop-comagic/model-catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import {
  LlmAdapter,
  LlmError,
  errorChain,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type ModelModality,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  modelCatalogConfigSchema,
  type ComagicModelCatalogEntry,
  type ModelCatalogSettings,
} from './config.ts'
import {
  COMAGIC_MODEL_DISCOVERY_KEY,
  listComagicModels,
  type ComagicModelDiscovery,
} from './comagic-client.ts'

/** Schemastery schema for this plugin's configuration. */
export const Config: typeof modelCatalogConfigSchema = modelCatalogConfigSchema
export type { ComagicModelCatalogEntry, ModelCatalogSettings }

export { COMAGIC_MODEL_DISCOVERY_KEY }

/** Cordis plugin name. */
export const name = 'llm-comagic-catalog'
/** The LLM registry must exist before this catalog can register a route. */
export const inject = ['llm']

/** Fallback context capacity for a model id outside the configured catalog. */
const UNLISTED_CONTEXT_WINDOW = 200_000
/** Comagic CLI prompts currently carry text only. */
const COMAGIC_INPUT_MODALITIES: readonly ModelModality[] = ['text']

/** Resolved internal catalog entry. */
interface ResolvedCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow: number
}

/** Cached dynamic catalog result. */
interface DiscoveryCache {
  readonly expiresAt: number
  readonly models: readonly ResolvedCatalogModel[]
}

function fromStaticEntry(entry: ComagicModelCatalogEntry): ResolvedCatalogModel {
  return {
    id: entry.id,
    name: entry.name,
    ...entry.description === undefined ? {} : { description: entry.description },
    contextWindow: entry.contextWindow ?? UNLISTED_CONTEXT_WINDOW,
  }
}

function displayNameOf(id: string, staticEntry: ResolvedCatalogModel | undefined): string {
  if (staticEntry !== undefined) return staticEntry.name
  const slash = id.lastIndexOf('/')
  return slash === -1 ? id : id.slice(slash + 1)
}

/* jscpd:ignore-start -- virtual catalog discovery matches the Cursor model catalog. */
/** Adapter that owns the virtual route's catalog. */
class ComagicModelCatalogAdapter extends LlmAdapter {
  private readonly staticEntries: readonly ResolvedCatalogModel[]
  private readonly staticById: ReadonlyMap<string, ResolvedCatalogModel>
  private dynamicById = new Map<string, ResolvedCatalogModel>()
  private cache: DiscoveryCache | undefined
  private inFlightDiscovery: Promise<readonly ResolvedCatalogModel[]> | undefined

  /**
   * @param ctx - plugin context for optional discovery and logging.
   * @param settings - resolved catalog settings.
   * @param discover - model discovery function.
   */
  constructor(
    private readonly ctx: Context,
    private readonly settings: ModelCatalogSettings,
    private readonly discover: ComagicModelDiscovery,
  ) {
    super()
    this.staticEntries = settings.models.map(fromStaticEntry)
    this.staticById = new Map(this.staticEntries.map(model => [model.id, model]))
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: this.settings.displayName }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const entries = await this.resolveCatalogEntries()
    return entries.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      inputModalities: COMAGIC_INPUT_MODALITIES,
    }))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (this.dynamicById.size === 0 && this.settings.dynamicDiscovery && this.cache === undefined) {
      await this.resolveCatalogEntries()
    }
    const entry = this.dynamicById.get(model) ?? this.staticById.get(model)
    const contextWindow = entry?.contextWindow ?? UNLISTED_CONTEXT_WINDOW
    return {
      provider,
      id: model,
      name: entry?.name ?? model,
      ...entry?.description === undefined ? {} : { description: entry.description },
      inputModalities: COMAGIC_INPUT_MODALITIES,
      context: { contextWindow },
    }
  }

  /** Kick off background discovery so the selector is warm early. */
  prefetch(): void {
    if (!this.settings.dynamicDiscovery) return
    void this.resolveCatalogEntries().catch((error: unknown) => {
      this.ctx.logger.debug(`comagic model catalog: prefetch failed: ${errorChain(error)}`)
    })
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new LlmError(
      'comagic-cli is driven by dsh-agent-loop-comagic and does not serve raw ctx.llm.stream() calls.',
      'UNSUPPORTED_OPTION',
    )
  }

  private resolveCatalogEntries(): Promise<readonly ResolvedCatalogModel[]> {
    if (!this.settings.dynamicDiscovery) return Promise.resolve(this.staticEntries)
    const now = Date.now()
    if (this.cache !== undefined && this.settings.discoveryCacheTtlMs > 0 && now < this.cache.expiresAt) {
      return Promise.resolve(this.cache.models)
    }
    if (this.inFlightDiscovery !== undefined) return this.inFlightDiscovery
    const pending = this.fetchCatalogEntries(now).finally(() => {
      if (this.inFlightDiscovery === pending) this.inFlightDiscovery = undefined
    })
    this.inFlightDiscovery = pending
    return pending
  }

  private async fetchCatalogEntries(now: number): Promise<readonly ResolvedCatalogModel[]> {
    try {
      const remote = await this.discover.listModels()
      if (remote.length === 0) return this.staticEntries
      const mapped = remote.map((id) => {
        const staticEntry = this.staticById.get(id)
        return {
          id,
          name: displayNameOf(id, staticEntry),
          ...staticEntry?.description === undefined ? {} : { description: staticEntry.description },
          contextWindow: staticEntry?.contextWindow ?? UNLISTED_CONTEXT_WINDOW,
        }
      })
      this.dynamicById = new Map(mapped.map(entry => [entry.id, entry]))
      if (this.settings.discoveryCacheTtlMs > 0) {
        this.cache = { expiresAt: now + this.settings.discoveryCacheTtlMs, models: mapped }
      }
      return mapped
    } catch (error: unknown) {
      this.ctx.logger.debug(`comagic model catalog: dynamic discovery failed, using fallback list: ${errorChain(error)}`)
      return this.staticEntries
    }
  }
}
/* jscpd:ignore-end */

/**
 * Register the virtual provider route for the plugin's lifetime.
 * @param ctx - context providing the LLM registry.
 * @param config - validated catalog settings.
 */
export function apply(ctx: Context, config: ModelCatalogSettings): void {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const discover = ctx.get(COMAGIC_MODEL_DISCOVERY_KEY) ?? {
    listModels: () => listComagicModels(ctx, config.command, process.cwd(), 3_000),
  }
  const adapter = new ComagicModelCatalogAdapter(ctx, config, discover)
  ctx.effect(
    () => ctx.llm.registerAdapter([config.provider], adapter),
    'llmComagicCatalog.register()',
  )
  ctx.effect(
    () => ctx.llm.registerConfigurableProviders([{
      provider: config.provider,
      displayName: config.displayName,
      settingsNs,
      settingsPath: [],
    }]),
    'llmComagicCatalog.directory()',
  )
  adapter.prefetch()
}
