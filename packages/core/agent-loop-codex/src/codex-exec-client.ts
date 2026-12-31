/**
 * Per-turn Codex CLI boundary: spawns `codex exec --json` (and
 * `codex exec resume <threadId> --json`) through `ctx.subprocess` for one
 * turn at a time with no long-lived background daemon, translates JSONL
 * events into {@link CodexRawEvent}s, and reuses the shared mapper and loop.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/codex-exec-client
 */

import type { Buffer } from 'node:buffer'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import {
  CodexThreadMissingError,
  isPlainRecord,
  numberField,
  stringField,
  type CodexAppServerBackend,
  type CodexDiscoveredModel,
  type CodexRawEvent,
  type CodexThreadParams,
  type CodexTokenUsage,
  type CodexTurnHandle,
  type CodexTurnParams,
  type CodexUserInput,
  type JsonObject,
} from './codex-client.ts'
import type {
  CodexPermissionMode,
  CodexReasoningSummary,
  CodexSandboxMode,
  ResolvedCodexConfig,
} from './config.ts'
import { isCodexThreadMissingError } from './recovery.ts'

/** Sentinel thread id returned before a fresh `codex exec --json` run emits `thread.started`. */
export const PENDING_EXEC_THREAD_ID = '__codex_exec_pending__'

/** Transport error raised when `codex exec` terminates via an OS signal before emitting a terminal event. */
export class CodexExecSignalError extends LlmError {
  /** OS signal that terminated the `codex exec` subprocess (for example, `'SIGKILL'`). */
  readonly exitSignal: string

  /**
   * @param message - diagnostic exit message.
   * @param exitSignal - signal name reported by the subprocess exit outcome.
   */
  constructor(message: string, exitSignal: string) {
    super(message, 'TRANSPORT')
    this.name = 'CodexExecSignalError'
    this.exitSignal = exitSignal
  }
}

/**
 * Detect whether an error represents an unexpected `SIGKILL` exit from `codex exec`.
 * @param error - thrown value from a `codex exec` turn attempt.
 * @returns true when the error is a {@link CodexExecSignalError} with `exitSignal === 'SIGKILL'`.
 */
export function isCodexExecSigkillError(error: unknown): error is CodexExecSignalError {
  return error instanceof CodexExecSignalError && error.exitSignal === 'SIGKILL'
}

/** Arguments required to build one `codex exec --json` or `codex exec resume --json` argv. */
export interface CodexExecArgvParams {
  /** Codex executable name or path. */
  readonly command: string
  /** Optional CLI flags inserted before `exec`. */
  readonly extraArgs: readonly string[]
  /** Existing Codex thread id to resume, or undefined / pending sentinel for a new thread. */
  readonly threadId?: string
  /** Working directory for the turn (passed via `-C` on fresh runs). */
  readonly cwd: string
  /** Model id passed via `-m`. */
  readonly model: string
  /** Optional reasoning effort override passed via `-c model_reasoning_effort=...`. */
  readonly effort?: string
  /** Reasoning summary mode. */
  readonly summary: CodexReasoningSummary
  /** Permission and approval routing policy. */
  readonly permissionMode: CodexPermissionMode
  /** Sandbox mode used under `on-request` and `never`. */
  readonly sandbox: CodexSandboxMode
  /** Optional service tier override. */
  readonly serviceTier?: string
  /** Local image paths passed via repeated `-i <path>`. */
  readonly imagePaths: readonly string[]
}

/**
 * Extract the combined prompt text and ordered local image paths from Codex user inputs.
 * @param inputs - ordered user inputs for one turn.
 * @returns prompt text sent on stdin and image file paths passed via `-i`.
 */
export function extractCodexExecInputs(inputs: readonly CodexUserInput[]): {
  readonly prompt: string
  readonly imagePaths: readonly string[]
} {
  const textParts: string[] = []
  const imagePaths: string[] = []
  for (const item of inputs) {
    if (item.type === 'text') {
      if (item.text.trim().length > 0) textParts.push(item.text)
    } else if (item.type === 'localImage') {
      if (item.path.length > 0) imagePaths.push(item.path)
    }
  }
  return {
    prompt: textParts.join('\n\n'),
    imagePaths,
  }
}

/**
 * Build the argv for one per-turn `codex exec --json` or `codex exec resume --json` invocation.
 * Prompt text is read from stdin (`-`) so long prompts avoid OS argv limits.
 * @param params - CLI executable, thread id, model, sandbox, and image arguments.
 * @returns argv with executable first.
 */
export function buildCodexExecArgv(params: CodexExecArgvParams): string[] {
  const isResume = params.threadId !== undefined
    && params.threadId.length > 0
    && params.threadId !== PENDING_EXEC_THREAD_ID
  const argv: string[] = [params.command, ...params.extraArgs, 'exec']
  if (isResume) {
    argv.push('resume')
  }
  argv.push('--json', '--skip-git-repo-check')
  if (!isResume) {
    argv.push('-C', params.cwd)
  }
  argv.push('-m', params.model)
  if (params.effort !== undefined && params.effort.length > 0) {
    argv.push('-c', `model_reasoning_effort=${params.effort}`)
  }
  if (params.summary !== 'auto') {
    argv.push('-c', `model_reasoning_summary=${params.summary}`)
  }
  if (params.serviceTier !== undefined && params.serviceTier.length > 0) {
    argv.push('-c', `service_tier=${params.serviceTier}`)
  }
  appendPermissionFlags(argv, isResume, params.permissionMode, params.sandbox)
  for (const imagePath of params.imagePaths) {
    argv.push('-i', imagePath)
  }
  if (isResume) {
    argv.push(params.threadId as string, '-')
  } else {
    argv.push('-')
  }
  return argv
}

function appendPermissionFlags(
  argv: string[],
  isResume: boolean,
  permissionMode: CodexPermissionMode,
  sandbox: CodexSandboxMode,
): void {
  if (permissionMode === 'dangerously-bypass-approvals-and-sandbox') {
    argv.push('--dangerously-bypass-approvals-and-sandbox')
    return
  }
  if (!isResume) {
    if (permissionMode === 'approve-for-me') {
      argv.push('--approve-for-me')
      return
    }
    argv.push('-s', sandbox)
    if (permissionMode === 'never') {
      argv.push('-c', 'approval_policy=never')
    } else {
      argv.push('-c', 'approval_policy=on-request')
    }
    return
  }
  if (permissionMode === 'approve-for-me') {
    argv.push(
      '-c', 'approval_policy=on-request',
      '-c', 'approvals_reviewer=auto_review',
      '-c', 'sandbox_mode=workspace-write',
    )
    return
  }
  argv.push('-c', `sandbox_mode=${sandbox}`)
  if (permissionMode === 'never') {
    argv.push('-c', 'approval_policy=never')
  } else {
    argv.push('-c', 'approval_policy=on-request')
  }
}

/** Parse snake_case usage counters from a `codex exec --json` `turn.completed` frame. */
function parseExecUsage(raw: unknown): CodexTokenUsage | undefined {
  if (!isPlainRecord(raw)) return undefined
  const inputTokens = numberField(raw, 'input_tokens') ?? numberField(raw, 'inputTokens')
  const outputTokens = numberField(raw, 'output_tokens') ?? numberField(raw, 'outputTokens')
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheReadTokens = numberField(raw, 'cached_input_tokens') ?? numberField(raw, 'cachedInputTokens')
  const cacheWriteTokens = numberField(raw, 'cache_write_input_tokens') ?? numberField(raw, 'cacheWriteInputTokens')
  const reasoningTokens = numberField(raw, 'reasoning_output_tokens') ?? numberField(raw, 'reasoningOutputTokens')
  const totalTokens = numberField(raw, 'total_tokens') ?? numberField(raw, 'totalTokens') ?? (inputTokens + outputTokens)
  return {
    inputTokens,
    outputTokens,
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...totalTokens === undefined ? {} : { totalTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

/** Normalize one `codex exec --json` snake_case item into the camelCase format consumed by {@link CodexEventMapper}. */
function normalizeExecItem(item: JsonObject): JsonObject | undefined {
  const rawType = stringField(item, 'type')
  const id = stringField(item, 'id')
  if (rawType === undefined || id === undefined) return undefined
  switch (rawType) {
    case 'agent_message':
    case 'agentMessage':
      return {
        type: 'agentMessage',
        id,
        text: stringField(item, 'text') ?? '',
      }
    case 'command_execution':
    case 'commandExecution': {
      const aggregated = stringField(item, 'aggregated_output') ?? stringField(item, 'aggregatedOutput')
      const exitCode = numberField(item, 'exit_code') ?? numberField(item, 'exitCode')
      const cwd = stringField(item, 'cwd')
      const status = stringField(item, 'status')
      const commandActions = item.command_actions ?? item.commandActions
      return {
        type: 'commandExecution',
        id,
        command: stringField(item, 'command') ?? '',
        ...aggregated === undefined ? {} : { aggregatedOutput: aggregated },
        ...exitCode === undefined ? {} : { exitCode },
        ...cwd === undefined ? {} : { cwd },
        ...status === undefined ? {} : { status },
        ...commandActions === undefined ? {} : { commandActions },
      }
    }
    case 'file_change':
    case 'fileChange': {
      const status = stringField(item, 'status')
      return {
        type: 'fileChange',
        id,
        ...status === undefined ? {} : { status },
        changes: Array.isArray(item.changes) ? item.changes : [],
      }
    }
    case 'mcp_tool_call':
    case 'mcpToolCall': {
      const status = stringField(item, 'status')
      return {
        type: 'mcpToolCall',
        id,
        server: stringField(item, 'server') ?? 'mcp',
        tool: stringField(item, 'tool') ?? 'tool',
        ...item.arguments === undefined ? {} : { arguments: item.arguments },
        ...item.result === undefined ? {} : { result: item.result },
        ...item.error === undefined ? {} : { error: item.error },
        ...status === undefined ? {} : { status },
      }
    }
    case 'web_search':
    case 'webSearch':
      return {
        type: 'webSearch',
        id,
        query: stringField(item, 'query') ?? '',
        ...item.action === undefined ? {} : { action: item.action },
      }
    case 'image_view':
    case 'imageView':
      return {
        type: 'imageView',
        id,
        path: stringField(item, 'path') ?? '',
      }
    case 'collab_agent_tool_call':
    case 'collabAgentToolCall': {
      const status = stringField(item, 'status')
      const reasoningEffort = stringField(item, 'reasoning_effort') ?? stringField(item, 'reasoningEffort')
      const agentsStates = item.agents_states ?? item.agentsStates
      return {
        type: 'collabAgentToolCall',
        id,
        tool: stringField(item, 'tool') ?? 'collab',
        ...item.prompt === undefined ? {} : { prompt: item.prompt },
        ...item.model === undefined ? {} : { model: item.model },
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
        ...status === undefined ? {} : { status },
        ...agentsStates === undefined ? {} : { agentsStates },
      }
    }
    case 'plan':
      return {
        type: 'plan',
        id,
        text: stringField(item, 'text') ?? '',
      }
    default:
      return undefined
  }
}

/**
 * Translate one parsed `codex exec --json` JSONL frame into zero or more {@link CodexRawEvent}s.
 * @param frame - parsed JSON object from one stdout line.
 * @returns ordered raw events consumed by {@link CodexEventMapper}.
 */
export function translateCodexExecEvent(frame: JsonObject): readonly CodexRawEvent[] {
  const eventType = stringField(frame, 'type')
  if (eventType === undefined) return []
  switch (eventType) {
    case 'thread.started': {
      const threadId = stringField(frame, 'thread_id') ?? stringField(frame, 'threadId')
      return threadId !== undefined && threadId.length > 0
        ? [{ type: 'thread-started', threadId }]
        : []
    }
    case 'turn.started': {
      const turnId = stringField(frame, 'turn_id') ?? stringField(frame, 'turnId') ?? 'exec-turn'
      return [{ type: 'turn-started', turnId }]
    }
    case 'item.started': {
      const item = isPlainRecord(frame.item) ? frame.item : undefined
      if (item === undefined) return []
      const normalized = normalizeExecItem(item)
      return normalized === undefined
        ? [{ type: 'ignored', method: `item.started:${stringField(item, 'type') ?? 'unknown'}` }]
        : [{ type: 'item-started', item: normalized }]
    }
    case 'item.updated': {
      const item = isPlainRecord(frame.item) ? frame.item : undefined
      if (item === undefined) return []
      const itemType = stringField(item, 'type')
      if (itemType === 'command_execution' || itemType === 'commandExecution') {
        const normalized = normalizeExecItem(item)
        return normalized === undefined ? [] : [{ type: 'item-started', item: normalized }]
      }
      return [{ type: 'ignored', method: `item.updated:${itemType ?? 'unknown'}` }]
    }
    case 'item.completed': {
      const item = isPlainRecord(frame.item) ? frame.item : undefined
      if (item === undefined) return []
      const itemType = stringField(item, 'type')
      if (itemType === 'reasoning') {
        const itemId = stringField(item, 'id') ?? 'reasoning'
        const text = stringField(item, 'text') ?? ''
        return text.length > 0 ? [{ type: 'reasoning-text-delta', itemId, text }] : []
      }
      if (itemType === 'error') {
        const message = stringField(item, 'message') ?? 'Codex exec reported an item error'
        return [{ type: 'error', message }]
      }
      const normalized = normalizeExecItem(item)
      return normalized === undefined
        ? [{ type: 'ignored', method: `item.completed:${itemType ?? 'unknown'}` }]
        : [{ type: 'item-completed', item: normalized }]
    }
    case 'turn.completed': {
      const events: CodexRawEvent[] = []
      const usage = parseExecUsage(frame.usage)
      if (usage !== undefined) events.push({ type: 'usage', usage })
      events.push({ type: 'turn-completed', status: 'completed' })
      return events
    }
    case 'turn.failed': {
      const rawError = isPlainRecord(frame.error) ? frame.error : undefined
      const message = (rawError === undefined ? undefined : stringField(rawError, 'message'))
        ?? stringField(frame, 'message')
        ?? 'Codex exec turn failed'
      return [{
        type: 'turn-completed',
        status: 'failed',
        error: {
          message,
          ...rawError?.codexErrorInfo === undefined ? {} : { codexErrorInfo: rawError.codexErrorInfo },
        },
      }]
    }
    case 'error': {
      const rawError = isPlainRecord(frame.error) ? frame.error : frame
      const message = stringField(rawError, 'message') ?? 'Codex exec reported an error'
      return [{
        type: 'error',
        message,
        ...rawError.codexErrorInfo === undefined ? {} : { codexErrorInfo: rawError.codexErrorInfo },
      }]
    }
    default:
      return [{ type: 'ignored', method: eventType }]
  }
}

/**
 * Per-turn Codex backend spawning `codex exec --json` / `codex exec resume --json`
 * through `ctx.subprocess`. Leaves no idle background process between turns.
 */
export class OfficialCodexExecBackend implements CodexAppServerBackend {
  private readonly activeChildren = new Set<SubprocessHandle>()
  private disposed = false
  private turnSeq = 0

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

  startThread(_params: CodexThreadParams, signal: AbortSignal): Promise<string> {
    if (this.disposed) return Promise.reject(new LlmError('Codex exec backend is disposed', 'ABORTED'))
    if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    return Promise.resolve(PENDING_EXEC_THREAD_ID)
  }

  resumeThread(_threadId: string, _params: CodexThreadParams, signal: AbortSignal): Promise<void> {
    if (this.disposed) return Promise.reject(new LlmError('Codex exec backend is disposed', 'ABORTED'))
    if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    return Promise.resolve()
  }

  startTurn(params: CodexTurnParams): Promise<CodexTurnHandle> {
    if (this.disposed) {
      return Promise.reject(new LlmError('Codex exec backend is disposed', 'ABORTED'))
    }
    const subprocess = this.ctx.get('subprocess')
    if (subprocess === undefined) {
      return Promise.reject(new LlmError('Subprocess service is unavailable; cannot launch codex exec', 'INVALID_CONFIG'))
    }
    const { prompt, imagePaths } = extractCodexExecInputs(params.input)
    const isResume = params.threadId.length > 0 && params.threadId !== PENDING_EXEC_THREAD_ID
    const argv = buildCodexExecArgv({
      command: this.config.command,
      extraArgs: this.config.extraArgs,
      ...isResume ? { threadId: params.threadId } : {},
      cwd: params.cwd,
      model: params.model,
      ...params.effort === undefined ? {} : { effort: params.effort },
      summary: params.summary,
      permissionMode: params.permissionMode,
      sandbox: params.sandbox,
      ...params.serviceTier === undefined ? {} : { serviceTier: params.serviceTier },
      imagePaths,
    })

    const child = subprocess.spawn({
      argv,
      cwd: params.cwd,
      stdio: {
        stdin: { data: prompt },
        stdout: 'pipe',
        stderr: 'pipe',
      },
      graceMs: this.config.disposeGraceMs,
      signal: params.signal,
    })
    const stdout = child.stdout
    if (stdout === undefined) {
      child.terminate()
      return Promise.reject(new LlmError('Codex exec subprocess did not expose stdout', 'TRANSPORT'))
    }

    this.activeChildren.add(child)
    const stderrTail: string[] = []
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const trimmed = text.trim()
      if (trimmed.length === 0) return
      stderrTail.push(trimmed)
      if (stderrTail.length > 20) stderrTail.shift()
    })
    child.stderr?.on('error', (_stderrError: unknown) => {
      // Stderr is diagnostic only; protocol lines and exit outcome govern turn status.
    })

    const turnId = `exec-turn-${String(++this.turnSeq)}`
    const stallTimeoutMs = this.config.stallTimeoutMs
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let stalledError: Error | undefined
    let stallPaused = 0

    const clearStall = (): void => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
    }
    const armStall = (): void => {
      clearStall()
      if (stallTimeoutMs <= 0 || stallPaused > 0) return
      stallTimer = setTimeout(() => {
        stalledError = new LlmError(`Codex exec produced no event for ${String(stallTimeoutMs)} ms`, 'TIMEOUT')
        child.terminate()
      }, stallTimeoutMs)
    }

    const activeChildren = this.activeChildren
    const stream = async function* (): AsyncIterable<CodexRawEvent> {
      const rl = createInterface({ input: stdout, crlfDelay: Infinity })
      let sawTerminal = false
      armStall()
      try {
        for await (const rawLine of rl) {
          armStall()
          const line = rawLine.trim()
          if (line.length === 0) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(line)
          } catch (_nonJsonLine: unknown) {
            // Non-JSON diagnostic lines on stdout are ignored.
            continue
          }
          if (!isPlainRecord(parsed)) continue
          const events = translateCodexExecEvent(parsed)
          for (const event of events) {
            if (event.type === 'turn-completed') sawTerminal = true
            yield event
          }
        }
        clearStall()
        if (stalledError !== undefined) throw stalledError
        const outcome = await child.done
        if (params.signal.aborted) return
        if (!sawTerminal) {
          const detail = stderrTail.length > 0 ? `: ${stderrTail.slice(-3).join(' | ')}` : ''
          const message = `Codex exec exited (code=${String(outcome.exitCode)}, signal=${String(outcome.signal)})${detail}`
          if (isResume && isCodexThreadMissingError(message)) {
            throw new CodexThreadMissingError(`Codex thread "${params.threadId}" is no longer available`)
          }
          if (outcome.signal !== null) {
            throw new CodexExecSignalError(message, outcome.signal)
          }
          if (outcome.exitCode !== 0) {
            throw new LlmError(message, 'TRANSPORT')
          }
          yield { type: 'turn-completed', status: 'completed' }
        }
      } finally {
        clearStall()
        rl.close()
        activeChildren.delete(child)
      }
    }

    return Promise.resolve({
      turnId,
      stream,
      steer: () => Promise.reject(new LlmError('Codex exec mode does not support turn/steer', 'UNSUPPORTED_OPTION')),
      interrupt: async () => {
        child.terminate()
        try {
          await child.waitForExit()
        } catch (_waitFailed: unknown) {
          // Termination already escalated through subprocess-local.
        }
      },
      pauseStallWatchdog: () => {
        stallPaused += 1
        clearStall()
      },
      resumeStallWatchdog: () => {
        if (stallPaused > 0) stallPaused -= 1
        if (stallPaused === 0) armStall()
      },
    })
  }

  compactThread(_threadId: string, _signal: AbortSignal): Promise<void> {
    return Promise.reject(new LlmError('Codex exec mode does not support thread/compact/start', 'UNSUPPORTED_OPTION'))
  }

  listModels(_signal?: AbortSignal): Promise<readonly CodexDiscoveredModel[]> {
    return Promise.resolve([])
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const live = [...this.activeChildren]
    this.activeChildren.clear()
    await Promise.allSettled(live.map(async (child) => {
      child.terminate()
      try {
        await child.waitForExit()
      } catch (_waitError: unknown) {
        // Best-effort exit join during teardown.
      }
    }))
  }
}
