/**
 * Resolved configuration for the Codex app-server agent loop and its virtual
 * model catalog.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/config
 */

import z from '@deepseek-ai/schemastery'

/** Virtual provider route shared by the Codex model catalog and loop driver. */
export const CODEX_PROVIDER_ID = 'codex-app-server'

/** Default Codex CLI executable name resolved through `PATH`. */
export const DEFAULT_CODEX_COMMAND = 'codex'

/** Default Codex model when a Session has recorded no model selection. */
export const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra'

/** Selectable Codex transport execution modes. */
export type CodexTransportMode = 'app-server' | 'exec'

/** Selectable Codex permission and approval routing modes. */
export type CodexPermissionMode =
  | 'approve-for-me'
  | 'on-request'
  | 'never'
  | 'dangerously-bypass-approvals-and-sandbox'

/** Codex workspace sandbox policy modes. */
export type CodexSandboxMode =
  | 'read-only'
  | 'workspace-write'
  | 'danger-full-access'

/** Codex reasoning summary verbosity levels. */
export type CodexReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none'

/** Recovery policy for failed Codex turns inside one DSH step. */
export interface CodexRecoveryConfig {
  /** Maximum bounded retries for transient server or transport errors. */
  maxTransientRetries: number
  /** Maximum in-place `thread/compact/start` recoveries for `contextWindowExceeded`. */
  maxCompactRecoveries: number
  /** Maximum bounded in-turn continuations after `codex exec` exits with `SIGKILL` on a bound thread. */
  maxExecSigkillContinuations: number
  /** Base exponential backoff delay in milliseconds before retrying a transient failure. */
  retryBaseDelayMs: number
}

/** Target dimensions and byte budget when projecting user-attached images for `localImage`. */
export interface CodexPromptImageTargetConfig {
  /** Maximum long-edge dimension in pixels for prompt image attachments. */
  maxDimension: number
  /** Hard encoded byte limit per prompt image attachment. */
  maxBytes: number
  /** Preferred encoded byte target for the quality ladder. */
  targetBytes: number
}

/** One selectable reasoning effort level advertised for a Codex model. */
export interface CodexReasoningEffortConfig {
  /** Effort value sent to Codex (e.g. `low`, `medium`, `high`, `xhigh`, `ultra`). */
  id: string
  /** Human-readable label shown in the DSH model selector. */
  name: string
  /** Optional short description for the selector row. */
  description?: string
}

/** One static fallback model entry advertised by the `codex-app-server` catalog. */
export interface CodexModelCatalogEntry {
  /** Model id passed to Codex `thread/start` and `turn/start`. */
  id: string
  /** Selector label. */
  name: string
  /** Optional selector description. */
  description?: string
  /** Advertised context capacity when Codex has not yet reported `modelContextWindow`. */
  contextWindow?: number
  /** Selectable reasoning efforts for this model; omitted hides the effort picker. */
  reasoningEfforts?: CodexReasoningEffortConfig[]
  /** Default reasoning effort id shown when the Session has not chosen one. */
  defaultReasoningEffort?: string
}

const DEFAULT_RECOVERY_CONFIG: CodexRecoveryConfig = {
  maxTransientRetries: 1,
  maxCompactRecoveries: 1,
  maxExecSigkillContinuations: 0,
  retryBaseDelayMs: 1_500,
}

const DEFAULT_PROMPT_IMAGE_TARGET: CodexPromptImageTargetConfig = {
  maxDimension: 1024,
  maxBytes: 256_000,
  targetBytes: 150_000,
}

/** Loop configuration; every deployment-varying choice is a Config field. */
export interface Config {
  /** Provider route shared with the virtual Codex model catalog. */
  provider: string
  /** Subprocess transport: long-lived `app-server` or per-turn `exec --json`. */
  transport: CodexTransportMode
  /** Codex executable name or absolute path. */
  command: string
  /** Extra CLI flags placed before `app-server --stdio` (e.g. `-c key=value`). */
  extraArgs: string[]
  /** Model id used when no Session selection exists. */
  defaultModel: string
  /** Default reasoning effort passed when the Session has not chosen one. */
  defaultReasoningEffort?: string
  /** Reasoning summary mode passed to `turn/start.summary`. */
  reasoningSummary: CodexReasoningSummary
  /** Permission and approval routing policy for Codex threads and turns. */
  permissionMode: CodexPermissionMode
  /** Sandbox mode used when `permissionMode` is `on-request` or `never`. */
  sandbox: CodexSandboxMode
  /** Optional default service tier passed to Codex. */
  serviceTier?: string
  /** Working directory override; otherwise the Session header `cwd`. */
  defaultCwd?: string
  /** Whether queued input arriving mid-turn is injected through `turn/steer`. */
  enableTurnSteer: boolean
  /** Atomic JSON fallback for session bindings when no storage domain is mounted. */
  bindingFallbackPath?: string
  /** No-event watchdog for one turn; `0` disables the extra client-side bound. */
  stallTimeoutMs: number
  /** POSIX grace before subprocess termination escalates on dispose. */
  disposeGraceMs: number
  /** Bound on the history prefix replayed into a recreated Codex thread. */
  bootstrapHistoryMaxChars: number
  /** In-turn transient retry and automatic `thread/compact` recovery settings. */
  recovery?: CodexRecoveryConfig
  /** Compression budget when projecting user-attached images into `localImage` files. */
  promptImageTarget?: CodexPromptImageTargetConfig
}

/** Config after defaults are materialized and optional fields made explicit. */
export interface ResolvedCodexConfig extends Omit<
  Config,
  'defaultReasoningEffort' | 'serviceTier' | 'defaultCwd' | 'bindingFallbackPath' | 'recovery' | 'promptImageTarget'
> {
  /** Default reasoning effort, or undefined to let Codex decide. */
  defaultReasoningEffort: string | undefined
  /** Optional default service tier, or undefined to preserve account defaults. */
  serviceTier: string | undefined
  /** Explicit working directory, or undefined when the Session header owns it. */
  defaultCwd: string | undefined
  /** Explicit fallback path, or undefined when the store stays in memory. */
  bindingFallbackPath: string | undefined
  /** Resolved failure recovery policy. */
  recovery: CodexRecoveryConfig
  /** Resolved prompt image attachment projection target. */
  promptImageTarget: CodexPromptImageTargetConfig
}

/** Schemastery schema for {@link Config}. */
export const codexLoopConfigSchema: z<Config> = z.object({
  provider: z.string().min(1).default(CODEX_PROVIDER_ID)
    .description('Provider route shared with the codex-app-server model catalog.'),
  transport: z.union(['app-server', 'exec']).default('app-server')
    .description('Transport mode: long-lived codex app-server or per-turn codex exec --json.'),
  command: z.string().min(1).default(DEFAULT_CODEX_COMMAND)
    .description('Codex executable name or absolute path.'),
  extraArgs: z.array(z.string().min(1)).default([])
    .description('Additional CLI arguments inserted before app-server --stdio.'),
  defaultModel: z.string().min(1).default(DEFAULT_CODEX_MODEL)
    .description('Model used when the Session has recorded no selection.'),
  defaultReasoningEffort: z.string().min(1)
    .description('Default reasoning effort sent when no per-session effort is chosen.'),
  reasoningSummary: z.union(['auto', 'concise', 'detailed', 'none']).default('auto')
    .description('Reasoning summary mode passed to turn/start.'),
  permissionMode: z.union([
    'approve-for-me',
    'on-request',
    'never',
    'dangerously-bypass-approvals-and-sandbox',
  ]).default('approve-for-me')
    .description('Permission and approval routing policy for Codex runs.'),
  sandbox: z.union(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write')
    .description('Sandbox mode applied under on-request and never permission modes.'),
  serviceTier: z.string().min(1)
    .description('Optional service tier override passed to Codex.'),
  defaultCwd: z.string().min(1)
    .description('Working directory override for local runs.'),
  enableTurnSteer: z.boolean().default(true)
    .description('Inject mid-turn user input into the active turn via turn/steer when supported.'),
  bindingFallbackPath: z.string().min(1)
    .description('Atomic JSON file used when no storage domain is mounted.'),
  stallTimeoutMs: z.number().min(0).default(600_000)
    .description('No-event watchdog for one turn; 0 disables it.'),
  disposeGraceMs: z.number().min(1).default(3_000)
    .description('POSIX grace before subprocess termination escalates on teardown.'),
  bootstrapHistoryMaxChars: z.number().min(0).default(8_000)
    .description('Bound on the history prefix replayed into a recreated Codex thread.'),
  recovery: z.object({
    maxTransientRetries: z.number().min(0).default(DEFAULT_RECOVERY_CONFIG.maxTransientRetries),
    maxCompactRecoveries: z.number().min(0).default(DEFAULT_RECOVERY_CONFIG.maxCompactRecoveries),
    maxExecSigkillContinuations: z.number().min(0).default(DEFAULT_RECOVERY_CONFIG.maxExecSigkillContinuations),
    retryBaseDelayMs: z.number().min(0).default(DEFAULT_RECOVERY_CONFIG.retryBaseDelayMs),
  }).description('In-turn transient retry, SIGKILL continuation, and automatic context compaction settings.'),
  promptImageTarget: z.object({
    maxDimension: z.number().min(64).default(DEFAULT_PROMPT_IMAGE_TARGET.maxDimension),
    maxBytes: z.number().min(1024).default(DEFAULT_PROMPT_IMAGE_TARGET.maxBytes),
    targetBytes: z.number().min(1024).default(DEFAULT_PROMPT_IMAGE_TARGET.targetBytes),
  }).description('Image compression budget when projecting user images for Codex localImage.'),
})

/** Plain catalog options accepted before Cordis wraps volatile fields. */
export interface ModelCatalogOptions {
  /** Provider route this catalog registers. */
  provider: string
  /** Provider label shown by model selectors. */
  displayName: string
  /** Codex executable used for dynamic `model/list` discovery. */
  command: string
  /** Extra CLI flags placed before `app-server --stdio`. */
  extraArgs: string[]
  /** Whether to query Codex `model/list` and fall back to the static list. */
  dynamicDiscovery: boolean
  /** Cache TTL in milliseconds for discovered models; `0` disables caching. */
  discoveryCacheTtlMs: number
  /** Static fallback models in selector order. */
  models: CodexModelCatalogEntry[]
}

/** Settings of the virtual Codex model catalog plugin. */
export type ModelCatalogSettings = ModelCatalogOptions

/* jscpd:ignore-start -- virtual catalog schema mirrors the Cursor and Comagic virtual catalogs. */
/** Schemastery schema for the virtual Codex model catalog plugin. */
export const modelCatalogConfigSchema = z.object({
  provider: z.string().min(1).default(CODEX_PROVIDER_ID)
    .description('Provider route this catalog registers.'),
  displayName: z.string().min(1).default('Codex App Server')
    .description('Provider label shown by model selectors.'),
  command: z.string().min(1).default(DEFAULT_CODEX_COMMAND)
    .description('Codex executable used for dynamic model discovery.'),
  extraArgs: z.array(z.string().min(1)).default([])
    .description('Additional CLI arguments inserted before app-server --stdio.'),
  dynamicDiscovery: z.boolean().default(true)
    .description('Query Codex app-server model/list when available, falling back to static models.'),
  discoveryCacheTtlMs: z.number().min(0).default(300_000)
    .description('Cache duration in milliseconds for dynamically discovered models; 0 disables caching.'),
  models: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    contextWindow: z.number().min(1),
    defaultReasoningEffort: z.string().min(1),
    reasoningEfforts: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      description: z.string().min(1),
    })),
  })).default([
    {
      id: DEFAULT_CODEX_MODEL,
      name: 'GPT-6.3 Astra',
      description: 'Routed through the local Codex app-server',
      contextWindow: 200_000,
      defaultReasoningEffort: 'high',
      reasoningEfforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra High' },
        { id: 'ultra', name: 'Ultra' },
      ],
    },
  ]).description('Fallback models offered by the selector; unknown ids still resolve.'),
})
/* jscpd:ignore-end */

/**
 * Materialize defaults and keep optional fields explicit.
 * @param config - validated plugin configuration.
 * @returns the resolved configuration.
 */
export function resolveCodexConfig(config: Config): ResolvedCodexConfig {
  return {
    ...config,
    extraArgs: [...config.extraArgs],
    defaultReasoningEffort: config.defaultReasoningEffort,
    serviceTier: config.serviceTier,
    defaultCwd: config.defaultCwd,
    bindingFallbackPath: config.bindingFallbackPath,
    recovery: {
      maxTransientRetries: config.recovery?.maxTransientRetries ?? DEFAULT_RECOVERY_CONFIG.maxTransientRetries,
      maxCompactRecoveries: config.recovery?.maxCompactRecoveries ?? DEFAULT_RECOVERY_CONFIG.maxCompactRecoveries,
      maxExecSigkillContinuations: config.recovery?.maxExecSigkillContinuations
        ?? DEFAULT_RECOVERY_CONFIG.maxExecSigkillContinuations,
      retryBaseDelayMs: config.recovery?.retryBaseDelayMs ?? DEFAULT_RECOVERY_CONFIG.retryBaseDelayMs,
    },
    promptImageTarget: {
      maxDimension: config.promptImageTarget?.maxDimension ?? DEFAULT_PROMPT_IMAGE_TARGET.maxDimension,
      maxBytes: config.promptImageTarget?.maxBytes ?? DEFAULT_PROMPT_IMAGE_TARGET.maxBytes,
      targetBytes: config.promptImageTarget?.targetBytes ?? DEFAULT_PROMPT_IMAGE_TARGET.targetBytes,
    },
  }
}
