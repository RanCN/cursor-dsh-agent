/**
 * Structured error classification and recovery helpers for Codex app-server
 * turns. Translates Codex `codexErrorInfo` payloads into canonical DSH
 * `LlmFailure` codes and decides whether one failed turn should retry,
 * compact its thread in place, or fail immediately.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/recovery
 */

import { createUserMessage, errorChain, LlmError, type LlmFailure, type UserMessage } from '@deepseek-ai/dsh-llm'
import { JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Durable in-turn Codex recovery notice. Readers preserve this message
     * without the producer; the kind attributes the notice and imposes no
     * extra validation, replay, or authority requirement.
     * @persistenceAttribution
     */
    'codex-recovery': {
      readonly kind: 'codex-recovery'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

/** High-level recovery routing bucket for one failed Codex turn. */
export type CodexFailureKind = 'transient' | 'context-window' | 'fatal'

/** Normalized Codex turn error payload from `turn/completed`. */
export interface CodexTurnErrorPayload {
  /** Human-readable error message from Codex. */
  readonly message: string
  /** Optional machine error tag or structured object from `turn.error.codexErrorInfo`. */
  readonly codexErrorInfo?: unknown
}

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'EMPTY_RESPONSE',
  'SERVER',
  'STREAM_CLOSED',
  'TIMEOUT',
  'TRANSPORT',
])

const CONTEXT_WINDOW_CODES: ReadonlySet<string> = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numericHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined
}

/**
 * Translate a Codex `turn.error` object into a canonical DSH {@link LlmFailure}.
 * @param payload - structured error payload from `turn/completed` or `error` notification.
 * @returns canonical DSH failure record.
 */
export function mapCodexTurnError(payload: CodexTurnErrorPayload): LlmFailure {
  const message = payload.message.trim().length > 0 ? payload.message : 'Codex turn failed'
  const info = payload.codexErrorInfo
  if (typeof info === 'string') {
    switch (info) {
      case 'contextWindowExceeded':
        return { message, code: 'CONTEXT_WINDOW_EXCEEDED' }
      case 'sessionBudgetExceeded':
      case 'usageLimitExceeded':
        return { message, code: 'RATE_LIMIT' }
      case 'serverOverloaded':
      case 'internalServerError':
        return { message, code: 'SERVER' }
      case 'unauthorized':
        return { message, code: 'AUTH' }
      case 'cyberPolicy':
      case 'misalignmentPolicyViolation':
        return { message, code: 'CONTENT_REFUSED' }
      case 'sandboxError':
        return { message, code: 'ACCESS_DENIED' }
      case 'badRequest':
      case 'threadRollbackFailed':
        return { message, code: 'INVALID_REQUEST' }
      default:
        return { message, code: 'UNKNOWN' }
    }
  }
  if (isPlainRecord(info)) {
    const keys = Object.keys(info)
    const category = keys.length === 1 ? keys[0] : undefined
    const detail = category !== undefined && isPlainRecord(info[category]) ? info[category] : undefined
    switch (category) {
      case 'httpConnectionFailed':
      case 'responseStreamConnectionFailed':
      case 'responseStreamDisconnected':
      case 'responseTooManyFailedAttempts': {
        const status = detail === undefined ? undefined : numericHttpStatus(detail.httpStatusCode)
        return status === undefined
          ? { message, code: 'TRANSPORT' }
          : { message: `${message} (HTTP ${String(status)})`, code: 'TRANSPORT' }
      }
      case 'activeTurnNotSteerable':
        return { message, code: 'INVALID_REQUEST' }
      default:
        return { message, code: 'UNKNOWN' }
    }
  }
  return { message, code: 'UNKNOWN' }
}

/**
 * Classify a failure into its in-turn recovery bucket.
 * @param failure - structured DSH failure record.
 * @returns `'context-window'` for compactable overflow, `'transient'` for retryable faults, or `'fatal'`.
 */
export function classifyCodexFailure(failure: LlmFailure): CodexFailureKind {
  if (CONTEXT_WINDOW_CODES.has(failure.code)) return 'context-window'
  if (TRANSIENT_CODES.has(failure.code)) return 'transient'
  return 'fatal'
}

/**
 * Convert an arbitrary thrown value into a structured {@link LlmFailure}.
 * @param error - thrown value from transport, RPC, or driver logic.
 * @returns canonical DSH failure record.
 */
export function failureOfError(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  if (error instanceof JsonRpcResponseError) {
    const message = error.message || 'Codex app-server request failed'
    if (/unauthorized|auth|login|token/i.test(message)) {
      return { message, code: 'AUTH' }
    }
    if (/context.*(window|length)|too many tokens/i.test(message)) {
      return { message, code: 'CONTEXT_WINDOW_EXCEEDED' }
    }
    return { message, code: 'INVALID_REQUEST' }
  }
  return { message: errorChain(error), code: 'UNKNOWN' }
}

/**
 * Detect whether an app-server error means a previously bound thread no longer
 * exists on disk and must be recreated.
 * @param error - rejected error from `thread/resume`.
 * @returns true when the error reports a missing or unrecoverable thread.
 */
export function isCodexThreadMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /thread.*not\s*found|unknown\s+thread|rollout.*not\s*found|no\s+such\s+thread|missing\s+thread|enoent/i.test(message)
}

/**
 * Detect whether a `turn/steer` rejection means the target turn can no longer
 * accept steering input and the caller should fall back to ordinary queuing.
 * @param error - rejected error from `turn/steer`.
 * @returns true when the active turn is not steerable.
 */
export function isTurnNotSteerableError(error: unknown): boolean {
  if (error instanceof JsonRpcResponseError) {
    if (isPlainRecord(error.data) && 'activeTurnNotSteerable' in error.data) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /not\s*steerable|activeTurnNotSteerable|expectedTurnId|turn.*completed|no\s+active\s+turn/i.test(message)
}

/**
 * Build a durable model-facing continuation notice after `codex exec` exits with `SIGKILL`.
 * @param attempt - 1-based continuation attempt index.
 * @param maxAttempts - configured maximum continuation count.
 * @param failure - structured failure describing the interrupted `codex exec` exit.
 * @returns durable notice message appended to the Session before resuming the bound thread.
 */
export function createExecSigkillContinuationNotice(
  attempt: number,
  maxAttempts: number,
  failure: LlmFailure,
): UserMessage {
  const summary = `Codex exec exited with SIGKILL; automatically continuing (${String(attempt)}/${String(maxAttempts)}).`
  const lines = [
    '[DSH Automatic Recovery Notice]',
    `The previous \`codex exec\` process was terminated unexpectedly by \`SIGKILL\` (${failure.message}).`,
    'Check the current workspace, file, and command state first so you do not blindly repeat side-effecting actions that already completed, then continue finishing the user request from where you left off.',
  ]
  return createUserMessage({
    content: [{ type: 'text', text: lines.join('\n') }],
    source: {
      kind: 'codex-recovery',
      form: 'notice',
      summary,
    },
  })
}

function toAbortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

/**
 * Sleep for `ms` milliseconds, rejecting immediately if `signal` aborts.
 * @param ms - non-negative delay in milliseconds.
 * @param signal - cancellation signal.
 */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted()
    return Promise.resolve()
  }
  if (signal.aborted) return Promise.reject(toAbortError(signal.reason))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(toAbortError(signal.reason))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
