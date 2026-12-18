/**
 * Resolved configuration for the Cursor agent loop and its virtual model catalog.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/config
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Virtual provider route the Cursor adapter and the loop share. */
export const CURSOR_PROVIDER_ID = 'cursor-sdk'

/** One selectable reasoning effort level advertised for a Cursor model. */
export interface CursorReasoningEffortConfig {
  /** Effort value sent to Cursor (e.g. `low`, `medium`, `high`). */
  id: string
  /** Human-readable label shown in the DSH model selector. */
  name: string
  /** Optional short description for the selector row. */
  description?: string
}

/** One model entry advertised by the `cursor-sdk` catalog. */
export interface CursorModelCatalogEntry {
  /** Model id passed to `@cursor/sdk`'s `AgentOptions.model.id`. */
  id: string
  /** Selector label. */
  name: string
  /** Optional selector description. */
  description?: string
  /** Advertised context capacity; Cursor owns the real window. */
  contextWindow?: number
  /** Cursor model parameter id carrying reasoning effort (default `effort`). */
  reasoningParamId?: string
  /** Selectable reasoning efforts for this model; omitted hides the effort picker. */
  reasoningEfforts?: CursorReasoningEffortConfig[]
  /** Default reasoning effort id shown when the Session has not chosen one. */
  defaultReasoningEffort?: string
  /** Whether this model supports Cursor's `fast` (`"true"` / `"false"`) parameter. */
  supportsFast?: boolean
}

/** One cloud-runtime repository selection. */
export interface CursorCloudRepoConfig {
  /** Git repository URL. */
  url: string
  /** Branch, tag, or commit the cloud agent starts from. */
  startingRef?: string
}

/** Loop configuration; every deployment-varying choice is a Config field. */
export interface Config {
  /** Provider route the virtual catalog and this loop share. */
  provider: string
  /** Credential reference name holding the Cursor API key. */
  apiKeyEnv: string
  /** Model id used when no Session selection exists. */
  defaultModel: string
  /** `local` runs on this machine; `cloud` uses Cursor's hosted VM. */
  runtime: 'local' | 'cloud'
  /** Working directory override for local runs; otherwise the Session header `cwd`. */
  defaultCwd?: string
  /** Whether Cursor's Auto-review classifier gates local tool calls. */
  autoReview: boolean
  /** Ambient Cursor settings layers inherited by local runs. */
  settingSources: ('project' | 'user')[]
  /** Cloud repositories; empty starts a no-repo cloud agent when enabled on the account. */
  cloudRepos: CursorCloudRepoConfig[]
  /** Whether a cloud run opens a pull request. */
  cloudAutoCreatePR: boolean
  /** Inline MCP servers for local runs; they do not survive `Agent.resume()`. */
  mcpServers?: Record<string, unknown>
  /** Atomic JSON fallback for the session binding when no storage domain is mounted. */
  bindingFallbackPath?: string
  /** No-event watchdog for one run; `0` disables the extra client-side bound. */
  stallTimeoutMs: number
  /** Recreate the Cursor agent on a model switch, or pass the model per send. */
  modelSwitchPolicy: 'recreate' | 'pass-through'
  /** Bound on the history prefix replayed into a recreated Cursor agent. */
  bootstrapHistoryMaxChars: number
}

/** Config after defaults are materialized and load-time checks passed. */
export interface ResolvedCursorConfig extends Omit<Config, 'defaultCwd' | 'mcpServers' | 'bindingFallbackPath'> {
  /** Explicit working directory, or undefined when the Session header owns it. */
  defaultCwd: string | undefined
  /** Explicit inline MCP servers, or undefined when none were supplied. */
  mcpServers: Record<string, unknown> | undefined
  /** Explicit fallback path, or undefined when the store stays in memory. */
  bindingFallbackPath: string | undefined
}

/** Schemastery schema for {@link Config}. */
export const cursorLoopConfigSchema: z<Config> = z.object({
  provider: z.string().min(1).default(CURSOR_PROVIDER_ID)
    .description('Provider route shared with the cursor-sdk model catalog.'),
  apiKeyEnv: z.string().min(1).default('CURSOR_API_KEY')
    .description('Credential reference resolved through $DSH_HOME, the environment, and .env files.'),
  defaultModel: z.string().min(1).default('composer-2.5')
    .description('Model used when the Session has recorded no selection.'),
  runtime: z.union(['local', 'cloud']).default('local')
    .description('Where the Cursor agent runs.'),
  defaultCwd: z.string().min(1).description('Working directory override for local runs.'),
  autoReview: z.boolean().default(false)
    .description("Whether Cursor's Auto-review classifier gates local tool calls."),
  settingSources: z.array(z.union(['project', 'user'])).default(['project', 'user'])
    .description('Ambient Cursor settings layers inherited by local runs.'),
  cloudRepos: z.array(z.object({
    url: z.string().min(1),
    startingRef: z.string().min(1),
  })).default([])
    .description('Cloud repositories; leave empty for a no-repo cloud agent.'),
  cloudAutoCreatePR: z.boolean().default(false)
    .description('Whether a cloud run opens a pull request.'),
  mcpServers: z.dict(z.any<unknown>()).description('Inline MCP servers for local runs.'),
  bindingFallbackPath: z.string().min(1)
    .description('Atomic JSON file used when no storage domain is mounted.'),
  stallTimeoutMs: z.number().min(0).default(120_000)
    .description('No-event watchdog for one run; 0 disables it.'),
  modelSwitchPolicy: z.union(['recreate', 'pass-through']).default('recreate')
    .description('How a model switch reaches an already bound Cursor agent.'),
  bootstrapHistoryMaxChars: z.number().min(0).default(8_000)
    .description('Bound on the history prefix replayed into a recreated Cursor agent.'),
})

const DEFAULT_REASONING_EFFORTS: CursorReasoningEffortConfig[] = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
]

/** Plain catalog options accepted before Cordis wraps volatile fields. */
export interface ModelCatalogOptions {
  /** Provider route this catalog registers. */
  provider: string
  /** Provider label shown by model selectors. */
  displayName: string
  /** Credential reference used when dynamic discovery is enabled. */
  apiKeyEnv: string
  /** Whether to query `Cursor.models.list()` when a key is available. */
  dynamicDiscovery: boolean
  /** Cache TTL in milliseconds for discovered models; `0` disables caching. */
  discoveryCacheTtlMs: number
  /** Static fallback models in selector order. */
  models: CursorModelCatalogEntry[]
}

/** Schemastery schema for the virtual model catalog plugin. */
export const modelCatalogConfigSchema = z.object({
  provider: z.string().min(1).default(CURSOR_PROVIDER_ID)
    .description('Provider route this catalog registers.'),
  displayName: z.string().min(1).default('Cursor SDK')
    .description('Provider label shown by model selectors.'),
  apiKeyEnv: z.string().role('credential-ref').min(1).default('CURSOR_API_KEY').volatile()
    .description('Credential reference used for optional dynamic model discovery.'),
  dynamicDiscovery: z.boolean().default(true)
    .description('Query Cursor.models.list() when a Cursor API key is available, falling back to static models.'),
  discoveryCacheTtlMs: z.number().min(0).default(300_000)
    .description('Cache duration in milliseconds for dynamically discovered models; 0 disables caching.'),
  models: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    contextWindow: z.number().min(1),
    reasoningParamId: z.string().min(1),
    reasoningEfforts: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      description: z.string().min(1),
    })),
    defaultReasoningEffort: z.string().min(1),
    supportsFast: z.boolean(),
  })).default([
    {
      id: 'composer-2.5',
      name: 'Composer 2.5',
      description: 'Cursor first-party coding model',
      contextWindow: 200_000,
      supportsFast: true,
    },
    {
      id: 'claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5 (Cursor)',
      description: 'Routed through the Cursor SDK',
      contextWindow: 200_000,
      reasoningParamId: 'effort',
      reasoningEfforts: DEFAULT_REASONING_EFFORTS,
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol (Cursor)',
      description: 'Routed through the Cursor SDK',
      contextWindow: 200_000,
      reasoningParamId: 'effort',
      reasoningEfforts: DEFAULT_REASONING_EFFORTS,
      defaultReasoningEffort: 'medium',
      supportsFast: true,
    },
  ]).description('Fallback models offered by the selector; unknown ids still resolve.'),
})

/** Settings of the virtual model catalog plugin. */
export interface ModelCatalogSettings {
  /** Provider route this catalog registers. */
  provider: string
  /** Provider label shown by model selectors. */
  displayName: string
  /** Credential reference used when dynamic discovery is enabled. */
  apiKeyEnv: Volatile<string>
  /** Whether to query `Cursor.models.list()` when a key is available. */
  dynamicDiscovery: boolean
  /** Cache TTL in milliseconds for discovered models; `0` disables caching. */
  discoveryCacheTtlMs: number
  /** Static fallback models in selector order. */
  models: CursorModelCatalogEntry[]
}

/**
 * Materialize defaults and reject unusable configurations at load time.
 * @param config - validated plugin configuration.
 * @returns the resolved configuration.
 * @throws HarnessError when the credential reference name is invalid.
 */
export function resolveCursorConfig(config: Config): ResolvedCursorConfig {
  if (!isCredentialRefName(config.apiKeyEnv)) {
    throw new HarnessError(
      `cursor agent loop: apiKeyEnv ${JSON.stringify(config.apiKeyEnv)} is not a valid credential reference name`,
      'INVALID_CONFIG',
    )
  }
  return {
    ...config,
    defaultCwd: config.defaultCwd,
    mcpServers: config.mcpServers,
    bindingFallbackPath: config.bindingFallbackPath,
  }
}
