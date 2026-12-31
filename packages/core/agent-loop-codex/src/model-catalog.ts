/**
 * Virtual `codex-app-server` model catalog: registers a provider route so
 * selectors list Codex models, reasoning effort levels, and image input
 * support without any local LLM adapter. Queries `model/list` dynamically when
 * enabled and falls back to the configured static model list otherwise.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/model-catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  LlmError,
  errorChain,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmReasoningEffortInfo,
  type LlmResolvedModelInfo,
  type ModelModality,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  modelCatalogConfigSchema,
  type CodexModelCatalogEntry,
  type CodexReasoningEffortConfig,
  type ModelCatalogSettings,
} from './config.ts'
import {
  CODEX_MODEL_DISCOVERY_KEY,
  listCodexModels,
  type CodexDiscoveredModel,
  type CodexModelDiscovery,
} from './codex-client.ts'

/** Schemastery schema for this plugin's configuration. */
export const Config: typeof modelCatalogConfigSchema = modelCatalogConfigSchema
export type { CodexModelCatalogEntry, CodexReasoningEffortConfig, ModelCatalogSettings }
export { CODEX_MODEL_DISCOVERY_KEY }

/** Cordis plugin name. */
export const name = 'llm-codex-catalog'
/** The LLM registry must exist before this catalog can register a route. */
export const inject = ['llm']

/** Fallback context capacity for a model id outside the configured catalog. */
const UNLISTED_CONTEXT_WINDOW = 200_000
/** Default input modalities for Codex app-server models. */
const DEFAULT_CODEX_MODALITIES: readonly ModelModality[] = ['text', 'image']

/** Human-readable fallback labels for Codex reasoning effort levels. */
const KNOWN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  ultra: 'Ultra',
  max: 'Max',
}

/** Resolved internal catalog entry carrying display, modality, and reasoning metadata. */
interface ResolvedCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow: number
  readonly inputModalities: readonly ModelModality[]
  readonly reasoning?: LlmModelReasoningInfo
}

/** Cached dynamic catalog result. */
interface DiscoveryCache {
  readonly expiresAt: number
  readonly models: readonly ResolvedCatalogModel[]
}

function effortLabel(id: string): string {
  const known = KNOWN_EFFORT_LABELS[id.toLowerCase()]
  if (known !== undefined) return known
  const first = id.charAt(0)
  return first === '' ? id : `${first.toUpperCase()}${id.slice(1)}`
}

function toReasoningInfo(
  efforts: readonly { readonly id: string; readonly name?: string; readonly description?: string }[] | undefined,
  defaultEffortId: string | undefined,
): LlmModelReasoningInfo | undefined {
  if (efforts === undefined || efforts.length === 0) return undefined
  const mapped: LlmReasoningEffortInfo[] = efforts.map(effort => ({
    id: brandString<ReasoningEffortId>(effort.id),
    name: effort.name ?? effortLabel(effort.id),
    ...effort.description === undefined ? {} : { description: effort.description },
  }))
  const firstEffort = efforts[0]
  if (firstEffort === undefined) return undefined
  const defaultId = defaultEffortId !== undefined && efforts.some(item => item.id === defaultEffortId)
    ? defaultEffortId
    : firstEffort.id
  return {
    efforts: mapped,
    defaultEffort: brandString<ReasoningEffortId>(defaultId),
  }
}

function toModalities(raw: readonly string[] | undefined): readonly ModelModality[] {
  if (raw === undefined || raw.length === 0) return DEFAULT_CODEX_MODALITIES
  const modalities: ModelModality[] = []
  for (const item of raw) {
    if (item === 'text' || item === 'image') {
      if (!modalities.includes(item)) modalities.push(item)
    }
  }
  return modalities.length > 0 ? modalities : DEFAULT_CODEX_MODALITIES
}

function fromStaticEntry(entry: CodexModelCatalogEntry): ResolvedCatalogModel {
  const reasoning = toReasoningInfo(entry.reasoningEfforts, entry.defaultReasoningEffort)
  return {
    id: entry.id,
    name: entry.name,
    ...entry.description === undefined ? {} : { description: entry.description },
    contextWindow: entry.contextWindow ?? UNLISTED_CONTEXT_WINDOW,
    inputModalities: DEFAULT_CODEX_MODALITIES,
    ...reasoning === undefined ? {} : { reasoning },
  }
}

function fromDiscoveredModel(
  model: CodexDiscoveredModel,
  staticEntry: ResolvedCatalogModel | undefined,
): ResolvedCatalogModel {
  const reasoning = toReasoningInfo(
    model.supportedReasoningEfforts.length > 0 ? model.supportedReasoningEfforts : undefined,
    model.defaultReasoningEffort,
  ) ?? staticEntry?.reasoning
  const description = model.description ?? staticEntry?.description
  return {
    id: model.id,
    name: model.displayName || staticEntry?.name || model.id,
    ...description === undefined ? {} : { description },
    contextWindow: staticEntry?.contextWindow ?? UNLISTED_CONTEXT_WINDOW,
    inputModalities: toModalities(model.inputModalities),
    ...reasoning === undefined ? {} : { reasoning },
  }
}

/* jscpd:ignore-start -- virtual catalog discovery mirrors the Cursor and Comagic model catalogs. */
/** Adapter that owns the virtual `codex-app-server` provider catalog. */
class CodexModelCatalogAdapter extends LlmAdapter {
  private readonly staticEntries: readonly ResolvedCatalogModel[]
  private readonly staticById: ReadonlyMap<string, ResolvedCatalogModel>
  private dynamicById = new Map<string, ResolvedCatalogModel>()
  private cache: DiscoveryCache | undefined
  private inFlightDiscovery: Promise<readonly ResolvedCatalogModel[]> | undefined

  /**
   * @param ctx - plugin context for logging and discovery.
   * @param settings - resolved catalog settings.
   * @param discover - model discovery implementation.
   */
  constructor(
    private readonly ctx: Context,
    private readonly settings: ModelCatalogSettings,
    private readonly discover: CodexModelDiscovery,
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
      inputModalities: model.inputModalities,
      ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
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
      inputModalities: entry?.inputModalities ?? DEFAULT_CODEX_MODALITIES,
      ...entry?.reasoning === undefined ? {} : { reasoning: entry.reasoning },
      context: { contextWindow },
    }
  }

  /** Kick off background discovery so the selector is warm early. */
  prefetch(): void {
    if (!this.settings.dynamicDiscovery) return
    void this.resolveCatalogEntries().catch((error: unknown) => {
      this.ctx.logger.debug(`codex model catalog: prefetch failed: ${errorChain(error)}`)
    })
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new LlmError(
      'codex-app-server is driven by dsh-agent-loop-codex and does not serve raw ctx.llm.stream() calls.',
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
      const visible = remote.filter(model => !model.hidden)
      if (visible.length === 0) return this.staticEntries
      const mapped = visible.map(model => fromDiscoveredModel(model, this.staticById.get(model.id)))
      this.dynamicById = new Map(mapped.map(entry => [entry.id, entry]))
      if (this.settings.discoveryCacheTtlMs > 0) {
        this.cache = { expiresAt: now + this.settings.discoveryCacheTtlMs, models: mapped }
      }
      return mapped
    } catch (error: unknown) {
      this.ctx.logger.debug(`codex model catalog: dynamic discovery failed, using fallback list: ${errorChain(error)}`)
      return this.staticEntries
    }
  }
}
/**
 * Register the virtual `codex-app-server` provider route for the plugin's lifetime.
 * @param ctx - context providing the LLM registry.
 * @param config - validated catalog settings.
 */
export function apply(ctx: Context, config: ModelCatalogSettings): void {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const discover = ctx.get(CODEX_MODEL_DISCOVERY_KEY) ?? {
    listModels: () => listCodexModels(ctx, config.command, config.extraArgs, 8_000),
  }
  const adapter = new CodexModelCatalogAdapter(ctx, config, discover)
  ctx.effect(
    () => ctx.llm.registerAdapter([config.provider], adapter),
    'llmCodexCatalog.register()',
  )
  ctx.effect(
    () => ctx.llm.registerConfigurableProviders([{
      provider: config.provider,
      displayName: config.displayName,
      settingsNs,
      settingsPath: [],
    }]),
    'llmCodexCatalog.directory()',
  )
  adapter.prefetch()
}
/* jscpd:ignore-end */
