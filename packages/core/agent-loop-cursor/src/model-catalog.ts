/**
 * Virtual `cursor-sdk` model catalog: registers a provider route so selectors
 * and settings surfaces can list Cursor models without any local model adapter.
 * When a Cursor API key is available and `dynamicDiscovery` is enabled, live
 * models from `Cursor.models.list()` supersede the static fallback list and
 * expose each model's selectable reasoning effort parameter to DSH.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/model-catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import type { SDKModel } from '@cursor/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import { onProxyPolicyChange } from '@deepseek-ai/dsh-http-proxy'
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
  type CursorModelCatalogEntry,
  type CursorReasoningEffortConfig,
  type ModelCatalogSettings,
} from './config.ts'
import {
  CURSOR_MODEL_PARAM_RESOLVER_KEY,
  listCursorModels,
  resolveCursorApiKey,
  type CursorModelParam,
  type CursorModelParameterResolver,
  type CursorModelSelectionSpec,
} from './cursor-client.ts'
import { CURSOR_LOGIN_KEY } from './login-record.ts'

/** Schemastery schema for this plugin's configuration. */
export const Config: typeof modelCatalogConfigSchema = modelCatalogConfigSchema
export type { CursorModelCatalogEntry, CursorReasoningEffortConfig, ModelCatalogSettings }

/** Optional Context service key holding a replaceable model-discovery function (for tests). */
export const CURSOR_MODEL_DISCOVERY_KEY = 'cursorModelDiscovery'

/** Replaceable service returning models available to one Cursor API key. */
export interface CursorModelDiscovery {
  /**
   * Fetch available Cursor models for one API key.
   * @param apiKey - normalized Cursor API key.
   * @returns models returned by Cursor.
   */
  listModels(apiKey: string): Promise<readonly SDKModel[]>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Replaceable `Cursor.models.list()` implementation; absent in the default composition. */
    cursorModelDiscovery: CursorModelDiscovery
  }
}

/** Cordis plugin name. */
export const name = 'llm-cursor-catalog'
/** The LLM registry must exist before this catalog can register a route. */
export const inject = ['llm']

/** Fallback context capacity for a model id outside the configured catalog. */
const UNLISTED_CONTEXT_WINDOW = 200_000
/** Cursor SDK natively accepts text and inline image inputs via `SDKUserMessage`. */
const CURSOR_INPUT_MODALITIES: readonly ModelModality[] = ['text', 'image']
/** Matches Cursor parameter ids or display names representing thinking/reasoning effort. */
const REASONING_PARAM_PATTERN = /effort|reason|think/i

/** Human-readable fallback labels for common Cursor effort parameter values. */
const KNOWN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: 'None',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

type SdkModelVariant = NonNullable<SDKModel['variants']>[number]
type SdkModelParameter = NonNullable<SDKModel['parameters']>[number]

/** Resolved internal catalog entry carrying display, reasoning, fast, and variant metadata. */
interface ResolvedCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow: number
  readonly reasoningParamId?: string
  readonly reasoning?: LlmModelReasoningInfo
  readonly supportsFast: boolean
  readonly variants?: readonly SdkModelVariant[]
}

/** Cached dynamic catalog result. */
interface DiscoveryCache {
  readonly expiresAt: number
  readonly models: readonly ResolvedCatalogModel[]
}

/** Format an opaque Cursor effort parameter value as a selector label. */
function formatEffortLabel(value: string): string {
  const known = KNOWN_EFFORT_LABELS[value.toLowerCase()]
  if (known !== undefined) return known
  const formatted = value
    .split(/[-_\s]+/)
    .filter(part => part.length > 0)
    .map(part => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ')
  return formatted.length > 0 ? formatted : value
}

/** Convert static catalog reasoning settings into DSH's reasoning metadata. */
function toStaticReasoning(entry: CursorModelCatalogEntry): LlmModelReasoningInfo | undefined {
  const configured = entry.reasoningEfforts
  if (configured === undefined || configured.length === 0) return undefined
  const efforts: LlmReasoningEffortInfo[] = configured.map(item => ({
    id: brandString<ReasoningEffortId>(item.id),
    name: item.name,
    ...item.description === undefined ? {} : { description: item.description },
  }))
  const defaultId = entry.defaultReasoningEffort
  const hasDefault = defaultId !== undefined && configured.some(item => item.id === defaultId)
  return {
    efforts,
    ...hasDefault ? { defaultEffort: brandString<ReasoningEffortId>(defaultId) } : {},
  }
}

/** Convert one static catalog entry into the internal resolved representation. */
function fromStaticEntry(entry: CursorModelCatalogEntry): ResolvedCatalogModel {
  const reasoning = toStaticReasoning(entry)
  const reasoningParamId = reasoning === undefined ? undefined : (entry.reasoningParamId ?? 'effort')
  return {
    id: entry.id,
    name: entry.name,
    ...entry.description === undefined ? {} : { description: entry.description },
    contextWindow: entry.contextWindow ?? UNLISTED_CONTEXT_WINDOW,
    ...reasoningParamId === undefined ? {} : { reasoningParamId },
    ...reasoning === undefined ? {} : { reasoning },
    supportsFast: entry.supportsFast === true,
  }
}

/** Detect whether an SDK model advertises Cursor's boolean `fast` parameter (`"true"` and `"false"`). */
function detectSupportsFast(
  item: SDKModel,
  staticEntry: ResolvedCatalogModel | undefined,
): boolean {
  const fastParam = item.parameters?.find(param => param.id === 'fast')
  if (fastParam !== undefined) {
    const values = new Set(fastParam.values.map(choice => choice.value))
    return values.has('true') && values.has('false')
  }
  if (item.variants !== undefined && item.variants.length > 0) {
    let sawTrue = false
    let sawFalse = false
    for (const variant of item.variants) {
      for (const param of variant.params) {
        if (param.id !== 'fast') continue
        if (param.value === 'true') sawTrue = true
        else if (param.value === 'false') sawFalse = true
      }
    }
    if (sawTrue && sawFalse) return true
    if (sawTrue || sawFalse) return false
  }
  return item.parameters === undefined && item.variants === undefined
    ? staticEntry?.supportsFast === true
    : false
}

/** Pick the preferred variant matching one `(paramId, value)` pair, favoring non-max mode. */
function findVariantForParam(
  variants: readonly SdkModelVariant[] | undefined,
  paramId: string,
  value: string,
): SdkModelVariant | undefined {
  if (variants === undefined) return undefined
  const matching = variants.filter(variant =>
    variant.params.some(param => param.id === paramId && param.value === value),
  )
  if (matching.length === 0) return undefined
  return matching.find(variant => variant.isMaxMode !== true) ?? matching[0]
}

/** Find the SDK parameter definition that represents thinking/reasoning effort, if any. */
function findReasoningParameter(parameters: readonly SdkModelParameter[] | undefined): SdkModelParameter | undefined {
  if (parameters === undefined) return undefined
  return parameters.find((param) => {
    if (param.values.length === 0) return false
    if (REASONING_PARAM_PATTERN.test(param.id)) return true
    return param.displayName !== undefined && REASONING_PARAM_PATTERN.test(param.displayName)
  })
}

/** Extract DSH reasoning metadata and Cursor parameter id from one discovered SDK model. */
function extractReasoningFromSdkModel(
  item: SDKModel,
  staticEntry: ResolvedCatalogModel | undefined,
): { readonly reasoningParamId?: string; readonly reasoning?: LlmModelReasoningInfo } {
  const parameter = findReasoningParameter(item.parameters)
  if (parameter !== undefined) {
    const efforts: LlmReasoningEffortInfo[] = parameter.values.map((choice) => {
      const variant = findVariantForParam(item.variants, parameter.id, choice.value)
      const name = choice.displayName ?? formatEffortLabel(choice.value)
      const description = variant?.description
      return {
        id: brandString<ReasoningEffortId>(choice.value),
        name,
        ...description === undefined ? {} : { description },
      }
    })
    const defaultValue = item.variants
      ?.find(variant => variant.isDefault === true)
      ?.params.find(param => param.id === parameter.id)
      ?.value
    const hasDefault = defaultValue !== undefined && parameter.values.some(choice => choice.value === defaultValue)
    return {
      reasoningParamId: parameter.id,
      reasoning: {
        efforts,
        ...hasDefault ? { defaultEffort: brandString<ReasoningEffortId>(defaultValue) } : {},
      },
    }
  }

  if (item.variants !== undefined && item.variants.length > 0) {
    let variantParamId: string | undefined
    for (const variant of item.variants) {
      const match = variant.params.find(param => REASONING_PARAM_PATTERN.test(param.id))
      if (match !== undefined) {
        variantParamId = match.id
        break
      }
    }
    if (variantParamId !== undefined) {
      const seen = new Set<string>()
      const orderedValues: string[] = []
      for (const variant of item.variants) {
        const match = variant.params.find(param => param.id === variantParamId)
        if (match !== undefined && !seen.has(match.value)) {
          seen.add(match.value)
          orderedValues.push(match.value)
        }
      }
      if (orderedValues.length > 0) {
        const resolvedParamId = variantParamId
        const efforts: LlmReasoningEffortInfo[] = orderedValues.map((value) => {
          const variant = findVariantForParam(item.variants, resolvedParamId, value)
          const description = variant?.description
          return {
            id: brandString<ReasoningEffortId>(value),
            name: formatEffortLabel(value),
            ...description === undefined ? {} : { description },
          }
        })
        const defaultValue = item.variants
          .find(variant => variant.isDefault === true)
          ?.params.find(param => param.id === resolvedParamId)
          ?.value
        const hasDefault = defaultValue !== undefined && seen.has(defaultValue)
        return {
          reasoningParamId: resolvedParamId,
          reasoning: {
            efforts,
            ...hasDefault ? { defaultEffort: brandString<ReasoningEffortId>(defaultValue) } : {},
          },
        }
      }
    }
  }

  if (item.parameters === undefined && item.variants === undefined && staticEntry?.reasoning !== undefined) {
    return {
      reasoningParamId: staticEntry.reasoningParamId ?? 'effort',
      reasoning: staticEntry.reasoning,
    }
  }

  return {}
}

/** Adapter that owns the virtual route's catalog, reasoning metadata, and parameter resolution. */
class CursorModelCatalogAdapter extends LlmAdapter implements CursorModelParameterResolver {
  private readonly staticEntries: readonly ResolvedCatalogModel[]
  private readonly staticById: ReadonlyMap<string, ResolvedCatalogModel>
  private dynamicById = new Map<string, ResolvedCatalogModel>()
  private cache: DiscoveryCache | undefined
  private inFlightDiscovery: Promise<readonly ResolvedCatalogModel[]> | undefined

  /**
   * @param ctx - plugin context for optional credential lookup and logging.
   * @param settings - resolved catalog settings.
   * @param discover - model discovery function (default: `Cursor.models.list`).
   */
  constructor(
    private readonly ctx: Context,
    private readonly settings: ModelCatalogSettings,
    private readonly discover: CursorModelDiscovery,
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
      inputModalities: CURSOR_INPUT_MODALITIES,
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
      inputModalities: CURSOR_INPUT_MODALITIES,
      context: { contextWindow },
      ...entry?.reasoning === undefined ? {} : { reasoning: entry.reasoning },
    }
  }

  /** Kick off background discovery so `supportsFast` and model variants are warm early. */
  prefetch(): void {
    if (!this.settings.dynamicDiscovery) return
    void this.resolveCatalogEntries().catch(() => undefined)
  }

  /** Clear cached model discovery results and re-prefetch after outbound proxy changes. */
  invalidateDiscoveryCache(): void {
    this.cache = undefined
    this.prefetch()
  }

  supportsFast(modelId: string): boolean {
    const entry = this.dynamicById.get(modelId) ?? this.staticById.get(modelId)
    return entry?.supportsFast === true
  }

  resolveModelSelection(
    modelId: string,
    reasoningEffort: string | undefined,
    options?: { readonly fastMode?: boolean },
  ): CursorModelSelectionSpec {
    const entry = this.dynamicById.get(modelId) ?? this.staticById.get(modelId)
    const supportsFast = entry?.supportsFast === true
    const desiredFast = supportsFast ? (options?.fastMode === true ? 'true' : 'false') : undefined
    if (reasoningEffort === undefined && desiredFast === undefined) return { id: modelId }
    const paramId = entry?.reasoningParamId ?? 'effort'
    const variants = entry?.variants
    if (variants !== undefined && variants.length > 0) {
      const defaultVariant = variants.find(variant => variant.isDefault === true)
      const targetReasoning = reasoningEffort
        ?? defaultVariant?.params.find(param => param.id === paramId)?.value
      const matching = variants.filter((variant) => {
        if (desiredFast !== undefined
          && !variant.params.some(param => param.id === 'fast' && param.value === desiredFast)) {
          return false
        }
        if (targetReasoning !== undefined
          && !variant.params.some(param => param.id === paramId && param.value === targetReasoning)) {
          return false
        }
        return true
      })
      if (matching.length > 0) {
        const chosen = matching.find(variant => variant.isMaxMode !== true) ?? matching[0]
        const allRequireMax = matching.every(variant => variant.isMaxMode === true)
        if (chosen !== undefined) {
          const params: CursorModelParam[] = chosen.params.map(param => ({ id: param.id, value: param.value }))
          return {
            id: modelId,
            params,
            ...allRequireMax ? { maxMode: true } : {},
          }
        }
      }
      if (defaultVariant !== undefined) {
        const params: CursorModelParam[] = defaultVariant.params
          .filter(param =>
            (reasoningEffort === undefined || param.id !== paramId)
            && (desiredFast === undefined || param.id !== 'fast'))
          .map(param => ({ id: param.id, value: param.value }))
        if (reasoningEffort !== undefined) params.push({ id: paramId, value: reasoningEffort })
        if (desiredFast !== undefined) params.push({ id: 'fast', value: desiredFast })
        return { id: modelId, params }
      }
    }
    const params: CursorModelParam[] = []
    if (reasoningEffort !== undefined) params.push({ id: paramId, value: reasoningEffort })
    if (desiredFast !== undefined) params.push({ id: 'fast', value: desiredFast })
    return { id: modelId, params }
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new LlmError(
      'cursor-sdk is driven by dsh-agent-loop-cursor and does not serve raw ctx.llm.stream() calls.',
      'UNSUPPORTED_OPTION',
    )
  }

  /** Return live models when discovery succeeds, otherwise fall back to the static catalog. */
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

  /** Perform one remote discovery attempt with graceful static fallback. */
  private async fetchCatalogEntries(now: number): Promise<readonly ResolvedCatalogModel[]> {
    let apiKey: string
    try {
      apiKey = await resolveCursorApiKey(this.ctx, this.settings.apiKeyEnv.get())
    } catch (_missingKey: unknown) {
      // Unauthenticated browsing falls back to static models until a key or login is available.
      return this.staticEntries
    }
    try {
      const remote = await this.discover.listModels(apiKey)
      if (remote.length === 0) return this.staticEntries
      const mapped = remote.map(item => this.toCatalogEntry(item))
      this.dynamicById = new Map(mapped.map(entry => [entry.id, entry]))
      if (this.settings.discoveryCacheTtlMs > 0) {
        this.cache = { expiresAt: now + this.settings.discoveryCacheTtlMs, models: mapped }
      }
      return mapped
    } catch (error: unknown) {
      this.ctx.logger.debug(`cursor model catalog: dynamic discovery failed, using fallback list: ${errorChain(error)}`)
      return this.staticEntries
    }
  }

  /** Convert one SDK model record while preserving any static context-window hint. */
  private toCatalogEntry(item: SDKModel): ResolvedCatalogModel {
    const staticEntry = this.staticById.get(item.id)
    const description = item.description ?? staticEntry?.description
    const contextWindow = staticEntry?.contextWindow ?? UNLISTED_CONTEXT_WINDOW
    const reasoningInfo = extractReasoningFromSdkModel(item, staticEntry)
    return {
      id: item.id,
      name: item.displayName || item.id,
      ...description === undefined ? {} : { description },
      contextWindow,
      ...reasoningInfo.reasoningParamId === undefined ? {} : { reasoningParamId: reasoningInfo.reasoningParamId },
      ...reasoningInfo.reasoning === undefined ? {} : { reasoning: reasoningInfo.reasoning },
      supportsFast: detectSupportsFast(item, staticEntry),
      ...item.variants === undefined ? {} : { variants: item.variants },
    }
  }
}

/** Default discovery implementation delegating to `@cursor/sdk`'s `Cursor.models.list`. */
const defaultModelDiscovery: CursorModelDiscovery = {
  listModels: listCursorModels,
}

/**
 * Register the virtual provider route and parameter resolver for the plugin's lifetime.
 * @param ctx - context providing the LLM registry.
 * @param config - validated catalog settings.
 */
export function apply(ctx: Context, config: ModelCatalogSettings): void {
  const apiKeyEnv = config.apiKeyEnv.get()
  if (!isCredentialRefName(apiKeyEnv)) {
    throw new LlmError(
      `cursor model catalog: apiKeyEnv ${JSON.stringify(apiKeyEnv)} is not a valid credential reference name`,
      'INVALID_CONFIG',
    )
  }
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const discover = ctx.get(CURSOR_MODEL_DISCOVERY_KEY) ?? defaultModelDiscovery
  const adapter = new CursorModelCatalogAdapter(ctx, config, discover)
  ctx.provide(CURSOR_MODEL_PARAM_RESOLVER_KEY, adapter)
  ctx.effect(
    () => ctx.llm.registerAdapter([config.provider], adapter),
    'llmCursorCatalog.register()',
  )
  ctx.effect(
    () => ctx.llm.registerConfigurableProviders([{
      provider: config.provider,
      displayName: config.displayName,
      settingsNs,
      settingsPath: [],
      nativeAuth: { env: [apiKeyEnv], oauth: true },
    }]),
    'llmCursorCatalog.directory()',
  )
  ctx.effect(
    () => onProxyPolicyChange(() => { adapter.invalidateDiscoveryCache() }),
    'llmCursorCatalog.proxyChange()',
  )
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === credentialRef(config.apiKeyEnv.get())) adapter.invalidateDiscoveryCache()
  })
  ctx.on('credentials/record-updated', (key) => {
    if (key === CURSOR_LOGIN_KEY) adapter.invalidateDiscoveryCache()
  })
  adapter.prefetch()
}
