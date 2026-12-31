/**
 * Long-lived Codex app-server boundary: manages one multiplexed
 * `codex app-server --stdio` subprocess over `JsonRpcLineTransport`, routes
 * notifications and server requests by `threadId`, and exposes a replaceable
 * backend seam for tests.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/codex-client
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, LlmError } from '@deepseek-ai/dsh-llm'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type {
  CodexPermissionMode,
  CodexReasoningSummary,
  CodexSandboxMode,
  ResolvedCodexConfig,
} from './config.ts'
import type {
  CodexAccountInfo,
  CodexCreditsInfo,
  CodexDailyUsageBucket,
  CodexQuotaSnapshot,
  CodexRateLimitBucket,
  CodexRateLimitWindow,
  CodexUsageSummary,
} from './quota-types.ts'
import { isCodexThreadMissingError, mapCodexTurnError, type CodexTurnErrorPayload } from './recovery.ts'
import type {} from './index.ts'

/** JSON object shape used across the JSON-RPC wire boundary. */
export type JsonObject = Record<string, unknown>

/** Codex `UserInput` item sent in `turn/start` or `turn/steer`. */
export type CodexUserInput =
  | { readonly type: 'text'; readonly text: string; readonly text_elements: readonly [] }
  | { readonly type: 'localImage'; readonly path: string }

/** Collaboration mode payload passed in `turn/start` (requires `experimentalApi: true`). */
export interface CodexCollaborationMode {
  /** Native Codex collaboration mode kind. */
  readonly mode: 'plan' | 'default'
  /** Per-mode settings forwarded to Codex. */
  readonly settings: {
    /** Model id active for this turn. */
    readonly model: string
    /** Reasoning effort for this turn, or null to inherit defaults. */
    readonly reasoning_effort: string | null
    /** Null keeps Codex built-in instructions for the chosen mode. */
    readonly developer_instructions: string | null
  }
}

/** Disjoint token counts extracted from `thread/tokenUsage/updated`. */
export interface CodexTokenUsage {
  /** Uncached or total input tokens reported by `last`. */
  readonly inputTokens: number
  /** Output tokens, including reasoning. */
  readonly outputTokens: number
  /** Cached input tokens served from provider cache. */
  readonly cacheReadTokens?: number
  /** Cached input tokens written to provider cache. */
  readonly cacheWriteTokens?: number
  /** Complete billed token count when reported. */
  readonly totalTokens?: number
  /** Reasoning output tokens when reported. */
  readonly reasoningTokens?: number
  /** Model context window reported by Codex when available. */
  readonly modelContextWindow?: number
}

/** Stable raw events produced by one Codex turn stream. */
export type CodexRawEvent =
  | { readonly type: 'thread-started'; readonly threadId: string }
  | { readonly type: 'turn-started'; readonly turnId: string }
  | { readonly type: 'text-delta'; readonly itemId: string; readonly text: string }
  | { readonly type: 'reasoning-summary-delta'; readonly itemId: string; readonly text: string }
  | { readonly type: 'reasoning-text-delta'; readonly itemId: string; readonly text: string }
  | { readonly type: 'plan-delta'; readonly itemId: string; readonly text: string }
  | { readonly type: 'command-output-delta'; readonly itemId: string; readonly delta: string }
  | { readonly type: 'file-change-output-delta'; readonly itemId: string; readonly delta: string }
  | { readonly type: 'item-started'; readonly item: JsonObject }
  | { readonly type: 'item-completed'; readonly item: JsonObject }
  | { readonly type: 'usage'; readonly usage: CodexTokenUsage }
  | { readonly type: 'compacted' }
  | {
    readonly type: 'turn-completed'
    readonly status: 'completed' | 'interrupted' | 'failed'
    readonly error?: CodexTurnErrorPayload
  }
  | { readonly type: 'error'; readonly message: string; readonly codexErrorInfo?: unknown }
  | { readonly type: 'ignored'; readonly method: string }

/** Server-to-client JSON-RPC request routed to one active turn. */
export interface CodexServerRequest {
  /** JSON-RPC method name (e.g. `item/tool/requestUserInput`). */
  readonly method: string
  /** Normalized request parameters object. */
  readonly params: JsonObject
}

/** Async handler answering one server-to-client JSON-RPC request. */
export type CodexServerRequestHandler = (request: CodexServerRequest) => Promise<unknown>

/** One model entry returned by Codex app-server `model/list`. */
export interface CodexDiscoveredModel {
  /** Model id accepted by `thread/start` and `turn/start`. */
  readonly id: string
  /** Human-readable display label. */
  readonly displayName: string
  /** Optional selector description. */
  readonly description?: string
  /** Whether the model is hidden from default pickers. */
  readonly hidden: boolean
  /** Whether Codex flags this model as default. */
  readonly isDefault: boolean
  /** Supported input modalities (e.g. `text`, `image`). */
  readonly inputModalities: readonly string[]
  /** Default reasoning effort advertised by Codex, when present. */
  readonly defaultReasoningEffort?: string
  /** Selectable reasoning effort levels advertised by Codex. */
  readonly supportedReasoningEfforts: readonly {
    readonly id: string
    readonly description?: string
  }[]
}

/** Parameters for starting or resuming one persistent Codex thread. */
export interface CodexThreadParams {
  /** Working directory for the thread. */
  readonly cwd: string
  /** Model id for the thread. */
  readonly model: string
  /** Permission mode governing approval policy and sandbox. */
  readonly permissionMode: CodexPermissionMode
  /** Explicit sandbox mode used under `on-request` and `never`. */
  readonly sandbox: CodexSandboxMode
  /** Optional service tier override. */
  readonly serviceTier?: string
}

/** Parameters for starting one Codex turn on a loaded thread. */
export interface CodexTurnParams {
  /** Persistent Codex thread id. */
  readonly threadId: string
  /** Ordered user inputs (`text` and `localImage`). */
  readonly input: readonly CodexUserInput[]
  /** Working directory for this turn. */
  readonly cwd: string
  /** Model id for this turn. */
  readonly model: string
  /** Reasoning effort for this turn, or undefined to inherit defaults. */
  readonly effort?: string
  /** Reasoning summary mode for this turn. */
  readonly summary: CodexReasoningSummary
  /** Permission mode governing approval policy and sandbox. */
  readonly permissionMode: CodexPermissionMode
  /** Explicit sandbox mode used under `on-request` and `never`. */
  readonly sandbox: CodexSandboxMode
  /** Optional service tier override. */
  readonly serviceTier?: string
  /** Optional collaboration mode (`plan` or `default`). */
  readonly collaborationMode?: CodexCollaborationMode
  /** Handler answering interactive `ServerRequest` callbacks for this turn. */
  readonly onServerRequest?: CodexServerRequestHandler
  /** Abort signal tied to the DSH turn. */
  readonly signal: AbortSignal
}

/** Handle to one in-flight Codex turn. */
export interface CodexTurnHandle {
  /** Active Codex turn id once `turn/start` resolves. */
  readonly turnId: string
  /** Ordered raw events ending on `turn-completed` or failure. */
  stream(): AsyncIterable<CodexRawEvent>
  /** Inject mid-turn user input into this active turn via `turn/steer`. */
  steer(input: readonly CodexUserInput[]): Promise<void>
  /** Gracefully interrupt this active turn via `turn/interrupt`. */
  interrupt(): Promise<void>
  /** Suspend the no-event stall watchdog while awaiting human input. */
  pauseStallWatchdog(): void
  /** Resume the no-event stall watchdog after human input settles. */
  resumeStallWatchdog(): void
}

/** Replaceable lower-level Codex app-server execution seam behind the loop. */
export interface CodexAppServerBackend {
  /**
   * Create a new persistent Codex thread (`ephemeral: false`).
   * @param params - thread directory, model, and permission policy.
   * @param signal - cancellation signal.
   * @returns the newly minted Codex thread id.
   */
  startThread(params: CodexThreadParams, signal: AbortSignal): Promise<string>
  /**
   * Ensure an existing persistent Codex thread is loaded in the live app-server.
   * @param threadId - previously persisted Codex thread id.
   * @param params - current directory, model, and permission policy.
   * @param signal - cancellation signal.
   */
  resumeThread(threadId: string, params: CodexThreadParams, signal: AbortSignal): Promise<void>
  /**
   * Start one turn on an already loaded thread.
   * @param params - inputs, model, effort, collaboration mode, and request bridge.
   * @returns cancellable and steerable turn handle.
   */
  startTurn(params: CodexTurnParams): Promise<CodexTurnHandle>
  /**
   * Compact a persistent thread in place via `thread/compact/start`.
   * @param threadId - Codex thread id to compact.
   * @param signal - cancellation signal.
   */
  compactThread(threadId: string, signal: AbortSignal): Promise<void>
  /**
   * Query models advertised by Codex app-server `model/list`.
   * @param signal - optional cancellation signal.
   * @returns discovered models in server order.
   */
  listModels(signal?: AbortSignal): Promise<readonly CodexDiscoveredModel[]>
  /**
   * Query current Codex account, rate-limit, and usage data.
   * @param signal - optional cancellation signal.
   * @returns normalized quota snapshot.
   */
  readQuotaSnapshot?(signal?: AbortSignal): Promise<CodexQuotaSnapshot>
  /**
   * Subscribe to server-pushed `account/rateLimits/updated` notifications.
   * @param listener - invoked when Codex pushes an updated rate-limit frame.
   * @returns disposer detaching the listener.
   */
  onRateLimitsUpdated?(listener: () => void): () => void
  /**
   * Dispose any long-lived subprocess and transport resources.
   */
  dispose(): Promise<void>
}

/** Replaceable service returning models advertised by Codex app-server. */
export interface CodexModelDiscovery {
  /**
   * Fetch available Codex models.
   * @returns discovered models from `model/list`.
   */
  listModels(): Promise<readonly CodexDiscoveredModel[]>
}

/** Optional Context service key holding a replaceable {@link CodexAppServerBackend}. */
export const CODEX_APP_SERVER_BACKEND_KEY = 'codexAppServerBackend'

/** Optional Context service key holding a replaceable {@link CodexModelDiscovery}. */
export const CODEX_MODEL_DISCOVERY_KEY = 'codexModelDiscovery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Replaceable Codex app-server backend; absent in the default composition. */
    codexAppServerBackend: CodexAppServerBackend
    /** Replaceable Codex `model/list` implementation; absent in the default composition. */
    codexModelDiscovery: CodexModelDiscovery
  }
}

/** Raised when Codex app-server no longer recognizes a persisted thread id. */
export class CodexThreadMissingError extends HarnessError {
  /**
   * @param message - readable account naming the missing thread.
   * @param options - optional cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'THREAD_MISSING', options)
    this.name = 'CodexThreadMissingError'
  }
}

/**
 * Narrow an opaque value to a plain JSON object.
 * @param value - opaque wire value.
 * @returns true when `value` is a non-null, non-array object.
 */
export function isPlainRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a string field from a plain JSON object.
 * @param value - source object.
 * @param key - property name.
 * @returns the string value, or undefined when absent or non-string.
 */
export function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

/**
 * Read a finite numeric field from a plain JSON object.
 * @param value - source object.
 * @param key - property name.
 * @returns the finite number, or undefined when absent or non-numeric.
 */
export function numberField(value: JsonObject, key: string): number | undefined {
  const field = value[key]
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined
}

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const field = value[key]
  return typeof field === 'boolean' ? field : undefined
}

/**
 * Translate a permission mode + sandbox setting into Codex `thread/start` and
 * `thread/resume` fields.
 * @param permissionMode - configured permission routing mode.
 * @param sandbox - configured sandbox mode.
 * @returns protocol fields merged into thread requests.
 */
export function buildThreadPermissionParams(
  permissionMode: CodexPermissionMode,
  sandbox: CodexSandboxMode,
): JsonObject {
  switch (permissionMode) {
    case 'approve-for-me':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
      }
    case 'on-request':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox,
      }
    case 'never':
      return {
        approvalPolicy: 'never',
        sandbox,
      }
    case 'dangerously-bypass-approvals-and-sandbox':
      return {
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
      }
  }
}

/**
 * Translate a permission mode into `turn/start` override fields.
 * @param permissionMode - configured permission routing mode.
 * @returns approval fields merged into `turn/start`.
 */
export function buildTurnPermissionParams(permissionMode: CodexPermissionMode): JsonObject {
  switch (permissionMode) {
    case 'approve-for-me':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
    case 'on-request':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'user' }
    case 'never':
    case 'dangerously-bypass-approvals-and-sandbox':
      return { approvalPolicy: 'never' }
  }
}

/**
 * Build the argv for launching `codex app-server --stdio`.
 * @param command - configured Codex executable name or path.
 * @param extraArgs - optional CLI flags placed before `app-server`.
 * @returns argv with executable first.
 */
export function buildCodexAppServerArgv(command: string, extraArgs: readonly string[] = []): string[] {
  return [command, ...extraArgs, 'app-server', '--stdio']
}

/**
 * Parse a `thread/tokenUsage/updated` payload into disjoint {@link CodexTokenUsage}.
 * Uses `tokenUsage.last` (the latest step usage) so DSH usage totals do not double-count.
 * @param params - raw notification params.
 * @returns parsed usage, or undefined when numeric counters are absent.
 */
export function parseCodexTokenUsage(params: JsonObject): CodexTokenUsage | undefined {
  const tokenUsage = isPlainRecord(params.tokenUsage) ? params.tokenUsage : undefined
  if (tokenUsage === undefined) return undefined
  let breakdown: JsonObject | undefined
  if (isPlainRecord(tokenUsage.last)) breakdown = tokenUsage.last
  else if (isPlainRecord(tokenUsage.total)) breakdown = tokenUsage.total
  if (breakdown === undefined) return undefined
  const inputTokens = numberField(breakdown, 'inputTokens')
  const outputTokens = numberField(breakdown, 'outputTokens')
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheReadTokens = numberField(breakdown, 'cachedInputTokens')
  const cacheWriteTokens = numberField(breakdown, 'cacheWriteInputTokens')
  const totalTokens = numberField(breakdown, 'totalTokens')
  const reasoningTokens = numberField(breakdown, 'reasoningOutputTokens')
  const modelContextWindow = numberField(tokenUsage, 'modelContextWindow')
  return {
    inputTokens,
    outputTokens,
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...totalTokens === undefined ? {} : { totalTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
    ...modelContextWindow === undefined ? {} : { modelContextWindow },
  }
}

/**
 * Translate one `ServerNotification` method/params pair into a {@link CodexRawEvent}.
 * @param method - JSON-RPC notification method.
 * @param params - notification parameters object.
 * @returns normalized raw event.
 */
export function translateCodexNotification(method: string, params: JsonObject): CodexRawEvent {
  switch (method) {
    case 'turn/started': {
      const turn = isPlainRecord(params.turn) ? params.turn : undefined
      const turnId = turn === undefined ? undefined : stringField(turn, 'id')
      return turnId === undefined ? { type: 'ignored', method } : { type: 'turn-started', turnId }
    }
    case 'item/agentMessage/delta': {
      const itemId = stringField(params, 'itemId') ?? 'agent'
      const text = stringField(params, 'delta') ?? ''
      return text.length === 0 ? { type: 'ignored', method } : { type: 'text-delta', itemId, text }
    }
    case 'item/reasoning/summaryTextDelta': {
      const itemId = stringField(params, 'itemId') ?? 'reasoning'
      const text = stringField(params, 'delta') ?? ''
      return text.length === 0 ? { type: 'ignored', method } : { type: 'reasoning-summary-delta', itemId, text }
    }
    case 'item/reasoning/textDelta': {
      const itemId = stringField(params, 'itemId') ?? 'reasoning'
      const text = stringField(params, 'delta') ?? ''
      return text.length === 0 ? { type: 'ignored', method } : { type: 'reasoning-text-delta', itemId, text }
    }
    case 'item/plan/delta': {
      const itemId = stringField(params, 'itemId') ?? 'plan'
      const text = stringField(params, 'delta') ?? ''
      return text.length === 0 ? { type: 'ignored', method } : { type: 'plan-delta', itemId, text }
    }
    case 'item/commandExecution/outputDelta': {
      const itemId = stringField(params, 'itemId') ?? ''
      const delta = stringField(params, 'delta') ?? ''
      return itemId.length === 0 || delta.length === 0
        ? { type: 'ignored', method }
        : { type: 'command-output-delta', itemId, delta }
    }
    case 'item/fileChange/outputDelta': {
      const itemId = stringField(params, 'itemId') ?? ''
      const delta = stringField(params, 'delta') ?? ''
      return itemId.length === 0 || delta.length === 0
        ? { type: 'ignored', method }
        : { type: 'file-change-output-delta', itemId, delta }
    }
    case 'item/started': {
      const item = isPlainRecord(params.item) ? params.item : undefined
      return item === undefined ? { type: 'ignored', method } : { type: 'item-started', item }
    }
    case 'item/completed': {
      const item = isPlainRecord(params.item) ? params.item : undefined
      return item === undefined ? { type: 'ignored', method } : { type: 'item-completed', item }
    }
    case 'thread/tokenUsage/updated': {
      const usage = parseCodexTokenUsage(params)
      return usage === undefined ? { type: 'ignored', method } : { type: 'usage', usage }
    }
    case 'thread/compacted':
      return { type: 'compacted' }
    case 'turn/completed': {
      const turn = isPlainRecord(params.turn) ? params.turn : undefined
      const rawStatus = turn === undefined ? undefined : stringField(turn, 'status')
      let status: 'completed' | 'interrupted' | 'failed' = 'failed'
      if (rawStatus === 'completed') status = 'completed'
      else if (rawStatus === 'interrupted') status = 'interrupted'
      const rawError = turn !== undefined && isPlainRecord(turn.error) ? turn.error : undefined
      let errorPayload: CodexTurnErrorPayload | undefined
      if (rawError !== undefined) {
        errorPayload = {
          message: stringField(rawError, 'message') ?? 'Codex turn failed',
          ...rawError.codexErrorInfo === undefined ? {} : { codexErrorInfo: rawError.codexErrorInfo },
        }
      }
      return {
        type: 'turn-completed',
        status,
        ...errorPayload === undefined ? {} : { error: errorPayload },
      }
    }
    case 'error': {
      const rawError = isPlainRecord(params.error) ? params.error : params
      const message = stringField(rawError, 'message') ?? 'Codex app-server reported an error'
      return {
        type: 'error',
        message,
        ...rawError.codexErrorInfo === undefined ? {} : { codexErrorInfo: rawError.codexErrorInfo },
      }
    }
    default:
      return { type: 'ignored', method }
  }
}

/**
 * Parse one `model/list` response page into normalized {@link CodexDiscoveredModel} records.
 * @param response - raw JSON-RPC result from `model/list`.
 * @returns models and optional pagination cursor.
 */
export function parseModelListResponse(response: unknown): {
  readonly models: readonly CodexDiscoveredModel[]
  readonly nextCursor: string | undefined
} {
  if (!isPlainRecord(response)) return { models: [], nextCursor: undefined }
  const data = Array.isArray(response.data) ? response.data : []
  const models: CodexDiscoveredModel[] = []
  for (const entry of data) {
    if (!isPlainRecord(entry)) continue
    const id = stringField(entry, 'model') ?? stringField(entry, 'id')
    if (id === undefined || id.length === 0) continue
    const displayName = stringField(entry, 'displayName') ?? id
    const description = stringField(entry, 'description')
    const hidden = booleanField(entry, 'hidden') ?? false
    const isDefault = booleanField(entry, 'isDefault') ?? false
    const rawModalities = Array.isArray(entry.inputModalities) ? entry.inputModalities : []
    const inputModalities = rawModalities.filter((item): item is string => typeof item === 'string' && item.length > 0)
    const defaultReasoningEffort = stringField(entry, 'defaultReasoningEffort')
    const rawEfforts = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : []
    const supportedReasoningEfforts: { readonly id: string; readonly description?: string }[] = []
    for (const effort of rawEfforts) {
      if (!isPlainRecord(effort)) continue
      const effortId = stringField(effort, 'reasoningEffort') ?? stringField(effort, 'id')
      if (effortId === undefined || effortId.length === 0) continue
      const effortDesc = stringField(effort, 'description')
      supportedReasoningEfforts.push({
        id: effortId,
        ...effortDesc === undefined || effortDesc.length === 0 ? {} : { description: effortDesc },
      })
    }
    models.push({
      id,
      displayName,
      ...description === undefined || description.length === 0 ? {} : { description },
      hidden,
      isDefault,
      inputModalities: inputModalities.length > 0 ? inputModalities : ['text', 'image'],
      ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
      supportedReasoningEfforts,
    })
  }
  const nextCursor = stringField(response, 'nextCursor')
  return {
    models,
    nextCursor: nextCursor !== undefined && nextCursor.length > 0 ? nextCursor : undefined,
  }
}

/**
 * Parse a Codex `account/read` response into client-safe {@link CodexAccountInfo}.
 * @param response - raw JSON-RPC result from `account/read`.
 * @returns parsed account summary, or undefined when no account object is present.
 */
export function parseAccountResponse(response: unknown): CodexAccountInfo | undefined {
  if (!isPlainRecord(response)) return undefined
  const account = isPlainRecord(response.account) ? response.account : undefined
  if (account === undefined) return undefined
  const type = stringField(account, 'type') ?? 'unknown'
  const email = stringField(account, 'email')
  const planType = stringField(account, 'planType')
  const workspaceName = stringField(account, 'workspaceName')
  return {
    type,
    ...email === undefined || email.length === 0 ? {} : { email },
    ...planType === undefined || planType.length === 0 ? {} : { planType },
    ...workspaceName === undefined || workspaceName.length === 0 ? {} : { workspaceName },
  }
}

function parseRateLimitWindow(raw: unknown): CodexRateLimitWindow | undefined {
  if (!isPlainRecord(raw)) return undefined
  const usedPercent = numberField(raw, 'usedPercent')
  const windowDurationMins = numberField(raw, 'windowDurationMins')
  if (usedPercent === undefined || windowDurationMins === undefined) return undefined
  const resetsAt = numberField(raw, 'resetsAt')
  return {
    usedPercent,
    windowDurationMins,
    ...resetsAt === undefined ? {} : { resetsAt },
  }
}

function parseCreditsInfo(raw: unknown): CodexCreditsInfo | undefined {
  if (!isPlainRecord(raw)) return undefined
  const hasCredits = booleanField(raw, 'hasCredits') ?? false
  const unlimited = booleanField(raw, 'unlimited') ?? false
  const balance = stringField(raw, 'balance')
  return {
    hasCredits,
    unlimited,
    ...balance === undefined ? {} : { balance },
  }
}

function parseRateLimitBucket(raw: unknown, fallbackId: string): CodexRateLimitBucket | undefined {
  if (!isPlainRecord(raw)) return undefined
  const limitId = stringField(raw, 'limitId') ?? fallbackId
  const limitName = stringField(raw, 'limitName')
  const planType = stringField(raw, 'planType')
  const primary = parseRateLimitWindow(raw.primary)
  const secondary = parseRateLimitWindow(raw.secondary)
  const credits = parseCreditsInfo(raw.credits)
  const spendControlReached = booleanField(raw, 'spendControlReached') ?? false
  const rateLimitReachedType = stringField(raw, 'rateLimitReachedType')
  return {
    limitId,
    ...limitName === undefined || limitName.length === 0 ? {} : { limitName },
    ...planType === undefined || planType.length === 0 ? {} : { planType },
    ...primary === undefined ? {} : { primary },
    ...secondary === undefined ? {} : { secondary },
    ...credits === undefined ? {} : { credits },
    spendControlReached,
    ...rateLimitReachedType === undefined || rateLimitReachedType.length === 0 ? {} : { rateLimitReachedType },
  }
}

/**
 * Parse a Codex `account/rateLimits/read` response into normalized buckets.
 * @param response - raw JSON-RPC result from `account/rateLimits/read`.
 * @returns allowance flag, primary bucket, full bucket list, and reset credit count.
 */
export function parseRateLimitsResponse(response: unknown): {
  readonly ordinaryUsageAllowed: boolean
  readonly primaryBucket?: CodexRateLimitBucket
  readonly buckets: readonly CodexRateLimitBucket[]
  readonly resetCreditsAvailable: number
} {
  if (!isPlainRecord(response)) {
    return { ordinaryUsageAllowed: true, buckets: [], resetCreditsAvailable: 0 }
  }
  const ordinaryUsageAllowed = booleanField(response, 'ordinaryUsageAllowed') ?? true
  const primaryBucket = parseRateLimitBucket(response.rateLimits, 'codex')
  const buckets: CodexRateLimitBucket[] = []
  const seen = new Set<string>()
  if (primaryBucket !== undefined) {
    buckets.push(primaryBucket)
    seen.add(primaryBucket.limitId)
  }
  const byId = isPlainRecord(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : undefined
  if (byId !== undefined) {
    for (const [key, value] of Object.entries(byId)) {
      const bucket = parseRateLimitBucket(value, key)
      if (bucket === undefined || seen.has(bucket.limitId)) continue
      seen.add(bucket.limitId)
      buckets.push(bucket)
    }
  }
  const resetCredits = isPlainRecord(response.rateLimitResetCredits) ? response.rateLimitResetCredits : undefined
  const resetCreditsAvailable = resetCredits === undefined ? 0 : (numberField(resetCredits, 'availableCount') ?? 0)
  return {
    ordinaryUsageAllowed,
    ...primaryBucket === undefined ? {} : { primaryBucket },
    buckets,
    resetCreditsAvailable,
  }
}

/**
 * Parse a Codex `account/usage/read` response into {@link CodexUsageSummary}.
 * @param response - raw JSON-RPC result from `account/usage/read`.
 * @returns parsed summary and ordered daily buckets, or undefined when empty.
 */
export function parseUsageResponse(response: unknown): CodexUsageSummary | undefined {
  if (!isPlainRecord(response)) return undefined
  const summary = isPlainRecord(response.summary) ? response.summary : undefined
  const rawBuckets = Array.isArray(response.dailyUsageBuckets) ? response.dailyUsageBuckets : []
  const dailyBuckets: CodexDailyUsageBucket[] = []
  for (const entry of rawBuckets) {
    if (!isPlainRecord(entry)) continue
    const startDate = stringField(entry, 'startDate')
    const tokens = numberField(entry, 'tokens')
    if (startDate === undefined || startDate.length === 0 || tokens === undefined) continue
    dailyBuckets.push({ startDate, tokens })
  }
  dailyBuckets.sort((a, b) => a.startDate.localeCompare(b.startDate))
  const lifetimeTokens = summary === undefined ? undefined : numberField(summary, 'lifetimeTokens')
  const peakDailyTokens = summary === undefined ? undefined : numberField(summary, 'peakDailyTokens')
  const currentStreakDays = summary === undefined ? undefined : numberField(summary, 'currentStreakDays')
  const longestStreakDays = summary === undefined ? undefined : numberField(summary, 'longestStreakDays')
  if (
    dailyBuckets.length === 0
    && lifetimeTokens === undefined
    && currentStreakDays === undefined
  ) {
    return undefined
  }
  return {
    ...lifetimeTokens === undefined ? {} : { lifetimeTokens },
    ...peakDailyTokens === undefined ? {} : { peakDailyTokens },
    ...currentStreakDays === undefined ? {} : { currentStreakDays },
    ...longestStreakDays === undefined ? {} : { longestStreakDays },
    dailyBuckets,
  }
}

/** Default fallback response for an unrouted `ServerRequest` so the server never stalls. */
function defaultFallbackServerResponse(method: string, params: JsonObject): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined
      const decision = available?.includes('cancel') ? 'cancel' : 'decline'
      return { decision }
    }
    case 'item/permissions/requestApproval':
      return { permissions: {} }
    case 'item/tool/requestUserInput':
      return { answers: {} }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'denied' }
    default:
      throw new Error(`codex app-server sent unsupported request "${method}"`)
  }
}

/** Active event queue and request handler registered for one Codex thread. */
interface ActiveThreadChannel {
  /** Pushes one raw event into the turn's async stream. */
  push(event: CodexRawEvent): void
  /** Terminates the turn stream with an error (e.g. subprocess exit). */
  fail(error: Error): void
  /** Optional interactive server-request handler. */
  readonly onServerRequest?: CodexServerRequestHandler
  /** Optional resolver awaiting `thread/compacted`. */
  compactionWaiter?: PromiseWithResolvers<void>
}

/** One live `codex app-server --stdio` subprocess and its JSON-RPC transport. */
interface LiveConnection {
  readonly child: SubprocessHandle
  readonly transport: JsonRpcLineTransport
  readonly loadedThreads: Set<string>
  readonly stderrTail: string[]
  closed: boolean
}

/** Push-pull async queue with pausable stall watchdog for one Codex turn. */
class TurnEventStream implements AsyncIterable<CodexRawEvent> {
  private readonly buffer: CodexRawEvent[] = []
  private waiter: PromiseWithResolvers<IteratorResult<CodexRawEvent>> | undefined
  private done = false
  private terminalError: Error | undefined
  private stallTimer: ReturnType<typeof setTimeout> | undefined
  private stallPaused = 0

  constructor(
    private readonly stallTimeoutMs: number,
    private readonly onStall: () => void,
  ) {
    this.armStallTimer()
  }

  /** Enqueue one raw event and reset the stall watchdog. */
  push(event: CodexRawEvent): void {
    if (this.done) return
    this.armStallTimer()
    if (this.waiter !== undefined) {
      const current = this.waiter
      this.waiter = undefined
      current.resolve({ value: event, done: false })
    } else {
      this.buffer.push(event)
    }
    if (event.type === 'turn-completed') {
      this.finish()
    }
  }

  /** Mark the stream completed cleanly. */
  finish(): void {
    if (this.done) return
    this.done = true
    this.clearStallTimer()
    if (this.waiter !== undefined) {
      const current = this.waiter
      this.waiter = undefined
      current.resolve({ value: undefined, done: true })
    }
  }

  /** Terminate the stream with an error. */
  fail(error: Error): void {
    if (this.done) return
    this.done = true
    this.terminalError = error
    this.clearStallTimer()
    if (this.waiter !== undefined) {
      const current = this.waiter
      this.waiter = undefined
      current.reject(error)
    }
  }

  /** Suspend the stall watchdog during human interaction waits. */
  pauseStallWatchdog(): void {
    this.stallPaused += 1
    this.clearStallTimer()
  }

  /** Resume the stall watchdog after human interaction settles. */
  resumeStallWatchdog(): void {
    if (this.stallPaused > 0) this.stallPaused -= 1
    if (this.stallPaused === 0 && !this.done) this.armStallTimer()
  }

  [Symbol.asyncIterator](): AsyncIterator<CodexRawEvent> {
    return {
      next: (): Promise<IteratorResult<CodexRawEvent>> => {
        if (this.buffer.length > 0) {
          const value = this.buffer.shift() as CodexRawEvent
          return Promise.resolve({ value, done: false })
        }
        if (this.terminalError !== undefined) {
          const error = this.terminalError
          this.terminalError = undefined
          return Promise.reject(error)
        }
        if (this.done) {
          return Promise.resolve({ value: undefined, done: true })
        }
        this.waiter = Promise.withResolvers<IteratorResult<CodexRawEvent>>()
        return this.waiter.promise
      },
      return: (): Promise<IteratorResult<CodexRawEvent>> => {
        this.finish()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }

  private armStallTimer(): void {
    this.clearStallTimer()
    if (this.stallTimeoutMs <= 0 || this.stallPaused > 0 || this.done) return
    this.stallTimer = setTimeout(() => {
      const error = new LlmError(
        `Codex app-server produced no event for ${String(this.stallTimeoutMs)} ms`,
        'TIMEOUT',
      )
      this.fail(error)
      this.onStall()
    }, this.stallTimeoutMs)
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== undefined) {
      clearTimeout(this.stallTimer)
      this.stallTimer = undefined
    }
  }
}

/**
 * Extract the Codex `threadId` from a notification or server-request payload.
 * @param params - JSON-RPC params object.
 * @returns the thread id, or undefined for global notifications.
 */
function threadIdOf(params: JsonObject): string | undefined {
  const direct = stringField(params, 'threadId')
  if (direct !== undefined && direct.length > 0) return direct
  const thread = isPlainRecord(params.thread) ? params.thread : undefined
  if (thread !== undefined) {
    const nested = stringField(thread, 'id')
    if (nested !== undefined && nested.length > 0) return nested
  }
  return undefined
}

/**
 * Long-lived official backend speaking JSON-RPC 2.0 to one multiplexed
 * `codex app-server --stdio` subprocess managed through `ctx.subprocess`.
 */
export class OfficialCodexAppServerBackend implements CodexAppServerBackend {
  private connection: LiveConnection | undefined
  private connecting: Promise<LiveConnection> | undefined
  private disposed = false
  private readonly channels = new Map<string, ActiveThreadChannel>()
  private readonly compactionWaiters = new Map<string, PromiseWithResolvers<void>>()
  private readonly rateLimitListeners = new Set<() => void>()
  private inFlightQuota: Promise<CodexQuotaSnapshot> | undefined

  /**
   * @param ctx - plugin context providing `ctx.subprocess` and logging.
   * @param config - resolved Codex driver settings.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: Pick<
      ResolvedCodexConfig,
      'command' | 'extraArgs' | 'stallTimeoutMs' | 'disposeGraceMs'
    >,
  ) {}

  async startThread(params: CodexThreadParams, signal: AbortSignal): Promise<string> {
    const conn = await this.ensureConnection(signal)
    const response = await conn.transport.request('thread/start', {
      cwd: params.cwd,
      model: params.model,
      ephemeral: false,
      ...params.serviceTier === undefined ? {} : { serviceTier: params.serviceTier },
      ...buildThreadPermissionParams(params.permissionMode, params.sandbox),
    }, signal)
    const record = isPlainRecord(response) ? response : undefined
    const thread = record !== undefined && isPlainRecord(record.thread) ? record.thread : undefined
    const threadId = thread === undefined ? undefined : stringField(thread, 'id')
    if (threadId === undefined || threadId.length === 0) {
      throw new LlmError('Codex app-server thread/start returned no thread id', 'TRANSPORT')
    }
    conn.loadedThreads.add(threadId)
    return threadId
  }

  async resumeThread(threadId: string, params: CodexThreadParams, signal: AbortSignal): Promise<void> {
    const conn = await this.ensureConnection(signal)
    if (conn.loadedThreads.has(threadId)) return
    try {
      await conn.transport.request('thread/resume', {
        threadId,
        cwd: params.cwd,
        model: params.model,
        excludeTurns: true,
        ...params.serviceTier === undefined ? {} : { serviceTier: params.serviceTier },
        ...buildThreadPermissionParams(params.permissionMode, params.sandbox),
      }, signal)
      conn.loadedThreads.add(threadId)
    } catch (error: unknown) {
      if (isCodexThreadMissingError(error)) {
        throw new CodexThreadMissingError(`Codex thread "${threadId}" is no longer available`, { cause: error })
      }
      throw error
    }
  }

  async startTurn(params: CodexTurnParams): Promise<CodexTurnHandle> {
    const conn = await this.ensureConnection(params.signal)
    const threadId = params.threadId
    let activeTurnId = ''
    const stream = new TurnEventStream(this.config.stallTimeoutMs, () => {
      if (activeTurnId.length > 0 && !conn.closed) {
        void conn.transport.request('turn/interrupt', {
          threadId,
          turnId: activeTurnId,
        }).catch((_interruptError: unknown) => {
          // Stall timeout already rejected the stream; interrupt is best-effort cleanup.
        })
      }
    })
    const channel: ActiveThreadChannel = {
      push: (event) => {
        if (event.type === 'turn-started') activeTurnId = event.turnId
        stream.push(event)
        if (event.type === 'turn-completed') {
          this.channels.delete(threadId)
        }
      },
      fail: (error) => {
        this.channels.delete(threadId)
        stream.fail(error)
      },
      ...params.onServerRequest === undefined ? {} : { onServerRequest: params.onServerRequest },
    }
    this.channels.set(threadId, channel)

    try {
      const requestBody: JsonObject = {
        threadId,
        input: params.input,
        cwd: params.cwd,
        model: params.model,
        summary: params.summary,
        ...params.effort === undefined ? {} : { effort: params.effort },
        ...params.serviceTier === undefined ? {} : { serviceTier: params.serviceTier },
        ...params.collaborationMode === undefined ? {} : { collaborationMode: params.collaborationMode },
        ...buildTurnPermissionParams(params.permissionMode),
      }
      const response = await conn.transport.request('turn/start', requestBody, params.signal)
      const record = isPlainRecord(response) ? response : undefined
      const turn = record !== undefined && isPlainRecord(record.turn) ? record.turn : undefined
      const turnId = turn === undefined ? undefined : stringField(turn, 'id')
      if (turnId === undefined || turnId.length === 0) {
        throw new LlmError('Codex app-server turn/start returned no turn id', 'TRANSPORT')
      }
      activeTurnId = turnId
    } catch (error: unknown) {
      this.channels.delete(threadId)
      stream.finish()
      throw error
    }

    return {
      turnId: activeTurnId,
      stream: () => stream,
      steer: async (input) => {
        if (conn.closed) throw new LlmError('Codex app-server connection is closed', 'TRANSPORT')
        await conn.transport.request('turn/steer', {
          threadId,
          expectedTurnId: activeTurnId,
          input,
        })
      },
      interrupt: async () => {
        if (conn.closed || activeTurnId.length === 0) return
        await conn.transport.request('turn/interrupt', {
          threadId,
          turnId: activeTurnId,
        })
      },
      pauseStallWatchdog: () => { stream.pauseStallWatchdog() },
      resumeStallWatchdog: () => { stream.resumeStallWatchdog() },
    }
  }

  async compactThread(threadId: string, signal: AbortSignal): Promise<void> {
    const conn = await this.ensureConnection(signal)
    const waiter = Promise.withResolvers<void>()
    this.compactionWaiters.set(threadId, waiter)
    const onAbort = (): void => {
      this.compactionWaiters.delete(threadId)
      waiter.reject(signal.reason instanceof Error ? signal.reason : new Error('Compaction aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await conn.transport.request('thread/compact/start', { threadId }, signal)
      // Wait for `thread/compacted` notification, bounded by a generous safety ceiling.
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000)
        void waiter.promise.finally(() => { clearTimeout(timer) })
      })
      await Promise.race([waiter.promise, timeout])
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.compactionWaiters.delete(threadId)
    }
  }

  async listModels(signal?: AbortSignal): Promise<readonly CodexDiscoveredModel[]> {
    const conn = await this.ensureConnection(signal)
    const all: CodexDiscoveredModel[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const params: JsonObject = {
        includeHidden: false,
        ...cursor === undefined ? {} : { cursor },
      }
      const response = await conn.transport.request('model/list', params, signal)
      const parsed = parseModelListResponse(response)
      all.push(...parsed.models)
      if (parsed.nextCursor === undefined) break
      cursor = parsed.nextCursor
    }
    return all
  }

  async readQuotaSnapshot(signal?: AbortSignal): Promise<CodexQuotaSnapshot> {
    if (this.inFlightQuota !== undefined) {
      return await this.inFlightQuota
    }
    const fetchSnapshot = async (): Promise<CodexQuotaSnapshot> => {
      const conn = await this.ensureConnection(signal)
      const [accountRes, limitsRes, usageRes] = await Promise.all([
        conn.transport.request('account/read', {}, signal).catch((_accountErr: unknown) => {
          // Account metadata is supplementary when rate limits still resolve.
          return undefined
        }),
        conn.transport.request('account/rateLimits/read', {}, signal),
        conn.transport.request('account/usage/read', {}, signal).catch((_usageErr: unknown) => {
          // Historical usage statistics are optional and must not block rate-limit visibility.
          return undefined
        }),
      ])
      const account = parseAccountResponse(accountRes)
      const limits = parseRateLimitsResponse(limitsRes)
      const usage = parseUsageResponse(usageRes)
      return {
        fetchedAt: Date.now(),
        ...account === undefined ? {} : { account },
        ordinaryUsageAllowed: limits.ordinaryUsageAllowed,
        ...limits.primaryBucket === undefined ? {} : { primaryBucket: limits.primaryBucket },
        buckets: limits.buckets,
        resetCreditsAvailable: limits.resetCreditsAvailable,
        ...usage === undefined ? {} : { usage },
      }
    }
    const pending = fetchSnapshot().finally(() => {
      if (this.inFlightQuota === pending) this.inFlightQuota = undefined
    })
    this.inFlightQuota = pending
    return await pending
  }

  onRateLimitsUpdated(listener: () => void): () => void {
    this.rateLimitListeners.add(listener)
    return () => { this.rateLimitListeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const conn = this.connection
    this.connection = undefined
    this.connecting = undefined
    if (conn !== undefined) {
      await this.closeConnection(conn, new LlmError('Codex app-server backend disposed', 'ABORTED'))
    }
  }

  private async ensureConnection(signal?: AbortSignal): Promise<LiveConnection> {
    if (this.disposed) {
      throw new LlmError('Codex app-server backend is disposed', 'ABORTED')
    }
    if (this.connection !== undefined && !this.connection.closed) {
      return this.connection
    }
    if (this.connecting !== undefined) {
      return this.connecting
    }
    const pending = this.openConnection(signal).finally(() => {
      if (this.connecting === pending) this.connecting = undefined
    })
    this.connecting = pending
    return pending
  }

  private async openConnection(signal?: AbortSignal): Promise<LiveConnection> {
    const subprocess = this.ctx.get('subprocess')
    if (subprocess === undefined) {
      throw new LlmError('Subprocess service is unavailable; cannot launch codex app-server', 'INVALID_CONFIG')
    }
    const child = subprocess.spawn({
      argv: buildCodexAppServerArgv(this.config.command, this.config.extraArgs),
      cwd: process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
    })
    const stdout = child.stdout
    const stdin = child.stdin
    if (stdout === undefined || stdin === undefined) {
      child.terminate()
      throw new LlmError('Codex app-server did not expose stdio pipes', 'TRANSPORT')
    }
    const transport = new JsonRpcLineTransport(stdout, stdin)
    const conn: LiveConnection = {
      child,
      transport,
      loadedThreads: new Set<string>(),
      stderrTail: [],
      closed: false,
    }
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const trimmed = text.trim()
      if (trimmed.length === 0) return
      conn.stderrTail.push(trimmed)
      if (conn.stderrTail.length > 20) conn.stderrTail.shift()
    })
    child.stderr?.on('error', (_stderrError: unknown) => {
      // Stderr is diagnostic only; protocol and exit signals own failure state.
    })
    stdin.on('error', (_stdinError: unknown) => {
      // Pipe write errors surface through pending request rejections and child.done.
    })

    transport.onNotification((method, params) => {
      this.handleNotification(method, params)
    })
    transport.onRequest((method, params) => this.handleServerRequest(method, params))
    transport.start()

    void child.done.then(
      (outcome) => {
        const detail = conn.stderrTail.length > 0 ? `: ${conn.stderrTail.slice(-3).join(' | ')}` : ''
        const error = new LlmError(
          `Codex app-server exited (code=${String(outcome.exitCode)}, signal=${String(outcome.signal)})${detail}`,
          'TRANSPORT',
        )
        this.handleConnectionLost(conn, error)
      },
      (error: unknown) => {
        this.handleConnectionLost(
          conn,
          error instanceof Error ? error : new LlmError(`Codex app-server process failed: ${String(error)}`, 'TRANSPORT'),
        )
      },
    )

    try {
      await transport.request('initialize', {
        clientInfo: {
          name: 'deepseek-harness',
          title: 'DeepSeek Harness',
          version: '0.3.0',
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      }, signal)
      transport.notify('initialized')
      await transport.flush()
    } catch (error: unknown) {
      await this.closeConnection(conn, new LlmError('Codex app-server initialize handshake failed', 'TRANSPORT', { cause: error }))
      throw error
    }

    this.connection = conn
    return conn
  }

  private handleNotification(method: string, params: JsonObject): void {
    if (method === 'account/rateLimits/updated' || method === 'account/updated') {
      for (const listener of [...this.rateLimitListeners]) listener()
      return
    }
    const threadId = threadIdOf(params)
    const event = translateCodexNotification(method, params)
    if (event.type === 'compacted' && threadId !== undefined) {
      const waiter = this.compactionWaiters.get(threadId)
      if (waiter !== undefined) {
        this.compactionWaiters.delete(threadId)
        waiter.resolve()
      }
    }
    if (threadId === undefined) return
    const channel = this.channels.get(threadId)
    if (channel === undefined) return
    if (event.type === 'error') {
      const failure = mapCodexTurnError({
        message: event.message,
        ...event.codexErrorInfo === undefined ? {} : { codexErrorInfo: event.codexErrorInfo },
      })
      channel.push({ type: 'error', message: failure.message, ...event.codexErrorInfo === undefined ? {} : { codexErrorInfo: event.codexErrorInfo } })
      return
    }
    channel.push(event)
  }

  private async handleServerRequest(method: string, params: JsonObject): Promise<unknown> {
    const threadId = threadIdOf(params)
    const channel = threadId === undefined ? undefined : this.channels.get(threadId)
    if (channel?.onServerRequest !== undefined) {
      return await channel.onServerRequest({ method, params })
    }
    return defaultFallbackServerResponse(method, params)
  }

  private handleConnectionLost(conn: LiveConnection, error: Error): void {
    if (conn.closed) return
    conn.closed = true
    conn.loadedThreads.clear()
    conn.transport.close()
    if (this.connection === conn) this.connection = undefined
    for (const [threadId, channel] of [...this.channels]) {
      this.channels.delete(threadId)
      channel.fail(error)
    }
    for (const [threadId, waiter] of [...this.compactionWaiters]) {
      this.compactionWaiters.delete(threadId)
      waiter.reject(error)
    }
  }

  private async closeConnection(conn: LiveConnection, reason: Error): Promise<void> {
    this.handleConnectionLost(conn, reason)
    try {
      conn.child.stdin?.end()
    } catch (_stdinClosed: unknown) {
      // Stdin may already be closed when the process exits first.
    }
    conn.child.terminate()
    try {
      await conn.child.waitForExit()
    } catch (_waitFailed: unknown) {
      // Termination already completed or escalated through the subprocess manager.
    }
    await conn.child.done.catch((_doneError: unknown) => {
      // Observed exit errors do not block disposal.
    })
  }
}

/**
 * Query models using a one-shot Codex app-server connection when no long-lived
 * backend is already registered on the context.
 * @param ctx - plugin context providing `subprocess`.
 * @param command - Codex executable name or path.
 * @param extraArgs - optional CLI flags before `app-server`.
 * @param timeoutMs - discovery timeout in milliseconds.
 * @returns discovered models from `model/list`.
 */
export async function listCodexModels(
  ctx: Context,
  command: string,
  extraArgs: readonly string[],
  timeoutMs: number,
): Promise<readonly CodexDiscoveredModel[]> {
  const existing = ctx.get(CODEX_APP_SERVER_BACKEND_KEY) ?? ctx.get('codexAgentLoop')?.backend
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(new Error('Codex model discovery timed out')) }, timeoutMs)
  try {
    if (existing !== undefined) {
      return await existing.listModels(controller.signal)
    }
    const temporary = new OfficialCodexAppServerBackend(ctx, {
      command,
      extraArgs: [...extraArgs],
      stallTimeoutMs: timeoutMs,
      disposeGraceMs: 2_000,
    })
    try {
      return await temporary.listModels(controller.signal)
    } finally {
      await temporary.dispose()
    }
  } finally {
    clearTimeout(timer)
  }
}
