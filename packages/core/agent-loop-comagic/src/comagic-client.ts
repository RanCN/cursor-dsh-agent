/**
 * Comagic CLI boundary: argv construction, NDJSON translation, and the
 * replaceable backend the loop drives through `ctx.subprocess`.
 *
 * @module @deepseek-ai/dsh-agent-loop-comagic/comagic-client
 */

import { Buffer } from 'node:buffer'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ResolvedComagicConfig } from './config.ts'

/** Disjoint token counts reported by one Comagic `step_finish`. */
export interface ComagicTokenUsage {
  /** Uncached input tokens. */
  inputTokens: number
  /** Output tokens, including reasoning. */
  outputTokens: number
  /** Input tokens served from the provider cache. */
  cacheReadTokens?: number
  /** Input tokens written to the provider cache. */
  cacheWriteTokens?: number
  /** Complete billed token count, when Comagic reports one. */
  totalTokens?: number
  /** Reasoning tokens, a subset of output. */
  reasoningTokens?: number
}

/** Stable raw events the loop consumes, independent of CLI JSON field names. */
export type ComagicRawEvent =
  | { readonly type: 'init'; readonly sessionId: string }
  | { readonly type: 'step-start' }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'tool'
    readonly callId: string
    readonly name: string
    readonly args: unknown
    readonly status: string
    readonly output?: unknown
    readonly error?: unknown
  }
  | { readonly type: 'usage'; readonly usage: ComagicTokenUsage }
  | { readonly type: 'step-finish'; readonly reason: string; readonly usage?: ComagicTokenUsage }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'ignored'; readonly cliType: string }

/** Parameters for one `comagic run` invocation. */
export interface ComagicRunParams {
  /** Prompt text for this DSH step. */
  readonly prompt: string
  /** Model id passed to `--model`. */
  readonly modelId: string
  /** Primary agent passed to `--agent`. */
  readonly agent: string
  /** Working directory passed to `--dir`. */
  readonly cwd: string
  /** Whether to pass `--auto`. */
  readonly autoApprove: boolean
  /** Existing Comagic session id; omission starts a new session. */
  readonly sessionId?: string
  /** Abort signal that terminates the child process. */
  readonly signal: AbortSignal
}

/** One in-flight Comagic CLI run. */
export interface ComagicRunHandle {
  /** Ordered CLI events translated into stable raw events. */
  stream(): AsyncIterable<ComagicRawEvent>
  /** Terminate the child process. */
  cancel(): Promise<void>
}

/**
 * Optional Context service key holding a replaceable {@link ComagicCliBackend}.
 * A composition may provide it (tests, alternate transports); otherwise the
 * loop constructs the official CLI adapter.
 */
export const COMAGIC_CLI_BACKEND_KEY = 'comagicCliBackend'

/** Optional Context service key holding a replaceable model-discovery function. */
export const COMAGIC_MODEL_DISCOVERY_KEY = 'comagicModelDiscovery'

/** Replaceable service returning models advertised by the local Comagic CLI. */
export interface ComagicModelDiscovery {
  /**
   * Fetch available Comagic model ids.
   * @returns model ids, one per advertised model.
   */
  listModels(): Promise<readonly string[]>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Replaceable Comagic CLI execution backend; absent in the default composition. */
    comagicCliBackend: ComagicCliBackend
    /** Replaceable `comagic models` implementation; absent in the default composition. */
    comagicModelDiscovery: ComagicModelDiscovery
  }
}

/** Replaceable lower-level Comagic execution behind the loop. */
export interface ComagicCliBackend {
  /**
   * Start one `comagic run`.
   * @param params - prompt, model, agent, directory, and optional session id.
   * @returns the cancellable run handle.
   */
  run(params: ComagicRunParams): Promise<ComagicRunHandle>
}

/** Raised when Comagic no longer knows a persisted session id. */
export class ComagicSessionMissingError extends HarnessError {
  /**
   * @param message - readable account naming the expired session.
   * @param options - optional cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'SESSION_MISSING', options)
    this.name = 'ComagicSessionMissingError'
  }
}

/**
 * Reject with a timeout error when one iteration produces no event in time.
 * @param pending - the in-flight iteration.
 * @param stallTimeoutMs - no-event bound; `0` disables the watchdog.
 * @param cancel - termination invoked when the watchdog fires.
 * @returns the iteration result.
 */
export function withStallTimeout<T>(
  pending: Promise<T>,
  stallTimeoutMs: number,
  cancel: () => Promise<void>,
): Promise<T> {
  if (stallTimeoutMs <= 0) return pending
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new LlmError(`Comagic run produced no event for ${String(stallTimeoutMs)} ms`, 'TIMEOUT'))
      void cancel().catch((error: unknown) => {
        // The stall watchdog already rejected the wait; a later terminate error cannot change that timeout.
        void error
      })
    }, stallTimeoutMs)
  })
  return Promise.race([pending, timeout]).finally(() => {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key]
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined
}

/**
 * Convert one Comagic `tokens` object into disjoint usage counters.
 * @param tokens - `step_finish.part.tokens`.
 * @returns usage, or undefined when the object has no numeric counters.
 */
export function parseComagicTokens(tokens: unknown): ComagicTokenUsage | undefined {
  if (!isPlainRecord(tokens)) return undefined
  const inputTokens = numberField(tokens, 'input')
  const outputTokens = numberField(tokens, 'output')
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cache = isPlainRecord(tokens.cache) ? tokens.cache : undefined
  const cacheReadTokens = cache === undefined ? undefined : numberField(cache, 'read')
  const cacheWriteTokens = cache === undefined ? undefined : numberField(cache, 'write')
  const totalTokens = numberField(tokens, 'total')
  const reasoningTokens = numberField(tokens, 'reasoning')
  return {
    inputTokens,
    outputTokens,
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...totalTokens === undefined ? {} : { totalTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

/**
 * Translate one parsed CLI JSON object into stable raw events.
 * @param value - one NDJSON object from `comagic run --format json`.
 * @returns zero or more raw events; unknown types become `ignored`.
 */
export function toRawEvents(value: unknown): ComagicRawEvent[] {
  if (!isPlainRecord(value)) return [{ type: 'ignored', cliType: 'non-object' }]
  const cliType = stringField(value, 'type') ?? 'unknown'
  const sessionId = stringField(value, 'sessionID')
  const part = isPlainRecord(value.part) ? value.part : undefined
  const events: ComagicRawEvent[] = []
  if (sessionId !== undefined && sessionId.length > 0) {
    events.push({ type: 'init', sessionId })
  }
  switch (cliType) {
    case 'step_start':
      events.push({ type: 'step-start' })
      return events
    case 'reasoning': {
      const text = part === undefined ? undefined : stringField(part, 'text')
      if (text !== undefined && text.length > 0) events.push({ type: 'thinking', text })
      return events
    }
    case 'text': {
      const text = part === undefined ? undefined : stringField(part, 'text')
      if (text !== undefined && text.length > 0) events.push({ type: 'text', text })
      return events
    }
    case 'tool_use': {
      if (part === undefined) {
        events.push({ type: 'ignored', cliType })
        return events
      }
      const state = isPlainRecord(part.state) ? part.state : undefined
      const callId = stringField(part, 'callID') ?? stringField(part, 'id') ?? 'tool'
      const name = stringField(part, 'tool') ?? 'tool'
      const status = state === undefined ? '' : (stringField(state, 'status') ?? '')
      events.push({
        type: 'tool',
        callId,
        name,
        args: state?.input ?? {},
        status,
        ...state?.output === undefined ? {} : { output: state.output },
        ...state?.error === undefined ? {} : { error: state.error },
      })
      return events
    }
    case 'step_finish': {
      const reason = part === undefined ? 'stop' : (stringField(part, 'reason') ?? 'stop')
      const usage = part === undefined ? undefined : parseComagicTokens(part.tokens)
      events.push({
        type: 'step-finish',
        reason,
        ...usage === undefined ? {} : { usage },
      })
      return events
    }
    case 'error': {
      const message = stringField(value, 'message')
        ?? (part === undefined ? undefined : stringField(part, 'message'))
        ?? 'Comagic run reported an error'
      events.push({ type: 'error', message })
      return events
    }
    default:
      events.push({ type: 'ignored', cliType })
      return events
  }
}

/**
 * Parse one stdout line. Empty lines are skipped; non-JSON lines fail the run.
 * @param line - one NDJSON line.
 * @returns raw events, or an empty list for a blank line.
 */
export function parseComagicLine(line: string): ComagicRawEvent[] {
  const trimmed = line.trim()
  if (trimmed.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    throw new LlmError(`Comagic run emitted a non-JSON line: ${trimmed.slice(0, 200)}`, 'TRANSPORT', { cause: error })
  }
  return toRawEvents(parsed)
}

/**
 * Build the argv for one `comagic run`.
 * @param command - resolved executable path.
 * @param params - prompt and run flags.
 * @returns argv with the executable first.
 */
export function buildComagicRunArgv(command: string, params: ComagicRunParams): string[] {
  const argv = [
    command,
    'run',
    '--format', 'json',
    '--thinking',
    '--dir', params.cwd,
    '--model', params.modelId,
    '--agent', params.agent,
  ]
  if (params.autoApprove) argv.push('--auto')
  if (params.sessionId !== undefined) argv.push('--session', params.sessionId)
  argv.push('--', params.prompt)
  return argv
}

async function collectText(stream: Readable | undefined, maxChars: number): Promise<string> {
  if (stream === undefined) return ''
  const chunks: string[] = []
  let size = 0
  for await (const chunk of stream) {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    if (size >= maxChars) continue
    const next = text.slice(0, maxChars - size)
    chunks.push(next)
    size += next.length
  }
  return chunks.join('')
}

function looksLikeMissingSession(stderr: string, sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  const lower = stderr.toLowerCase()
  return lower.includes('session') && (lower.includes('not found') || lower.includes('unknown') || lower.includes('missing'))
}

/** Production backend that launches the local Comagic CLI through `ctx.subprocess`. */
export class OfficialComagicCliBackend implements ComagicCliBackend {
  /**
   * @param ctx - context used to resolve `ctx.subprocess` at run time.
   * @param config - resolved loop configuration.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedComagicConfig,
  ) {}

  async run(params: ComagicRunParams): Promise<ComagicRunHandle> {
    const subprocess = this.requireSubprocess()
    let executable: string
    try {
      executable = await subprocess.resolveExecutable(this.config.command, undefined, params.signal)
    } catch (error: unknown) {
      throw new LlmError(
        `Comagic executable ${JSON.stringify(this.config.command)} was not found. Install the Comagic CLI and ensure it is on PATH.`,
        'INVALID_REQUEST',
        { cause: error },
      )
    }
    const handle = subprocess.spawn({
      argv: buildComagicRunArgv(executable, params),
      cwd: params.cwd,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      signal: params.signal,
    })
    return wrapHandle(handle, this.config.stallTimeoutMs, params.sessionId)
  }

  private requireSubprocess(): SubprocessRuntime {
    const subprocess = this.ctx.get('subprocess')
    if (subprocess === undefined) {
      throw new LlmError(
        'Comagic agent loop requires ctx.subprocess. Mount @deepseek-ai/dsh-subprocess-local.',
        'INVALID_CONFIG',
      )
    }
    return subprocess
  }
}

function wrapHandle(
  handle: SubprocessHandle,
  stallTimeoutMs: number,
  resumedSessionId: string | undefined,
): ComagicRunHandle {
  const cancel = async (): Promise<void> => {
    handle.terminate()
    await handle.waitForExit()
  }
  return {
    cancel,
    async *stream() {
      const stdout = handle.stdout
      if (stdout === undefined) {
        throw new LlmError('Comagic run stdout is not piped', 'TRANSPORT')
      }
      const stderrPromise = collectText(handle.stderr, 8_192)
      const lines = createInterface({ input: stdout, crlfDelay: Infinity })
      const iterator = lines[Symbol.asyncIterator]()
      let sawSession = false
      try {
        while (true) {
          const next = await withStallTimeout(iterator.next(), stallTimeoutMs, cancel)
          if (next.done === true) break
          for (const event of parseComagicLine(next.value)) {
            if (event.type === 'init') sawSession = true
            yield event
          }
        }
        const outcome = await handle.done
        const stderr = await stderrPromise
        if (outcome.exitCode !== 0) {
          if (looksLikeMissingSession(stderr, resumedSessionId)) {
            throw new ComagicSessionMissingError(
              `Comagic session ${resumedSessionId ?? ''} is unavailable: ${stderr.trim() || `exit ${String(outcome.exitCode)}`}`,
            )
          }
          const detail = stderr.trim().length > 0 ? stderr.trim() : `exit ${String(outcome.exitCode)}`
          throw new LlmError(`Comagic run failed: ${detail}`, 'TRANSPORT')
        }
        if (!sawSession) {
          throw new LlmError('Comagic run produced no sessionID', 'TRANSPORT')
        }
      } catch (error: unknown) {
        handle.terminate()
        try {
          await handle.waitForExit()
        } catch (waitError: unknown) {
          // The run already failed; a second wait error does not change the reported failure.
          void waitError
        }
        if (error instanceof LlmError || error instanceof ComagicSessionMissingError) throw error
        const message = error instanceof Error ? error.message : String(error)
        throw new LlmError(`Comagic run failed: ${message}`, 'TRANSPORT', { cause: error })
      } finally {
        lines.close()
      }
    },
  }
}

/**
 * Discover models from `comagic models`.
 * @param ctx - context providing `ctx.subprocess`.
 * @param command - Comagic executable name or path.
 * @param cwd - working directory for the discovery process.
 * @param graceMs - subprocess termination grace.
 * @returns model ids printed one per line.
 */
export async function listComagicModels(
  ctx: Context,
  command: string,
  cwd: string,
  graceMs: number,
): Promise<readonly string[]> {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) {
    throw new LlmError(
      'Comagic model catalog requires ctx.subprocess. Mount @deepseek-ai/dsh-subprocess-local.',
      'INVALID_CONFIG',
    )
  }
  const executable = await subprocess.resolveExecutable(command)
  const handle = subprocess.spawn({
    argv: [executable, 'models'],
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64 * 1024 },
      stderr: { maxBytes: 8 * 1024 },
    },
    graceMs,
  })
  const outcome = await handle.done
  const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
  const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
  if (outcome.exitCode !== 0) {
    throw new LlmError(
      `comagic models failed: ${stderr.trim() || `exit ${String(outcome.exitCode)}`}`,
      'TRANSPORT',
    )
  }
  return stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith(' '))
}
