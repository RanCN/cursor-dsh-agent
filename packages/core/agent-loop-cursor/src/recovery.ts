/**
 * Structured failure classification and in-turn recovery helpers for the Cursor
 * agent loop. Keeps recovery budgets, prompt diagnostics, and recent-work
 * summaries pure and testable without live SDK runs.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/recovery
 */

import { createUserMessage, LlmError, type LlmFailure, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Durable in-turn Cursor recovery notice. Readers preserve this message
     * without the producer; the kind attributes the notice and imposes no
     * extra validation, replay, or authority requirement.
     * @persistenceAttribution
     */
    'cursor-recovery': {
      readonly kind: 'cursor-recovery'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

/** High-level recovery routing bucket for one failed Cursor run. */
export type CursorFailureKind = 'transient' | 'resource-exhausted' | 'fatal'

/** Fact snapshot describing the most recent tool observation inside a failing run. */
export interface CursorLastToolSnapshot {
  /** Tool name as mirrored into the Session log (e.g. `mcp` or `read`). */
  readonly name: string
  /** Optional nested MCP tool name extracted from arguments (e.g. `chrome-devtools:take_screenshot`). */
  readonly detail?: string
  /** Raw byte size observed in the tool result (including stripped binary image payloads). */
  readonly resultBytes: number
}

/** Input to {@link createRecoveryNotice} describing why and how the loop recovered. */
export interface CursorRecoveryNoticeInput {
  /** Structured failure reported by the failed Cursor run. */
  readonly failure: LlmFailure
  /** Optional raw Cursor backend/SDK error code (e.g. `RESOURCE_EXHAUSTED`). */
  readonly rawErrorCode?: string
  /** Recovery mechanism that succeeded or is about to execute. */
  readonly strategy: 'summarize' | 'recreate'
  /** Most recent completed tool observation before the failure, when available. */
  readonly lastTool?: CursorLastToolSnapshot
}

const FATAL_CODES: ReadonlySet<string> = new Set([
  'ABORTED',
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'CLIENT_UPGRADE_REQUIRED',
  'CONTENT_REFUSED',
  'INVALID_CONFIG',
  'INVALID_CREDENTIAL',
  'INVALID_REQUEST',
  'MISSING_CREDENTIAL',
  'MODEL_UNSUPPORTED',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
])

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'STREAM_CLOSED',
  'TIMEOUT',
  'TRANSPORT',
])

const RESOURCE_EXHAUSTED_CODES: ReadonlySet<string> = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
])

const LARGE_TOOL_RESULT_THRESHOLD_BYTES = 64 * 1024

/**
 * Extract an uppercase machine token from a Cursor error code string like `[RESOURCE_EXHAUSTED] ...`.
 * @param rawCode - raw error code string from Cursor SDK, if present.
 * @returns uppercase token, or `undefined` when absent or blank.
 */
export function normalizeCursorErrorToken(rawCode: string | undefined): string | undefined {
  if (rawCode === undefined) return undefined
  const bracketed = /\[([A-Za-z0-9_]+)\]/.exec(rawCode)
  const candidate = bracketed?.[1] ?? rawCode.trim().split(/\s+/, 1)[0]
  if (candidate === undefined || candidate.length === 0) return undefined
  return candidate.toUpperCase()
}

/**
 * Map a Cursor `status: 'ERROR'` raw code to a canonical DSH `LlmFailure.code`.
 * Defaults to `TRANSPORT` when Cursor provides no machine code.
 *
 * @param rawErrorCode - raw code reported on `run.error?.code`, if any.
 * @returns canonical DSH failure code.
 */
export function mapCursorStatusErrorCode(rawErrorCode: string | undefined): string {
  const token = normalizeCursorErrorToken(rawErrorCode)
  if (token === undefined) return 'TRANSPORT'
  switch (token) {
    case 'RESOURCE_EXHAUSTED':
    case 'OPENAI_RATE_LIMIT_EXCEEDED':
    case 'GENERIC_RATE_LIMIT_EXCEEDED':
    case 'GPT_4_VISION_PREVIEW_RATE_LIMIT':
    case 'RATE_LIMIT':
      return 'RATE_LIMIT'
    case 'MAX_TOKENS':
    case 'CONTEXT_LENGTH':
    case 'CONTEXT_WINDOW_EXCEEDED':
      return 'CONTEXT_WINDOW_EXCEEDED'
    case 'FREE_USER_USAGE_LIMIT':
    case 'PRO_USER_USAGE_LIMIT':
    case 'QUOTA':
      return 'QUOTA'
    case 'AUTH_TOKEN_NOT_FOUND':
    case 'AUTH_TOKEN_EXPIRED':
    case 'UNAUTHENTICATED':
    case 'AUTH':
      return 'AUTH'
    case 'INVALID_ARGUMENT':
    case 'INVALID_REQUEST':
      return 'INVALID_REQUEST'
    case 'DEADLINE_EXCEEDED':
    case 'EXPIRED':
    case 'TIMEOUT':
      return 'TIMEOUT'
    default:
      return 'TRANSPORT'
  }
}

/**
 * Classify a Cursor run failure into `transient`, `resource-exhausted`, or `fatal`.
 *
 * @param failure - structured DSH failure from the mapper or SDK boundary.
 * @param rawErrorCode - optional raw Cursor backend code (`run.error?.code`).
 * @param lastTool - optional most recent tool observation before failure.
 * @returns routing bucket for the loop's recovery policy.
 */
export function classifyCursorFailure(
  failure: LlmFailure,
  rawErrorCode?: string,
  lastTool?: CursorLastToolSnapshot,
): CursorFailureKind {
  if (FATAL_CODES.has(failure.code)) return 'fatal'
  const token = normalizeCursorErrorToken(rawErrorCode)
  if (token === 'AUTH_TOKEN_NOT_FOUND' || token === 'AUTH_TOKEN_EXPIRED' || token === 'UNAUTHENTICATED' || token === 'INVALID_ARGUMENT') {
    return 'fatal'
  }
  if (token === 'FREE_USER_USAGE_LIMIT' || token === 'PRO_USER_USAGE_LIMIT' || failure.code === 'QUOTA') {
    return 'fatal'
  }
  if (
    token === 'RESOURCE_EXHAUSTED'
    || token === 'MAX_TOKENS'
    || token === 'CONTEXT_LENGTH'
    || token === 'CONTEXT_WINDOW_EXCEEDED'
    || RESOURCE_EXHAUSTED_CODES.has(failure.code)
  ) {
    return 'resource-exhausted'
  }
  if (
    lastTool !== undefined
    && lastTool.resultBytes >= LARGE_TOOL_RESULT_THRESHOLD_BYTES
    && TRANSIENT_CODES.has(failure.code)
  ) {
    return 'resource-exhausted'
  }
  if (TRANSIENT_CODES.has(failure.code)) return 'transient'
  return 'fatal'
}

/**
 * Format a concise model-facing continuation notice explaining why the previous
 * Cursor run was recovered and what action not to repeat.
 *
 * @param input - failure facts, recovery strategy, and optional last tool metadata.
 * @returns durable notice message logged to the Session before resuming.
 */
export function createRecoveryNotice(input: CursorRecoveryNoticeInput): UserMessage {
  const { failure, rawErrorCode, strategy, lastTool } = input
  const codeTag = normalizeCursorErrorToken(rawErrorCode) ?? failure.code
  const toolNote = lastTool === undefined
    ? ''
    : ` right after tool \`${lastTool.detail ?? lastTool.name}\` (result ~${String(Math.max(1, Math.round(lastTool.resultBytes / 1024)))} KB)`
  const summary = strategy === 'summarize'
    ? `Recovered from Cursor ${codeTag} by compacting context${toolNote}.`
    : `Recovered from Cursor ${codeTag} by starting a clean agent context${toolNote}.`

  const guidanceLines = [
    '[DSH Automatic Recovery Notice]',
    `The previous Cursor run was interrupted by \`${codeTag}\`${toolNote} (${failure.message}).`,
    strategy === 'summarize'
      ? 'The conversation context was automatically summarized to free capacity.'
      : 'The previous agent checkpoint could not be resumed safely, so this session was automatically switched to a clean agent with your prior history and recent tool actions.',
    'Do NOT repeat large inline screenshots or oversized tool outputs. If you need visual inspection, save screenshots via `filePath`, capture a smaller element, or inspect state with `take_snapshot` / `evaluate_script`.',
    'Verify current workspace/file state if needed and continue completing the user request from where you left off.',
  ]

  return createUserMessage({
    content: [{ type: 'text', text: guidanceLines.join('\n') }],
    source: {
      kind: 'cursor-recovery',
      form: 'notice',
      summary,
    },
  })
}

/**
 * Extract a compact label for a tool call recorded in the Session log.
 * @param name - mirrored tool name.
 * @param argsJson - JSON text of the tool arguments.
 * @returns compact human-readable label such as `chrome-devtools:take_screenshot` or `edit(path)`.
 */
export function describeToolCall(name: string, argsJson: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(argsJson)
  } catch (_malformedArgs: unknown) {
    // Malformed tool argument JSON still falls back to the bare tool name.
    return name
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    if (name === 'mcp' && typeof record.providerIdentifier === 'string' && typeof record.toolName === 'string') {
      return `${record.providerIdentifier}:${record.toolName}`
    }
    if (typeof record.path === 'string' && record.path.length > 0) {
      return `${name}(${record.path})`
    }
    if (typeof record.command === 'string' && record.command.length > 0) {
      const snippet = record.command.length > 60 ? `${record.command.slice(0, 60)}...` : record.command
      return `${name}(${snippet})`
    }
  }
  return name
}

/**
 * Summarize the most recent tool calls in the Session history so a recreated
 * Cursor agent retains visibility into edits and checks already performed.
 *
 * @param session - durable Session whose derived messages supply recent tool calls.
 * @param maxChars - maximum character length for the returned summary block.
 * @returns formatted tool summary, or `undefined` when no tool calls exist or budget is zero.
 */
export function buildRecentToolSummary(session: Session, maxChars: number): string | undefined {
  if (maxChars <= 0) return undefined
  const entries: string[] = []
  for (const message of session.deriveMessages()) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'tool-call') continue
      entries.push(`- ${describeToolCall(block.name, block.arguments)}`)
    }
  }
  if (entries.length === 0) return undefined
  const recent = entries.slice(-25)
  const joined = recent.join('\n')
  const clipped = joined.length <= maxChars ? joined : joined.slice(joined.length - maxChars)
  return [
    'Recent completed tool actions in this session (most recent last):',
    clipped,
  ].join('\n')
}

/** Normalize an `AbortSignal.reason` into an Error instance for Promise rejection. */
function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new LlmError('Cursor recovery delay aborted', 'ABORTED', { cause: signal.reason })
}

/**
 * Wait `ms` milliseconds while honoring cancellation on `signal`.
 *
 * @param ms - delay in milliseconds; non-positive values resolve immediately.
 * @param signal - cancellation signal that rejects on abort.
 */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReasonError(signal))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReasonError(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
