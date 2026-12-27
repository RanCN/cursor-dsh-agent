/**
 * Resolved configuration for the Comagic agent loop and its virtual model catalog.
 *
 * @module @deepseek-ai/dsh-agent-loop-comagic/config
 */

import z from '@deepseek-ai/schemastery'

/** Virtual provider route the Comagic catalog and the loop share. */
export const COMAGIC_PROVIDER_ID = 'comagic-cli'

/** Default Comagic executable name resolved through `PATH`. */
export const DEFAULT_COMAGIC_COMMAND = 'comagic'

/** Default primary agent used for ordinary implementation turns. */
export const DEFAULT_COMAGIC_AGENT = 'build'

/** One model entry advertised by the `comagic-cli` catalog. */
export interface ComagicModelCatalogEntry {
  /** Model id passed to `comagic run --model`. */
  id: string
  /** Selector label. */
  name: string
  /** Optional selector description. */
  description?: string
  /** Advertised context capacity; Comagic owns the real window. */
  contextWindow?: number
}

/** Loop configuration; every deployment-varying choice is a Config field. */
export interface Config {
  /** Provider route the virtual catalog and this loop share. */
  provider: string
  /** Comagic executable name or absolute path. */
  command: string
  /** Model id used when no Session selection exists. */
  defaultModel: string
  /** Primary Comagic agent used for ordinary turns. */
  defaultAgent: string
  /** Working directory override; otherwise the Session header `cwd`. */
  defaultCwd?: string
  /** Whether `comagic run` receives `--auto`. */
  autoApprove: boolean
  /** Atomic JSON fallback for the session binding when no storage domain is mounted. */
  bindingFallbackPath?: string
  /** No-event watchdog for one run; `0` disables the extra client-side bound. */
  stallTimeoutMs: number
  /** POSIX grace after abort before the subprocess seam escalates termination. */
  disposeGraceMs: number
  /** Bound on the history prefix replayed into a recreated Comagic session. */
  bootstrapHistoryMaxChars: number
}

/** Config after defaults are materialized and load-time checks passed. */
export interface ResolvedComagicConfig extends Omit<Config, 'defaultCwd' | 'bindingFallbackPath'> {
  /** Explicit working directory, or undefined when the Session header owns it. */
  defaultCwd: string | undefined
  /** Explicit fallback path, or undefined when the store stays in memory. */
  bindingFallbackPath: string | undefined
}

/** Schemastery schema for {@link Config}. */
export const comagicLoopConfigSchema: z<Config> = z.object({
  provider: z.string().min(1).default(COMAGIC_PROVIDER_ID)
    .description('Provider route shared with the comagic-cli model catalog.'),
  command: z.string().min(1).default(DEFAULT_COMAGIC_COMMAND)
    .description('Comagic executable name or absolute path.'),
  defaultModel: z.string().min(1).default('comagic-gateway/deepseek-v4p1-flash')
    .description('Model used when the Session has recorded no selection.'),
  defaultAgent: z.string().min(1).default(DEFAULT_COMAGIC_AGENT)
    .description('Primary Comagic agent used for ordinary turns.'),
  defaultCwd: z.string().min(1).description('Working directory override for local runs.'),
  autoApprove: z.boolean().default(true)
    .description('Pass --auto so non-interactive runs do not wait for a TTY permission prompt.'),
  bindingFallbackPath: z.string().min(1)
    .description('Atomic JSON file used when no storage domain is mounted.'),
  stallTimeoutMs: z.number().min(0).default(600_000)
    .description('No-event watchdog for one run; 0 disables it.'),
  disposeGraceMs: z.number().min(1).default(3_000)
    .description('POSIX grace after abort before subprocess termination escalates.'),
  bootstrapHistoryMaxChars: z.number().min(0).default(8_000)
    .description('Bound on the history prefix replayed into a recreated Comagic session.'),
})

/** Plain catalog options accepted before Cordis wraps volatile fields. */
export interface ModelCatalogOptions {
  /** Provider route this catalog registers. */
  provider: string
  /** Provider label shown by model selectors. */
  displayName: string
  /** Comagic executable used for optional dynamic discovery. */
  command: string
  /** Whether to query `comagic models` and fall back to the static list. */
  dynamicDiscovery: boolean
  /** Cache TTL in milliseconds for discovered models; `0` disables caching. */
  discoveryCacheTtlMs: number
  /** Static fallback models in selector order. */
  models: ComagicModelCatalogEntry[]
}

/* jscpd:ignore-start -- catalog schema fields match the Cursor virtual catalog. */
/** Schemastery schema for the virtual model catalog plugin. */
export const modelCatalogConfigSchema = z.object({
  provider: z.string().min(1).default(COMAGIC_PROVIDER_ID)
    .description('Provider route this catalog registers.'),
  displayName: z.string().min(1).default('Comagic CLI')
    .description('Provider label shown by model selectors.'),
  command: z.string().min(1).default(DEFAULT_COMAGIC_COMMAND)
    .description('Comagic executable used for optional dynamic discovery.'),
  dynamicDiscovery: z.boolean().default(true)
    .description('Query comagic models when the CLI is available, falling back to static models.'),
  discoveryCacheTtlMs: z.number().min(0).default(300_000)
    .description('Cache duration in milliseconds for dynamically discovered models; 0 disables caching.'),
  models: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    contextWindow: z.number().min(1),
  })).default([
    {
      id: 'comagic-gateway/deepseek-v4p1-flash',
      name: 'DeepSeek V4.1 Flash',
      description: 'Routed through the local Comagic CLI',
      contextWindow: 700_000,
    },
    {
      id: 'comagic-gateway/glm-5p3-reasoner',
      name: 'GLM 5.3 Reasoner',
      description: 'Routed through the local Comagic CLI',
      contextWindow: 200_000,
    },
    {
      id: 'comagic-gateway/kimi-k3p1-pro',
      name: 'Kimi K3.1 Pro',
      description: 'Routed through the local Comagic CLI',
      contextWindow: 200_000,
    },
  ]).description('Fallback models offered by the selector; unknown ids still resolve.'),
})
/* jscpd:ignore-end */

/** Settings of the virtual model catalog plugin. */
export type ModelCatalogSettings = ModelCatalogOptions

/**
 * Materialize defaults and keep optional fields explicit.
 * @param config - validated plugin configuration.
 * @returns the resolved configuration.
 */
export function resolveComagicConfig(config: Config): ResolvedComagicConfig {
  return {
    ...config,
    defaultCwd: config.defaultCwd,
    bindingFallbackPath: config.bindingFallbackPath,
  }
}
