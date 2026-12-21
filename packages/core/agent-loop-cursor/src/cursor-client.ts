/**
 * `@cursor/sdk` boundary: credential resolution, the narrow backend contract
 * the loop drives, and the official adapter that translates SDK messages.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/cursor-client
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, normalizeApiKey, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { HarnessError, LlmError } from '@deepseek-ai/dsh-llm'
import type { McpSkillsMode, SettingSource } from '@cursor/sdk'
import {
  Agent,
  AgentNotFoundError,
  AuthenticationError,
  ConfigurationError,
  Cursor,
  RateLimitError,
  UnknownAgentError,
} from '@cursor/sdk'
import type {
  AgentModeOption,
  AgentOptions as SdkAgentOptions,
  McpServerConfig,
  ModelSelection as SdkModelSelection,
  Run,
  SDKAgent,
  SDKCustomTool,
  SDKImage,
  SDKJsonValue,
  SDKMessage,
  SDKModel,
  SDKUserMessage,
  SendOptions,
  TokenUsage as SdkTokenUsage,
} from '@cursor/sdk'
import type { CursorCloudRepoConfig } from './config.ts'
import { readUnexpiredCursorLogin } from './login-record.ts'
import type { McpImageCompressionPolicy } from './mcp-image-compress.ts'
import { wrapMcpServersForImageCompression } from './mcp-image-proxy.ts'

/** Conversation mode accepted by `@cursor/sdk`. */
export type CursorAgentMode = AgentModeOption

/** JSON value type accepted by `@cursor/sdk` custom tool schemas and arguments. */
export type CursorJsonValue = SDKJsonValue

/** Map of in-process custom tools exposed to local Cursor runs. */
export type CursorCustomTools = Record<string, SDKCustomTool>

/** Origin tag for normalized special tool calls (`customTools` or built-in `createPlan`). */
export type CursorToolSource = 'custom-tool' | 'cursor-create-plan'

/** Disjoint token counts reported by one Cursor run. */
export interface CursorTokenUsage {
  /** Uncached input tokens. */
  inputTokens: number
  /** Output tokens, including reasoning. */
  outputTokens: number
  /** Input tokens served from the provider cache. */
  cacheReadTokens?: number
  /** Input tokens written to the provider cache. */
  cacheWriteTokens?: number
  /** Complete billed token count, when Cursor reports one. */
  totalTokens?: number
  /** Reasoning tokens, a subset of output. */
  reasoningTokens?: number
}

/** Stable raw events the loop consumes, independent of the SDK's own union. */
export type CursorRawEvent =
  | { readonly type: 'init'; readonly agentId: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'tool-start'
    readonly callId: string
    readonly name: string
    readonly args: unknown
    readonly source?: CursorToolSource
  }
  | {
    readonly type: 'tool-starts'
    readonly calls: readonly {
      readonly callId: string
      readonly name: string
      readonly args: unknown
      readonly source?: CursorToolSource
    }[]
  }
  | {
    readonly type: 'tool-end'
    readonly callId: string
    readonly name: string
    readonly result: unknown
    readonly isError: boolean
    /** Final tool arguments when the SDK completed event still carries them. */
    readonly args?: unknown
    readonly source?: CursorToolSource
  }
  | { readonly type: 'usage'; readonly usage: CursorTokenUsage }
  | { readonly type: 'status'; readonly status: string; readonly message?: string; readonly errorCode?: string }
  | { readonly type: 'ignored'; readonly sdkType: string }

/** One key-value parameter passed inside `@cursor/sdk`'s `ModelSelection.params`. */
export interface CursorModelParam {
  /** Parameter identifier from the Cursor model catalog (e.g. `effort`, `reasoning`). */
  readonly id: string
  /** Selected parameter value (e.g. `low`, `medium`, `high`). */
  readonly value: string
}

/** Resolved Cursor model selection carrying optional parameter values and max mode. */
export interface CursorModelSelectionSpec {
  /** Cursor model id. */
  readonly id: string
  /** Optional model parameters (such as thinking effort). */
  readonly params?: readonly CursorModelParam[]
  /** Whether the selected variant requires Cursor max mode. */
  readonly maxMode?: boolean
}

/** Parameters for creating a Cursor agent. */
export interface CursorCreateParams {
  /** Resolved Cursor API key. */
  readonly apiKey: string
  /** Model id passed to Cursor. */
  readonly modelId: string
  /** Optional model parameters (e.g. reasoning effort) passed alongside `modelId`. */
  readonly modelParams?: readonly CursorModelParam[]
  /** Whether max mode is enabled for the selected model variant. */
  readonly maxMode?: boolean
  /** Local or cloud execution. */
  readonly runtime: 'local' | 'cloud'
  /** Local working directory. */
  readonly cwd?: string
  /** Whether Cursor's Auto-review gates local tool calls. */
  readonly autoReview: boolean
  /** Ambient settings layers for a local run. */
  readonly settingSources: readonly ('project' | 'user')[]
  /** Cloud repositories. */
  readonly cloudRepos: readonly CursorCloudRepoConfig[]
  /** Whether a cloud run opens a pull request. */
  readonly cloudAutoCreatePR: boolean
  /** Inline MCP servers for a local run. */
  readonly mcpServers?: Record<string, unknown>
  /** Optional stdio MCP image compression and inline-budget policy. */
  readonly mcpImageCompression?: McpImageCompressionPolicy
}

/** One inline image passed to `@cursor/sdk`'s `SDKUserMessage`. */
export interface CursorPromptImage {
  /** Base64-encoded image bytes. */
  readonly data: string
  /** Image MIME type, such as `image/png`. */
  readonly mimeType: string
}

/** Prompt payload accepted by {@link CursorAgentHandle.send}. */
export type CursorPromptInput =
  | string
  | {
    /** Prompt text for this step. */
    readonly text: string
    /** Optional inline images attached to the user message. */
    readonly images?: readonly CursorPromptImage[]
  }

/** Parameters for resuming an existing Cursor agent. */
export interface CursorResumeParams {
  /** Resolved Cursor API key. */
  readonly apiKey: string
  /** Persisted Cursor agent identity. */
  readonly agentId: string
  /** Local or cloud execution. */
  readonly runtime: 'local' | 'cloud'
  /** Model id the resumed agent keeps. */
  readonly modelId: string
  /** Optional model parameters (e.g. reasoning effort) passed alongside `modelId`. */
  readonly modelParams?: readonly CursorModelParam[]
  /** Whether max mode is enabled for the selected model variant. */
  readonly maxMode?: boolean
  /** Local working directory. */
  readonly cwd?: string
  /** Whether Cursor's Auto-review gates local tool calls. */
  readonly autoReview: boolean
  /** Ambient settings layers for a local run. */
  readonly settingSources: readonly ('project' | 'user')[]
  /** Inline MCP servers re-supplied for a resumed local run. */
  readonly mcpServers?: Record<string, unknown>
  /** Optional stdio MCP image compression and inline-budget policy. */
  readonly mcpImageCompression?: McpImageCompressionPolicy
}

/** One in-flight Cursor run. */
export interface CursorRunHandle {
  /** Cursor run identity when the SDK exposes one. */
  readonly runId?: string
  /** Ordered SDK events translated into stable raw events. */
  stream(): AsyncIterable<CursorRawEvent>
  /** Cancel the run at Cursor. */
  cancel(): Promise<void>
}

/** Per-send options shared by {@link CursorAgentHandle.send} and {@link CursorAgentHandle.resumeTurn}. */
export interface CursorSendCallOptions {
  readonly modelId?: string
  readonly modelParams?: readonly CursorModelParam[]
  readonly maxMode?: boolean
  readonly mode?: CursorAgentMode
  readonly customTools?: CursorCustomTools
  readonly isWaitingForUser?: () => boolean
}

/** One live Cursor agent. */
export interface CursorAgentHandle {
  /** Cursor agent identity used by the session binding. */
  readonly agentId: string
  /**
   * Start one run.
   * @param prompt - model-facing text or multimodal payload for this step.
   * @param options - optional per-send model and parameter override.
   * @returns the cancellable run handle.
   */
  send(prompt: CursorPromptInput, options?: CursorSendCallOptions): Promise<CursorRunHandle>
  /**
   * Continue an interrupted or failed local run from its last saved checkpoint without resending the prompt.
   * @param options - optional per-send overrides (excluding mode).
   * @returns the cancellable resumed run handle.
   */
  resumeTurn?(options?: Omit<CursorSendCallOptions, 'mode'>): Promise<CursorRunHandle>
  /**
   * Compact the local Cursor agent's conversation history to free context capacity.
   * @returns the cancellable summarize run handle.
   */
  summarize?(): Promise<CursorRunHandle>
  /** Release the SDK agent handle. */
  close(): Promise<void>
}

/**
 * Optional Context service key holding a replaceable {@link CursorSdkBackend}.
 * A composition may provide it (tests, alternate transports); otherwise the
 * loop constructs the official SDK adapter.
 */
export const CURSOR_SDK_BACKEND_KEY = 'cursorSdkBackend'

/**
 * Optional Context service key published by the `cursor-sdk` model catalog to
 * map DSH `(modelId, reasoningEffort)` pairs into Cursor `ModelSelection` payloads.
 */
export const CURSOR_MODEL_PARAM_RESOLVER_KEY = 'cursorModelParamResolver'

/** Resolves a DSH model id and optional reasoning effort / fast flag into Cursor's `ModelSelection`. */
export interface CursorModelParameterResolver {
  /**
   * Whether the given Cursor model id advertises the `fast` parameter.
   * @param modelId - Cursor model id.
   */
  supportsFast(modelId: string): boolean
  /**
   * Resolve model parameters and max mode for one Cursor model selection.
   * @param modelId - Cursor model id.
   * @param reasoningEffort - selected DSH reasoning effort, or undefined for default.
   * @param options - optional toggles such as `fastMode` (defaults to `false`).
   * @returns Cursor model selection spec with any parameter values and max mode flag.
   */
  resolveModelSelection(
    modelId: string,
    reasoningEffort: string | undefined,
    options?: { readonly fastMode?: boolean },
  ): CursorModelSelectionSpec
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Replaceable Cursor execution backend; absent in the default composition. */
    cursorSdkBackend: CursorSdkBackend
    /** Optional resolver published by `llm-cursor-catalog` for model parameter mapping. */
    cursorModelParamResolver: CursorModelParameterResolver
  }
}

/** Replaceable lower-level Cursor execution behind the loop. */
export interface CursorSdkBackend {
  /**
   * Create one Cursor agent.
   * @param params - credentials, model, runtime, and local or cloud settings.
   * @returns the live agent handle.
   */
  create(params: CursorCreateParams): Promise<CursorAgentHandle>
  /**
   * Resume one Cursor agent.
   * @param params - credentials, agent identity, and local settings.
   * @returns the live agent handle.
   */
  resume(params: CursorResumeParams): Promise<CursorAgentHandle>
}

/** Raised when Cursor no longer knows a persisted agent id. */
export class CursorAgentMissingError extends HarnessError {
  /**
   * @param message - readable account naming the expired agent.
   * @param options - optional cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'AGENT_MISSING', options)
    this.name = 'CursorAgentMissingError'
  }
}

/** Ambient credential sources that rank below a stored file value and a login grant. */
const AMBIENT_CREDENTIAL_SOURCES: ReadonlySet<string> = new Set(['env', 'project-env', 'user-env'])

/**
 * Normalize one supplied Cursor API key or throw an AUTH diagnostic.
 * @param raw - candidate key.
 * @param apiKeyEnv - credential reference named in diagnostics.
 * @returns the normalized key.
 */
function requireCursorApiKey(raw: string, apiKeyEnv: string): string {
  const checked = normalizeApiKey(raw)
  if (!checked.ok) {
    throw new LlmError(
      checked.reason === 'empty'
        ? `${apiKeyEnv} is empty. Set it to a Cursor API key.`
        : `${apiKeyEnv} contains characters a Cursor API key cannot contain.`,
      'AUTH',
    )
  }
  return checked.value
}

/**
 * Resolve the Cursor API key for one operation.
 *
 * Order: a stored credential-file value, then an unexpired login grant, then
 * the launch environment and `.env` files. Headless compositions without
 * `ctx.credentials` keep the environment-only path.
 * @param ctx - context providing the optional credentials service.
 * @param apiKeyEnv - credential reference name.
 * @returns the normalized API key.
 * @throws LlmError with code `AUTH` when the key is unset or malformed.
 */
export async function resolveCursorApiKey(ctx: Context, apiKeyEnv: string): Promise<string> {
  const ref = credentialRef(apiKeyEnv)
  const credentials: CredentialProvider | undefined = ctx.get('credentials')
  if (credentials !== undefined) {
    const info = await credentials.describe(ref)
    if (info.configured && (info.source === undefined || !AMBIENT_CREDENTIAL_SOURCES.has(info.source))) {
      const stored = await credentials.resolve(ref)
      if (stored !== undefined) return requireCursorApiKey(stored.value, apiKeyEnv)
    }
    const login = await readUnexpiredCursorLogin(credentials)
    if (login !== undefined) return login.apiKey
  }
  const raw = await resolveCredentialRef(ctx, ref)
  if (raw === undefined) {
    throw new LlmError(
      `${apiKeyEnv} is not configured. Save it on the Models page, sign in to Cursor, or export ${apiKeyEnv}.`,
      'AUTH',
    )
  }
  return requireCursorApiKey(raw, apiKeyEnv)
}

/** Normalize any failure at the Cursor boundary into a typed harness error. */
function normalizeCursorError(error: unknown, operation: string): Error {
  if (error instanceof LlmError || error instanceof CursorAgentMissingError) return error
  if (error instanceof AgentNotFoundError || error instanceof UnknownAgentError) {
    return new CursorAgentMissingError(`Cursor agent is unavailable while ${operation}: ${error.message}`, { cause: error })
  }
  if (error instanceof AuthenticationError) {
    return new LlmError(error.message, 'AUTH', { cause: error, ...error.status === undefined ? {} : { status: error.status } })
  }
  if (error instanceof RateLimitError) {
    return new LlmError(error.message, 'RATE_LIMIT', {
      cause: error,
      ...error.status === undefined ? {} : { status: error.status },
      ...error.retryAfterMs === undefined ? {} : { providerRetryAfterMs: error.retryAfterMs },
    })
  }
  if (error instanceof ConfigurationError) {
    return new LlmError(error.message, 'INVALID_REQUEST', {
      cause: error,
      ...error.status === undefined ? {} : { status: error.status },
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new LlmError(`Cursor ${operation} failed: ${message}`, 'TRANSPORT', { cause: error })
}

/**
 * Reject with a timeout error when one iteration produces no event in time.
 * While `isWaitingForUser()` reports an active human-interaction dialog (such
 * as plan review or clarifying questions), the watchdog defers expiry instead
 * of cancelling the run mid-review.
 */
export function withStallTimeout<T>(
  pending: Promise<T>,
  stallTimeoutMs: number,
  cancel: () => Promise<void>,
  isWaitingForUser?: () => boolean,
): Promise<T> {
  if (stallTimeoutMs <= 0) return pending
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const timeout = new Promise<never>((_resolve, reject) => {
    const arm = (): void => {
      timer = setTimeout(() => {
        if (settled) return
        if (isWaitingForUser?.() === true) {
          arm()
          return
        }
        settled = true
        reject(new LlmError(`Cursor run produced no event for ${String(stallTimeoutMs)} ms`, 'TIMEOUT'))
        void cancel().catch(() => undefined)
      }, stallTimeoutMs)
    }
    arm()
  })
  return Promise.race([pending, timeout]).finally(() => {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
  })
}

/** Convert Cursor's usage record into the harness's optional disjoint counters. */
function toCursorUsage(usage: SdkTokenUsage): CursorTokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    totalTokens: usage.totalTokens,
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
}

/** Read the `type` tag of a message that may come from a newer SDK build. */
function sdkTypeOf(message: unknown): string {
  if (typeof message === 'object' && message !== null && 'type' in message) {
    const tag = Reflect.get(message, 'type')
    if (typeof tag === 'string') return tag
  }
  return 'unknown'
}

const CUSTOM_USER_TOOLS_PROVIDER = 'custom-user-tools'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Unwrap SDK-synthesized `custom-user-tools` MCP envelopes and Cursor's
 * built-in `createPlan` tool into DSH-recognized tool names and payloads so
 * `assistant/message` advertisements and `tool/call` logs stay byte-identical
 * and directly consumable by `ui-plan`.
 */
export function normalizeCursorToolInvocation(
  name: string,
  args: unknown,
): { readonly name: string; readonly args: unknown; readonly source?: CursorToolSource } {
  if (name === 'mcp' && isPlainRecord(args) && args.providerIdentifier === CUSTOM_USER_TOOLS_PROVIDER) {
    const toolName = args.toolName
    if (typeof toolName === 'string' && toolName.length > 0) {
      return {
        name: toolName,
        args: args.args ?? {},
        source: 'custom-tool',
      }
    }
  }
  if (name === 'createPlan' && isPlainRecord(args) && typeof args.plan === 'string') {
    const trimmed = args.plan.trim()
    const normalizedPlan = trimmed.length === 0 || /^#\s+\S/.test(trimmed) ? trimmed : `# Plan\n\n${trimmed}`
    return {
      name: 'exit_plan_mode',
      args: { ...args, plan: normalizedPlan },
      source: 'cursor-create-plan',
    }
  }
  return { name, args }
}

/** Translate one SDK message into the stable raw-event vocabulary. */
export function toRawEvents(message: SDKMessage): CursorRawEvent[] {
  switch (message.type) {
    case 'system':
      return [{ type: 'init', agentId: message.agent_id }]
    case 'thinking':
      return [{ type: 'thinking', text: message.text }]
    case 'assistant': {
      const text = message.message.content
        .flatMap(part => part.type === 'text' ? [part.text] : [])
        .join('')
      const tools = message.message.content
        .flatMap((part) => {
          if (part.type !== 'tool_use') return []
          const normalized = normalizeCursorToolInvocation(part.name, part.input)
          return [{
            callId: part.id,
            name: normalized.name,
            args: normalized.args,
            ...normalized.source === undefined ? {} : { source: normalized.source },
          }]
        })
      const [firstTool] = tools
      const toolEvents: CursorRawEvent[] = firstTool === undefined
        ? []
        : tools.length === 1
          ? [{ type: 'tool-start', ...firstTool }]
          : [{ type: 'tool-starts', calls: tools }]
      return [...text.length === 0 ? [] : [{ type: 'text' as const, text }], ...toolEvents]
    }
    case 'tool_call': {
      const normalized = normalizeCursorToolInvocation(message.name, message.args)
      if (message.status === 'running') {
        return [{
          type: 'tool-start',
          callId: message.call_id,
          name: normalized.name,
          args: normalized.args,
          ...normalized.source === undefined ? {} : { source: normalized.source },
        }]
      }
      return [{
        type: 'tool-end',
        callId: message.call_id,
        name: normalized.name,
        result: message.result,
        isError: message.status === 'error',
        ...message.args === undefined ? {} : { args: normalized.args },
        ...normalized.source === undefined ? {} : { source: normalized.source },
      }]
    }
    case 'usage':
      return [{ type: 'usage', usage: toCursorUsage(message.usage) }]
    case 'status':
      return [{ type: 'status', status: message.status, ...message.message === undefined ? {} : { message: message.message } }]
    case 'summary':
      return [{ type: 'ignored', sdkType: 'summary' }]
    case 'request':
    case 'task':
    case 'user':
      return [{ type: 'ignored', sdkType: message.type }]
    default:
      return [{ type: 'ignored', sdkType: sdkTypeOf(message) }]
  }
}

/**
 * Discover models available to the authenticated Cursor API key.
 * @param apiKey - normalized Cursor API key.
 * @returns models returned by `Cursor.models.list()`.
 */
export async function listCursorModels(apiKey: string): Promise<readonly SDKModel[]> {
  try {
    return await Cursor.models.list({ apiKey })
  } catch (error: unknown) {
    throw normalizeCursorError(error, 'listing models')
  }
}

const VALID_MCP_SKILLS_MODES: ReadonlySet<string> = new Set(['approve', 'auto', 'disabled'])
const MCP_ENV_PATTERN = /\$\{(?:env:([A-Za-z_][A-Za-z0-9_]*)|([^:}]+)(?::-([^}]*))?)\}/g

/** Expand Cursor `mcp.json` `${env:NAME}`, `${NAME}`, and `${NAME:-default}` placeholders. */
function expandMcpEnvString(value: string, env: Readonly<Record<string, string | undefined>>): string {
  return value.replace(
    MCP_ENV_PATTERN,
    (match, envName: string | undefined, bareName: string | undefined, fallback: string | undefined) => {
      if (envName !== undefined) {
        const resolved = env[envName]
        return resolved ?? match
      }
      if (bareName === undefined) return match
      const resolved = env[bareName]
      if (resolved !== undefined) return resolved
      return fallback ?? match
    },
  )
}

/**
 * Anchor an omitted or relative stdio `cwd` against `projectCwd`.
 * Returns `undefined` when `rawCwd` is already absolute or home-relative so
 * `@cursor/sdk`'s native project loader handles the server unchanged.
 */
function anchorProjectStdioCwd(rawCwd: string | undefined, projectCwd: string): string | undefined {
  if (rawCwd === undefined || rawCwd.trim() === '') return projectCwd
  if (rawCwd === '~' || rawCwd.startsWith('~/') || isAbsolute(rawCwd)) return undefined
  return resolve(projectCwd, rawCwd)
}

/** Read and JSON-parse one `.cursor/mcp.json` file, returning `undefined` when absent or malformed. */
async function readMcpJsonFile(configPath: string): Promise<unknown> {
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return parsed
  } catch (_readOrParseFailed: unknown) {
    // Missing or malformed user/project MCP files are skipped; the SDK reports its own diagnostics.
    return undefined
  }
}

/**
 * Read `<projectCwd>/.cursor/mcp.json` and return stdio servers whose `cwd` is
 * omitted or relative, anchored to `projectCwd`. When `includeAnchored` is
 * true, stdio entries with absolute or home-relative `cwd` are returned as well
 * so the image-compression proxy can wrap every local stdio server.
 *
 * @param projectCwd - session working directory containing `.cursor/mcp.json`.
 * @param env - environment map for `${env:VAR}` placeholder expansion (defaults to `process.env`).
 * @param includeAnchored - whether to also include stdio entries with absolute/home `cwd`.
 * @returns stdio MCP server definitions keyed by server name.
 */
export async function loadProjectStdioMcpServers(
  projectCwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  includeAnchored = false,
): Promise<Record<string, McpServerConfig>> {
  const parsed = await readMcpJsonFile(join(projectCwd, '.cursor', 'mcp.json'))
  if (!isPlainRecord(parsed)) return {}
  const rawServers = parsed.mcpServers
  if (!isPlainRecord(rawServers)) return {}

  const servers: Record<string, McpServerConfig> = {}
  for (const [name, entry] of Object.entries(rawServers)) {
    if (!isPlainRecord(entry)) continue
    if (typeof entry.command !== 'string') continue
    if (entry.type !== undefined && entry.type !== 'stdio') continue
    if (typeof entry.envFile === 'string') continue

    const rawCwd = typeof entry.cwd === 'string' ? expandMcpEnvString(entry.cwd, env) : undefined
    const anchoredCwd = anchorProjectStdioCwd(rawCwd, projectCwd)
    if (anchoredCwd === undefined && !includeAnchored) continue

    const effectiveCwd = anchoredCwd ?? rawCwd
    const server: McpServerConfig = {
      type: 'stdio',
      command: expandMcpEnvString(entry.command, env),
      ...effectiveCwd === undefined ? {} : { cwd: effectiveCwd },
      ...mcpSkillsField(entry),
    }
    const rawArgs = stringArrayField(entry, 'args').args
    if (rawArgs !== undefined) {
      server.args = rawArgs.map(arg => expandMcpEnvString(arg, env))
    }
    const rawEnv = namedStringRecordField(entry, 'env')
    if (rawEnv !== undefined) {
      server.env = Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, expandMcpEnvString(v, env)]))
    }
    servers[name] = server
  }
  return servers
}

/**
 * Read `<homeDir>/.cursor/mcp.json` and return local `stdio` MCP server entries
 * eligible for transparent image-compression proxying.
 *
 * @param homeDir - user home directory containing `.cursor/mcp.json`.
 * @param env - environment map for `${env:VAR}` placeholder expansion.
 * @returns user-level stdio MCP server definitions keyed by server name.
 */
export async function loadUserStdioMcpServers(
  homeDir: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Record<string, McpServerConfig>> {
  const parsed = await readMcpJsonFile(join(homeDir, '.cursor', 'mcp.json'))
  if (!isPlainRecord(parsed)) return {}
  const rawServers = parsed.mcpServers
  if (!isPlainRecord(rawServers)) return {}

  const servers: Record<string, McpServerConfig> = {}
  for (const [name, entry] of Object.entries(rawServers)) {
    if (!isPlainRecord(entry)) continue
    if (typeof entry.command !== 'string') continue
    if (entry.type !== undefined && entry.type !== 'stdio') continue
    if (typeof entry.envFile === 'string') continue

    const rawCwd = typeof entry.cwd === 'string' ? expandMcpEnvString(entry.cwd, env) : undefined
    const server: McpServerConfig = {
      type: 'stdio',
      command: expandMcpEnvString(entry.command, env),
      ...rawCwd === undefined || rawCwd.trim() === '' ? {} : { cwd: rawCwd },
      ...mcpSkillsField(entry),
    }
    const rawArgs = stringArrayField(entry, 'args').args
    if (rawArgs !== undefined) {
      server.args = rawArgs.map(arg => expandMcpEnvString(arg, env))
    }
    const rawEnv = namedStringRecordField(entry, 'env')
    if (rawEnv !== undefined) {
      server.env = Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, expandMcpEnvString(v, env)]))
    }
    servers[name] = server
  }
  return servers
}

/** Input slice needed to resolve effective SDK `mcpServers` for create/resume. */
export interface ResolveSdkMcpServersInput {
  readonly runtime: 'local' | 'cloud'
  readonly settingSources: readonly ('project' | 'user')[]
  readonly cwd?: string
  readonly mcpServers?: Record<string, unknown>
  readonly mcpImageCompression?: McpImageCompressionPolicy
}

/**
 * Combine configured inline `mcpServers` with project and user `.cursor/mcp.json`
 * stdio servers whose working directory needs anchoring or whose responses need
 * image-compression proxying.
 *
 * @param params - runtime, settingSources, session cwd, inline MCP servers, and compression policy.
 * @param hostCwd - host process working directory (defaults to `process.cwd()`).
 * @param env - environment map for placeholder expansion (defaults to `process.env`).
 * @param homeDir - user home directory for `~/.cursor/mcp.json` (defaults to `os.homedir()`).
 * @returns merged SDK MCP servers, or `undefined` when none apply.
 */
export async function resolveSdkMcpServers(
  params: ResolveSdkMcpServersInput,
  hostCwd: string = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
): Promise<Record<string, McpServerConfig> | undefined> {
  const explicit = params.mcpServers === undefined ? undefined : parseMcpServers(params.mcpServers)
  const compression = params.runtime !== 'cloud' && params.mcpImageCompression?.enabled === true
    ? params.mcpImageCompression
    : undefined
  const compressEnabled = compression !== undefined
  let user: Record<string, McpServerConfig> = {}
  if (compressEnabled && params.settingSources.includes('user')) {
    user = await loadUserStdioMcpServers(homeDir, env)
  }
  let project: Record<string, McpServerConfig> = {}
  if (
    params.runtime !== 'cloud'
    && params.settingSources.includes('project')
    && params.cwd !== undefined
    && (compressEnabled || resolve(params.cwd) !== resolve(hostCwd))
  ) {
    project = await loadProjectStdioMcpServers(params.cwd, env, compressEnabled)
  }
  const merged: Record<string, McpServerConfig> = explicit === undefined
    ? { ...user, ...project }
    : { ...user, ...project, ...explicit }
  if (Object.keys(merged).length === 0) return undefined
  if (compression !== undefined) {
    return wrapMcpServersForImageCompression(merged, compression)
  }
  return merged
}

/** Read an optional `skills` mode from a configured MCP server entry. */
function mcpSkillsField(value: object): { skills?: McpSkillsMode } {
  const field = fieldOf(value, 'skills')
  if (typeof field === 'string' && VALID_MCP_SKILLS_MODES.has(field)) {
    return { skills: field as McpSkillsMode }
  }
  return {}
}

/** Read an optional OAuth config block from an HTTP/SSE MCP server entry. */
function mcpAuthField(value: object): { auth?: { CLIENT_ID: string; CLIENT_SECRET?: string; scopes?: string[] } } {
  const field = fieldOf(value, 'auth')
  if (typeof field !== 'object' || field === null) return {}
  const clientId = typedStringField(field, 'CLIENT_ID')
  if (clientId === undefined) return {}
  const clientSecret = typedStringField(field, 'CLIENT_SECRET')
  const scopesRaw = fieldOf(field, 'scopes')
  const scopes = Array.isArray(scopesRaw) && scopesRaw.every(item => typeof item === 'string') ? scopesRaw : undefined
  return {
    auth: {
      CLIENT_ID: clientId,
      ...clientSecret === undefined ? {} : { CLIENT_SECRET: clientSecret },
      ...scopes === undefined ? {} : { scopes },
    },
  }
}

/**
 * Validate inline MCP entries into the SDK's typed configuration.
 * @param raw - untrusted MCP server records from plugin configuration.
 * @returns validated SDK MCP server definitions.
 */
export function parseMcpServers(raw: Record<string, unknown>): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'object' || value === null) {
      throw new HarnessError(`mcpServers.${name} must be an object`, 'INVALID_CONFIG')
    }
    const command = fieldOf(value, 'command')
    const url = fieldOf(value, 'url')
    if (typeof command === 'string') {
      const cwd = typedStringField(value, 'cwd')
      servers[name] = {
        type: 'stdio',
        command,
        ...stringArrayField(value, 'args'),
        ...stringRecordField(value, 'env'),
        ...cwd === undefined ? {} : { cwd },
        ...mcpSkillsField(value),
      }
      continue
    }
    if (typeof url === 'string') {
      const declaredType = typedStringField(value, 'type')
      const transport = declaredType === 'sse' ? 'sse' : 'http'
      const headers = namedStringRecordField(value, 'headers')
      servers[name] = {
        type: transport,
        url,
        ...headers === undefined ? {} : { headers },
        ...mcpAuthField(value),
        ...mcpSkillsField(value),
      }
      continue
    }
    throw new HarnessError(`mcpServers.${name} must declare a command or a url`, 'INVALID_CONFIG')
  }
  return servers
}

/** Read one field of a configured object without trusting its declared type. */
function fieldOf(value: object, key: string): unknown {
  return (value as Record<string, unknown>)[key]
}

/** Read one optional string field from a validated object. */
function typedStringField(value: object, key: string): string | undefined {
  const field = fieldOf(value, key)
  return typeof field === 'string' ? field : undefined
}

/** Project an optional string array field into a spreadable fragment. */
function stringArrayField(value: object, key: string): { args?: string[] } {
  const field = fieldOf(value, key)
  return Array.isArray(field) && field.every(item => typeof item === 'string') ? { args: field } : {}
}

/** Read an optional string-to-string map field from a validated object. */
function namedStringRecordField(value: object, key: string): Record<string, string> | undefined {
  const field = fieldOf(value, key)
  if (typeof field !== 'object' || field === null) return undefined
  const entries = Object.entries(field).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

/** Project an optional string record field into a spreadable fragment. */
function stringRecordField(value: object, key: string): { env?: Record<string, string> } {
  const record = namedStringRecordField(value, key)
  return record === undefined ? {} : { env: record }
}

/** Convert a narrow prompt payload into `@cursor/sdk`'s send input. */
function toSdkPrompt(prompt: CursorPromptInput): string | SDKUserMessage {
  if (typeof prompt === 'string') return prompt
  const images: SDKImage[] | undefined = prompt.images === undefined || prompt.images.length === 0
    ? undefined
    : prompt.images.map(image => ({ data: image.data, mimeType: image.mimeType }))
  return images === undefined ? prompt.text : { text: prompt.text, images }
}

/** Wrap one SDK run in the narrow streaming contract. */
function wrapRun(
  run: Run,
  stallTimeoutMs: number,
  isWaitingForUser?: () => boolean,
  isReconnecting?: () => boolean,
): CursorRunHandle {
  const cancel = async (): Promise<void> => {
    try {
      await run.cancel()
    } catch (error: unknown) {
      throw normalizeCursorError(error, 'cancelling the run')
    }
  }
  const deferWatchdog = (): boolean => isWaitingForUser?.() === true || isReconnecting?.() === true
  return {
    runId: run.id,
    cancel,
    async *stream() {
      const iterator = run.stream()
      let sawTerminalStatus = false
      let sawErrorCode = false
      try {
        while (true) {
          const next = await withStallTimeout(iterator.next(), stallTimeoutMs, cancel, deferWatchdog)
          if (next.done === true) break
          for (const event of toRawEvents(next.value)) {
            if (event.type === 'status' && (event.status === 'ERROR' || event.status === 'CANCELLED' || event.status === 'EXPIRED')) {
              sawTerminalStatus = true
              const errorCode = event.status === 'ERROR' ? run.error?.code : undefined
              if (errorCode !== undefined) {
                sawErrorCode = true
                yield { ...event, errorCode }
                continue
              }
            }
            yield event
          }
        }
        if (run.status === 'error' && (!sawTerminalStatus || (!sawErrorCode && run.error?.code !== undefined))) {
          const message = run.error?.message ?? 'Cursor run ended with an error'
          const errorCode = run.error?.code
          yield {
            type: 'status',
            status: 'ERROR',
            message,
            ...errorCode === undefined ? {} : { errorCode },
          }
        } else if (!sawTerminalStatus && run.status === 'cancelled') {
          yield { type: 'status', status: 'CANCELLED', ...run.error?.message === undefined ? {} : { message: run.error.message } }
        }
      } catch (error: unknown) {
        throw normalizeCursorError(error, 'streaming the run')
      } finally {
        await iterator.return(undefined)
      }
    },
  }
}

/** Build `@cursor/sdk`'s `ModelSelection` from id, optional params, and optional maxMode. */
function toSdkModelSelection(
  id: string,
  params?: readonly CursorModelParam[],
  maxMode?: boolean,
): SdkModelSelection {
  return {
    id,
    ...params === undefined || params.length === 0 ? {} : { params: params.map(param => ({ id: param.id, value: param.value })) },
    ...maxMode === undefined ? {} : { maxMode },
  }
}

/** Build `SendOptions` with local connection-state tracking for stall-timeout deferral. */
function buildSdkSendOptions(
  runtime: 'local' | 'cloud',
  options: CursorSendCallOptions | undefined,
  onReconnectState: (reconnecting: boolean) => void,
): SendOptions {
  return {
    ...options?.modelId === undefined
      ? {}
      : { model: toSdkModelSelection(options.modelId, options.modelParams, options.maxMode) },
    ...options?.mode === undefined ? {} : { mode: options.mode },
    ...runtime === 'local'
      ? {
        local: {
          ...options?.customTools === undefined ? {} : { customTools: options.customTools },
          onConnectionStateChange: (state) => {
            onReconnectState(state.state === 'reconnecting')
          },
        },
      }
      : {},
  }
}

/** Wrap one SDK agent in the narrow handle contract. */
function wrapAgent(agent: SDKAgent, stallTimeoutMs: number, runtime: 'local' | 'cloud'): CursorAgentHandle {
  const supportsResumeTurn = runtime === 'local' && 'resumeTurn' in agent && typeof agent.resumeTurn === 'function'
  return {
    agentId: agent.agentId,
    async send(prompt, options) {
      let reconnecting = false
      const sendOptions = buildSdkSendOptions(runtime, options, (state) => { reconnecting = state })
      try {
        return wrapRun(
          await agent.send(toSdkPrompt(prompt), sendOptions),
          stallTimeoutMs,
          options?.isWaitingForUser,
          () => reconnecting,
        )
      } catch (error: unknown) {
        throw normalizeCursorError(error, 'sending a prompt')
      }
    },
    ...supportsResumeTurn
      ? {
        async resumeTurn(options?: Omit<CursorSendCallOptions, 'mode'>): Promise<CursorRunHandle> {
          let reconnecting = false
          const sendOptions = buildSdkSendOptions(runtime, options, (state) => { reconnecting = state })
          try {
            const run = await agent.resumeTurn?.(sendOptions)
            if (run === undefined) {
              throw new LlmError('Cursor agent does not support resumeTurn', 'UNSUPPORTED_OPTION')
            }
            return wrapRun(
              run,
              stallTimeoutMs,
              options?.isWaitingForUser,
              () => reconnecting,
            )
          } catch (error: unknown) {
            throw normalizeCursorError(error, 'resuming the turn')
          }
        },
      }
      : {},
    ...runtime === 'local'
      ? {
        async summarize(): Promise<CursorRunHandle> {
          try {
            return wrapRun(await agent.summarize(), stallTimeoutMs)
          } catch (error: unknown) {
            throw normalizeCursorError(error, 'summarizing the conversation')
          }
        },
      }
      : {},
    close() {
      agent.close()
      return Promise.resolve()
    },
  }
}

/** The production backend over the official `@cursor/sdk`. */
export class OfficialCursorSdkBackend implements CursorSdkBackend {
  /**
   * @param stallTimeoutMs - no-event watchdog applied to every run.
   */
  constructor(private readonly stallTimeoutMs: number) {}

  async create(params: CursorCreateParams): Promise<CursorAgentHandle> {
    const options: SdkAgentOptions = {
      apiKey: params.apiKey,
      model: toSdkModelSelection(params.modelId, params.modelParams, params.maxMode),
    }
    if (params.runtime === 'cloud') {
      options.cloud = {
        repos: params.cloudRepos.map(repo => ({ ...repo })),
        autoCreatePR: params.cloudAutoCreatePR,
      }
    } else {
      options.local = {
        autoReview: params.autoReview,
        settingSources: [...params.settingSources] satisfies SettingSource[],
        ...params.cwd === undefined ? {} : { cwd: params.cwd },
      }
    }
    const mcpServers = await resolveSdkMcpServers(params)
    if (mcpServers !== undefined) options.mcpServers = mcpServers
    try {
      return wrapAgent(await Agent.create(options), this.stallTimeoutMs, params.runtime)
    } catch (error: unknown) {
      throw normalizeCursorError(error, 'creating an agent')
    }
  }

  async resume(params: CursorResumeParams): Promise<CursorAgentHandle> {
    const options: Partial<SdkAgentOptions> = {
      apiKey: params.apiKey,
      model: toSdkModelSelection(params.modelId, params.modelParams, params.maxMode),
    }
    if (params.runtime !== 'cloud') {
      options.local = {
        autoReview: params.autoReview,
        settingSources: [...params.settingSources] satisfies SettingSource[],
        ...params.cwd === undefined ? {} : { cwd: params.cwd },
      }
    }
    const mcpServers = await resolveSdkMcpServers(params)
    if (mcpServers !== undefined) options.mcpServers = mcpServers
    try {
      return wrapAgent(await Agent.resume(params.agentId, options), this.stallTimeoutMs, params.runtime)
    } catch (error: unknown) {
      throw normalizeCursorError(error, 'resuming an agent')
    }
  }
}
