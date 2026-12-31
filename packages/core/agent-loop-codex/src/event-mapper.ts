/**
 * Pure state machine translating Codex app-server `ServerNotification` events
 * into DSH stream chunks and tool-call mirror callbacks. Aligns Codex
 * `commandExecution` and `fileChange` items with DSH's native `bash`
 * (`TerminalBlock`) and `edit`/`write` (`DiffBlock`) card formats.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/event-mapper
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmFailure, StreamChunk, ToolCallId, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  isPlainRecord,
  numberField,
  stringField,
  type CodexRawEvent,
  type CodexTokenUsage,
  type JsonObject,
} from './codex-client.ts'
import { mapCodexTurnError } from './recovery.ts'

/** One structured diff hunk matching `@deepseek-ai/dsh-client-ui-tool`'s `DiffBlock` metadata. */
export interface CodexDiffHunk {
  /** Workspace-relative or absolute file path. */
  readonly path: string
  /** Original lines removed/context, or null for newly added files. */
  readonly oldText: string | null
  /** Replacement lines added/context. */
  readonly newText: string
}

/** Receives the mapped stream chunks and mirrored tool observations. */
export interface CodexEventSink {
  /**
   * One ordered stream chunk.
   * @param chunk - raw chunk for the assistant attempt.
   */
  chunk(chunk: StreamChunk): void
  /**
   * Optional boundary hook invoked after any preceding text/reasoning block is
   * closed and right before a mirrored tool call starts, letting the driver
   * commit an intermediate assistant message in chronological order.
   */
  beforeToolCall?(): void
  /**
   * One tool call starting inside the Codex turn.
   * @param callId - Codex item identity branded as a DSH tool call id.
   * @param name - aligned tool name (e.g. `bash`, `edit`, `write`, `mcp__...`).
   * @param argsJson - JSON text of the arguments.
   */
  toolCall(callId: ToolCallId, name: string, argsJson: string): void
  /**
   * One tool call finishing inside the Codex turn.
   * @param callId - Codex item identity branded as a DSH tool call id.
   * @param output - rendered result or error text.
   * @param isError - whether the tool execution failed at the protocol level.
   * @param meta - optional JSON-safe result metadata consumed by Web UI cards.
   */
  toolResult(callId: ToolCallId, output: string, isError: boolean, meta?: JsonValue): void
  /**
   * Defensive diagnostic for an event the mapper ignored.
   * @param message - account of the skipped input.
   */
  debug(message: string): void
}

/** One content block the mapper is currently streaming. */
interface OpenBlock {
  readonly kind: 'text' | 'reasoning'
  readonly index: number
  text: string
}

const BASE64_OMIT_THRESHOLD_CHARS = 4_096

function isSerializedBuffer(value: JsonObject): boolean {
  return value.type === 'Buffer' && Array.isArray(value.data)
}

/**
 * Strip raw binary buffers and oversized base64 payloads before persisting a
 * tool payload into the Session log.
 * @param value - arbitrary tool argument or result payload.
 * @returns JSON-safe sanitized value.
 */
export function sanitizePayloadForLog(value: unknown): unknown {
  const seen = new WeakSet<object>()
  const visit = (node: unknown): unknown => {
    if (node === null || node === undefined) return node
    if (typeof node === 'string') {
      if (node.length > BASE64_OMIT_THRESHOLD_CHARS && /^[A-Za-z0-9+/=\s]+$/.test(node.slice(0, 80))) {
        return `[binary data omitted: ${String(node.length)} chars]`
      }
      return node
    }
    if (typeof node !== 'object') return node
    if (seen.has(node)) return '[circular]'
    seen.add(node)
    if (Array.isArray(node)) {
      return node.map(item => visit(item))
    }
    const record = node as JsonObject
    if (isSerializedBuffer(record)) {
      return `[binary buffer omitted: ${String((record.data as unknown[]).length)} bytes]`
    }
    const out: JsonObject = {}
    for (const [key, entry] of Object.entries(record)) {
      out[key] = visit(entry)
    }
    return out
  }
  return visit(value)
}

/**
 * Render one tool argument or result payload as bounded JSON text.
 * @param value - arbitrary tool payload.
 * @param fallback - text used when serialization fails.
 * @returns sanitized JSON or plain text.
 */
export function jsonText(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  const sanitized = sanitizePayloadForLog(value)
  if (typeof sanitized === 'string') return sanitized
  try {
    const text: unknown = JSON.stringify(sanitized)
    return typeof text === 'string' ? text : fallback
  } catch (_unrepresentable: unknown) {
    // Cyclic or hostile values have no JSON form; the caller's fallback stands in.
    return fallback
  }
}

/* jscpd:ignore-start -- usage mapping mirrors the Cursor and Comagic drivers' DSH counters. */
/**
 * Convert Codex token counts into the DSH usage record.
 * @param usage - tokens reported by `thread/tokenUsage/updated`.
 * @returns DSH token usage.
 */
export function toDshUsage(usage: CodexTokenUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens },
    ...usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens },
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
}
/* jscpd:ignore-end */

/**
 * Derive a concise non-empty description for a `commandExecution` item so DSH's
 * `TerminalBlock` renders it as a standard foreground shell card.
 * @param command - shell command line.
 * @param actions - optional parsed `CommandAction` entries from Codex.
 * @returns non-empty description string.
 */
export function describeCommandExecution(command: string, actions: unknown): string {
  if (Array.isArray(actions) && actions.length > 0) {
    const first: unknown = actions[0]
    if (isPlainRecord(first)) {
      const actionType = stringField(first, 'type')
      const path = stringField(first, 'path') ?? stringField(first, 'name')
      const query = stringField(first, 'query')
      if (actionType === 'read' && path !== undefined) return `Read ${path}`
      if (actionType === 'listFiles') return path !== undefined ? `List ${path}` : 'List files'
      if (actionType === 'search') return query !== undefined ? `Search "${query}"` : 'Search files'
    }
  }
  const singleLine = command.trim().replaceAll(/\s+/g, ' ')
  if (singleLine.length === 0) return 'Run shell command'
  return singleLine.length <= 72 ? singleLine : `${singleLine.slice(0, 69)}...`
}

/**
 * Parse a unified diff string from Codex `FileUpdateChange.diff` into an
 * `oldText`/`newText` pair for DSH's `DiffBlock` metadata.
 * @param path - changed file path.
 * @param kind - change kind string or tagged object (`add` / `delete` / `update`).
 * @param diff - unified diff text from Codex.
 * @returns structured diff hunk.
 */
export function parseUnifiedDiffToHunk(path: string, kind: unknown, diff: string): CodexDiffHunk {
  let kindTag: string | undefined
  if (isPlainRecord(kind)) kindTag = stringField(kind, 'type')
  else if (typeof kind === 'string') kindTag = kind
  const oldLines: string[] = []
  const newLines: string[] = []
  let sawDiffMarker = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@') || line.startsWith('diff --git ') || line.startsWith('index ')) {
      sawDiffMarker = true
      continue
    }
    if (line.startsWith('\\ No newline')) continue
    if (line.startsWith('-')) {
      sawDiffMarker = true
      oldLines.push(line.slice(1))
    } else if (line.startsWith('+')) {
      sawDiffMarker = true
      newLines.push(line.slice(1))
    } else if (line.startsWith(' ')) {
      sawDiffMarker = true
      const body = line.slice(1)
      oldLines.push(body)
      newLines.push(body)
    }
  }
  if (!sawDiffMarker) {
    if (kindTag === 'add') return { path, oldText: null, newText: diff }
    if (kindTag === 'delete') return { path, oldText: diff, newText: '' }
    return { path, oldText: null, newText: diff }
  }
  const oldText = kindTag === 'add' && oldLines.length === 0 ? null : oldLines.join('\n')
  const newText = newLines.join('\n')
  return { path, oldText, newText }
}

/** Format a settled `bash` result text with the exit-code marker DSH's `TerminalBlock` parses. */
function formatBashOutput(output: string, exitCode: number | undefined): string {
  if (exitCode === undefined || exitCode === 0) return output
  return output.length === 0 ? `[exit code: ${String(exitCode)}]` : `${output}\n[exit code: ${String(exitCode)}]`
}

/** Extract summary changes from a Codex `fileChange` item. */
function extractFileChanges(item: JsonObject): {
  readonly path: string
  readonly kind: unknown
  readonly diff: string
}[] {
  const raw = Array.isArray(item.changes) ? item.changes : []
  const changes: { readonly path: string; readonly kind: unknown; readonly diff: string }[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue
    const path = stringField(entry, 'path')
    if (path === undefined || path.length === 0) continue
    changes.push({
      path,
      kind: entry.kind,
      diff: stringField(entry, 'diff') ?? '',
    })
  }
  return changes
}

/** Flatten Codex MCP or dynamic tool result content items into readable text. */
function flattenToolResultContent(result: unknown): string {
  if (result === null || result === undefined) return ''
  if (typeof result === 'string') return result
  if (isPlainRecord(result) && Array.isArray(result.content)) {
    const parts: string[] = []
    for (const block of result.content) {
      if (isPlainRecord(block)) {
        const text = stringField(block, 'text')
        if (text !== undefined) {
          parts.push(text)
          continue
        }
        const blockType = stringField(block, 'type')
        if (blockType === 'image' || blockType === 'inputImage') {
          parts.push('[image omitted]')
          continue
        }
      }
      parts.push(jsonText(block, ''))
    }
    const joined = parts.filter(part => part.length > 0).join('\n')
    if (joined.length > 0) return joined
  }
  return jsonText(result, '')
}

/** Mapper state for one Codex app-server turn. */
export class CodexEventMapper {
  private nextIndex = 0
  private openBlock: OpenBlock | undefined
  private readonly pending = new Map<string, string>()
  private readonly commandOutputs = new Map<string, string>()
  private readonly fileChangeOutputs = new Map<string, string>()
  private readonly reasoningHasSummary = new Set<string>()
  private readonly streamedAgentItems = new Set<string>()
  private planDraft = ''
  private latestPlanText: string | undefined
  private terminal = false
  private terminalFailure: LlmFailure | undefined
  private terminalStatus: 'completed' | 'interrupted' | 'failed' | undefined

  /**
   * @param sink - chunk and mirror callbacks owned by the driving step.
   */
  constructor(private readonly sink: CodexEventSink) {}

  /** Whether any mirrored tool call is still awaiting its result. */
  get hasPendingTools(): boolean {
    return this.pending.size > 0
  }

  /** Latest plan Markdown collected from `plan` items or `item/plan/delta`. */
  get collectedPlan(): string | undefined {
    const candidate = this.latestPlanText ?? this.planDraft
    const trimmed = candidate.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }

  /** Structured failure recorded from a terminal `turn/completed` or `error` event. */
  get failure(): LlmFailure | undefined {
    return this.terminalFailure
  }

  /** Terminal turn status once `turn-completed` has been observed. */
  get status(): 'completed' | 'interrupted' | 'failed' | undefined {
    return this.terminalStatus
  }

  /**
   * Apply one raw Codex app-server event.
   * @param event - raw event from the turn stream.
   */
  handle(event: CodexRawEvent): void {
    if (this.terminal) return
    switch (event.type) {
      case 'thread-started':
      case 'turn-started':
      case 'compacted':
        return
      case 'text-delta':
        this.streamedAgentItems.add(event.itemId)
        this.appendText('text', event.text)
        return
      case 'reasoning-summary-delta':
        this.reasoningHasSummary.add(event.itemId)
        this.appendText('reasoning', event.text)
        return
      case 'reasoning-text-delta':
        if (this.reasoningHasSummary.has(event.itemId)) return
        this.appendText('reasoning', event.text)
        return
      case 'plan-delta':
        this.planDraft += event.text
        return
      case 'command-output-delta': {
        const previous = this.commandOutputs.get(event.itemId) ?? ''
        this.commandOutputs.set(event.itemId, previous + event.delta)
        return
      }
      case 'file-change-output-delta': {
        const previous = this.fileChangeOutputs.get(event.itemId) ?? ''
        this.fileChangeOutputs.set(event.itemId, previous + event.delta)
        return
      }
      case 'item-started':
        this.handleItemStarted(event.item)
        return
      case 'item-completed':
        this.handleItemCompleted(event.item)
        return
      case 'usage':
        this.sink.chunk({ type: 'usage', usage: toDshUsage(event.usage) })
        return
      case 'turn-completed':
        this.terminalStatus = event.status
        if (event.status === 'completed') {
          this.succeed()
        } else if (event.status === 'interrupted') {
          this.abort({ message: 'the Codex turn was interrupted', code: 'ABORTED' })
        } else {
          const mapped = event.error === undefined
            ? { message: 'Codex turn failed', code: 'UNKNOWN' }
            : mapCodexTurnError(event.error)
          this.fail(mapped)
        }
        return
      case 'error':
        this.fail(mapCodexTurnError({
          message: event.message,
          ...event.codexErrorInfo === undefined ? {} : { codexErrorInfo: event.codexErrorInfo },
        }))
        return
      case 'ignored':
        this.sink.debug(`codex notification "${event.method}" is not mirrored`)
        return
    }
  }

  /** Close open text, settle unfinished tools, and emit a stop finish. */
  succeed(): void {
    if (this.terminal) return
    this.closeBlock()
    this.failPendingTools('Error: the Codex turn ended before this tool reported a result.')
    this.terminal = true
    this.sink.chunk({ type: 'finish', reason: { kind: 'stop' } })
  }

  /**
   * Close open text, settle unfinished tools, and emit an aborted finish.
   * @param failure - serializable cancellation facts.
   */
  abort(failure: LlmFailure): void {
    if (this.terminal) return
    this.closeBlock()
    this.failPendingTools('Error: the run was cancelled before this tool reported a result.')
    this.terminal = true
    this.terminalFailure = failure
    this.sink.chunk({ type: 'finish', reason: { kind: 'aborted', failure } })
  }

  /**
   * Close open text, settle unfinished tools, and emit an error finish.
   * @param failure - serializable failure facts.
   */
  fail(failure: LlmFailure): void {
    if (this.terminal) return
    this.closeBlock()
    this.failPendingTools('Error: the Codex turn failed before this tool reported a result.')
    this.terminal = true
    this.terminalFailure = failure
    this.sink.chunk({ type: 'finish', reason: { kind: 'error', failure } })
  }

  private handleItemStarted(item: JsonObject): void {
    const itemType = stringField(item, 'type')
    const itemId = stringField(item, 'id')
    if (itemType === undefined || itemId === undefined) return
    switch (itemType) {
      case 'commandExecution': {
        const command = stringField(item, 'command') ?? ''
        const cwd = stringField(item, 'cwd')
        const description = describeCommandExecution(command, item.commandActions)
        this.startTool(itemId, 'bash', {
          command,
          description,
          ...cwd === undefined || cwd.length === 0 ? {} : { workdir: cwd },
        })
        return
      }
      case 'fileChange': {
        const changes = extractFileChanges(item)
        const first = changes[0]
        const singleAdd = changes.length === 1 && isPlainRecord(first?.kind) && first.kind.type === 'add'
        const name = singleAdd ? 'write' : 'edit'
        const args: JsonObject = {
          ...first === undefined ? {} : { file_path: first.path },
          files: changes.map(change => change.path),
        }
        this.startTool(itemId, name, args)
        return
      }
      case 'mcpToolCall': {
        const server = stringField(item, 'server') ?? 'mcp'
        const tool = stringField(item, 'tool') ?? 'tool'
        this.startTool(itemId, `mcp__${server}__${tool}`, item.arguments ?? {})
        return
      }
      case 'dynamicToolCall': {
        const tool = stringField(item, 'tool') ?? 'tool'
        this.startTool(itemId, tool, item.arguments ?? {})
        return
      }
      case 'webSearch': {
        const query = stringField(item, 'query') ?? ''
        this.startTool(itemId, 'web_search', { queries: query.length > 0 ? [query] : [] })
        return
      }
      case 'imageView': {
        const path = stringField(item, 'path') ?? ''
        this.startTool(itemId, 'read_image', { file_path: path })
        return
      }
      case 'collabAgentToolCall': {
        const tool = stringField(item, 'tool') ?? 'collab'
        this.startTool(itemId, `subagent_${tool}`, {
          ...item.prompt === undefined ? {} : { prompt: item.prompt },
          ...item.model === undefined ? {} : { model: item.model },
          ...item.reasoningEffort === undefined ? {} : { reasoningEffort: item.reasoningEffort },
        })
        return
      }
      default:
        return
    }
  }

  private handleItemCompleted(item: JsonObject): void {
    const itemType = stringField(item, 'type')
    const itemId = stringField(item, 'id')
    if (itemType === undefined || itemId === undefined) return
    switch (itemType) {
      case 'agentMessage': {
        if (!this.streamedAgentItems.has(itemId)) {
          const text = stringField(item, 'text') ?? ''
          if (text.length > 0) this.appendText('text', text)
        }
        return
      }
      case 'plan': {
        const text = stringField(item, 'text') ?? ''
        if (text.trim().length > 0) this.latestPlanText = text
        return
      }
      case 'commandExecution': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const streamed = this.commandOutputs.get(itemId) ?? ''
        this.commandOutputs.delete(itemId)
        const aggregated = stringField(item, 'aggregatedOutput') ?? streamed
        const exitCode = numberField(item, 'exitCode')
        const status = stringField(item, 'status') ?? 'completed'
        const cwd = stringField(item, 'cwd')
        const isProtocolError = status === 'declined'
        const declinedText = aggregated.length > 0 ? aggregated : 'Command execution was declined.'
        const output = isProtocolError ? declinedText : formatBashOutput(aggregated, exitCode)
        const meta: JsonValue | undefined = cwd !== undefined && cwd.length > 0 ? { cwd } : undefined
        this.endTool(itemId, output, isProtocolError, meta)
        return
      }
      case 'fileChange': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const streamed = this.fileChangeOutputs.get(itemId) ?? ''
        this.fileChangeOutputs.delete(itemId)
        const status = stringField(item, 'status') ?? 'completed'
        const isError = status === 'failed' || status === 'declined'
        const changes = extractFileChanges(item)
        const diffs = changes.map(change => parseUnifiedDiffToHunk(change.path, change.kind, change.diff))
        const fallbackSummary = streamed.length > 0 ? streamed : 'Applied file changes.'
        const summary = changes.length > 0
          ? changes.map(change => change.path).join('\n')
          : fallbackSummary
        const meta: JsonValue | undefined = !isError && diffs.length > 0
          ? {
            diffs: diffs.map(diff => ({
              path: diff.path,
              oldText: diff.oldText,
              newText: diff.newText,
            })),
          }
          : undefined
        this.endTool(itemId, isError ? (streamed || `File change ${status}`) : summary, isError, meta)
        return
      }
      case 'mcpToolCall': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const status = stringField(item, 'status') ?? 'completed'
        const hasError = status === 'failed' || (item.error !== undefined && item.error !== null)
        const output = hasError
          ? jsonText(item.error ?? item.result, 'MCP tool failed')
          : flattenToolResultContent(item.result)
        this.endTool(itemId, output, hasError)
        return
      }
      case 'dynamicToolCall': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const status = stringField(item, 'status') ?? 'completed'
        const isError = status === 'failed' || item.success === false
        const output = flattenToolResultContent({ content: item.contentItems })
        this.endTool(itemId, output, isError)
        return
      }
      case 'webSearch': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const query = stringField(item, 'query') ?? ''
        const action = isPlainRecord(item.action) ? item.action : undefined
        const output = action !== undefined ? jsonText(action, query) : query
        this.endTool(itemId, output, false)
        return
      }
      case 'imageView': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const path = stringField(item, 'path') ?? ''
        this.endTool(itemId, `Viewed image: ${path}`, false)
        return
      }
      case 'collabAgentToolCall': {
        if (!this.pending.has(itemId)) this.handleItemStarted(item)
        const status = stringField(item, 'status') ?? 'completed'
        const isError = status === 'failed'
        const output = jsonText({ status, agentsStates: item.agentsStates ?? {} }, status)
        this.endTool(itemId, output, isError)
        return
      }
      default:
        return
    }
  }

  /* jscpd:ignore-start -- tool-call and text-block framing mirrors the Cursor and Comagic drivers. */
  private startTool(callId: string, name: string, args: unknown): void {
    if (this.pending.has(callId)) return
    this.closeBlock()
    const branded = brandString<ToolCallId>(callId)
    const argsJson = jsonText(args, '{}')
    const index = this.nextIndex++
    this.sink.chunk({ type: 'block-start', index, blockType: 'tool-call' })
    this.sink.chunk({
      type: 'tool-call-delta',
      index,
      id: branded,
      name,
      argumentsDelta: argsJson,
    })
    this.sink.chunk({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: branded, name, arguments: argsJson },
    })
    this.sink.beforeToolCall?.()
    this.pending.set(callId, name)
    this.sink.toolCall(branded, name, argsJson)
  }

  private endTool(callId: string, output: string, isError: boolean, meta?: JsonValue): void {
    if (!this.pending.has(callId)) {
      this.startTool(callId, 'tool', {})
    }
    this.pending.delete(callId)
    this.sink.toolResult(brandString<ToolCallId>(callId), output, isError, meta)
  }

  private failPendingTools(message: string): void {
    for (const callId of [...this.pending.keys()]) {
      this.endTool(callId, message, true)
    }
  }

  private appendText(kind: 'text' | 'reasoning', text: string): void {
    if (text.length === 0) return
    const block = this.ensureBlock(kind)
    block.text += text
    this.sink.chunk({
      type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
      index: block.index,
      text,
    })
  }

  private ensureBlock(kind: 'text' | 'reasoning'): OpenBlock {
    if (this.openBlock?.kind === kind) return this.openBlock
    this.closeBlock()
    const block: OpenBlock = { kind, index: this.nextIndex++, text: '' }
    this.openBlock = block
    this.sink.chunk({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  private closeBlock(): void {
    const block = this.openBlock
    if (block === undefined) return
    this.openBlock = undefined
    const content: ContentBlock = block.kind === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'reasoning', text: block.text }
    this.sink.chunk({ type: 'block-end', index: block.index, block: content })
  }
  /* jscpd:ignore-end */
}
