/**
 * Pure state machine translating Cursor raw events into DSH stream chunks and
 * tool-call mirror callbacks. The Cursor runtime executes tools itself; this
 * mapper only produces the durable `tool/call` and `tool/result` observations.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/event-mapper
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmFailure, StreamChunk, ToolCallId, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { CursorRawEvent } from './cursor-client.ts'
import { mapCursorStatusErrorCode } from './recovery.ts'

/** Receives the mapped chunks and mirrored tool observations. */
export interface CursorEventSink {
  /**
   * One ordered stream chunk.
   * @param chunk - raw chunk for the assistant attempt.
   */
  chunk(chunk: StreamChunk): void
  /**
   * Optional boundary hook invoked after any preceding text/thinking block is
   * closed and right before a mirrored tool call starts, letting the driver
   * commit an intermediate assistant message in chronological order.
   */
  beforeToolCall?(): void
  /**
   * One tool call starting inside the Cursor run.
   * @param callId - Cursor-issued call identity.
   * @param name - tool name.
   * @param argsJson - JSON text of the arguments.
   */
  toolCall(callId: ToolCallId, name: string, argsJson: string): void
  /**
   * One tool call finishing inside the Cursor run.
   * @param callId - Cursor-issued call identity.
   * @param output - JSON or error text of the result (with raw binary buffers sanitized).
   * @param isError - whether Cursor reported the call as failed.
   * @param meta - optional tool name and estimated original byte footprint.
   */
  toolResult(
    callId: ToolCallId,
    output: string,
    isError: boolean,
    meta?: { readonly name: string; readonly rawBytes: number },
  ): void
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

/** Whether an object looks like a JSON-serialized Node `Buffer` (`{ type: 'Buffer', data: number[] }`). */
function isSerializedBuffer(value: Record<string, unknown>): value is { type: 'Buffer'; data: number[] } {
  return value.type === 'Buffer' && Array.isArray(value.data)
}

/**
 * Strip raw binary buffers and oversized base64 image payloads from a tool
 * result before serializing it into the durable Session log, tracking the
 * omitted byte footprint for failure diagnostics.
 *
 * @param value - arbitrary tool result returned by Cursor.
 * @returns sanitized JSON-safe value and total omitted binary bytes.
 */
export function sanitizeToolResultForLog(value: unknown): { readonly value: unknown; readonly omittedBytes: number } {
  let omittedBytes = 0
  const seen = new WeakSet<object>()

  const visit = (node: unknown, parentKey?: string): unknown => {
    if (node instanceof Uint8Array) {
      omittedBytes += node.byteLength
      return { type: 'Buffer', omittedBytes: node.byteLength }
    }
    if (typeof node === 'string') {
      if (parentKey === 'data' && node.length > BASE64_OMIT_THRESHOLD_CHARS) {
        const approxBytes = Math.floor((node.length * 3) / 4)
        omittedBytes += approxBytes
        return `[binary data omitted: ${String(approxBytes)} bytes]`
      }
      return node
    }
    if (typeof node !== 'object' || node === null) return node
    if (seen.has(node)) return '[Circular]'
    seen.add(node)
    if (Array.isArray(node)) {
      return node.map(item => visit(item))
    }
    const record = node as Record<string, unknown>
    if (isSerializedBuffer(record)) {
      omittedBytes += record.data.length
      return { type: 'Buffer', omittedBytes: record.data.length }
    }
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) {
      out[key] = visit(entry, key)
    }
    return out
  }

  return { value: visit(value), omittedBytes }
}

/** Render one arbitrary tool value as bounded JSON text. */
function jsonText(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  try {
    const text: unknown = JSON.stringify(value)
    return typeof text === 'string' ? text : fallback
  } catch (_unrepresentable: unknown) {
    // Cyclic or hostile values have no JSON form; the caller's label stands in.
    return fallback
  }
}

/** Whether an active text/reasoning stream is sending incremental deltas or cumulative snapshots. */
type StreamDeltaMode = 'unknown' | 'incremental' | 'snapshot'

/** Mapper state for one Cursor run. */
export class CursorEventMapper {
  private nextIndex = 0
  private openBlock: OpenBlock | undefined
  private emittedText = ''
  private emittedThinking = ''
  private textMode: StreamDeltaMode = 'unknown'
  private thinkingMode: StreamDeltaMode = 'unknown'
  private readonly pending = new Map<string, string>()
  private runError: LlmFailure | undefined
  private runErrorCode: string | undefined
  private runCancelled = false
  private terminal = false

  /**
   * @param sink - chunk and mirror callbacks owned by the driving step.
   */
  constructor(private readonly sink: CursorEventSink) {}

  /** Terminal error reported by Cursor status events, if any. */
  get terminalError(): LlmFailure | undefined {
    return this.runError
  }

  /** Raw Cursor backend error code reported alongside {@link terminalError}, if any. */
  get terminalErrorCode(): string | undefined {
    return this.runErrorCode
  }

  /** Whether Cursor reported a remote/server-side `CANCELLED` status. */
  get wasCancelled(): boolean {
    return this.runCancelled
  }

  /** Whether any mirrored tool call is still awaiting its result. */
  get hasPendingTools(): boolean {
    return this.pending.size > 0
  }

  /**
   * Apply one raw Cursor event.
   * @param event - raw event from the run stream.
   */
  handle(event: CursorRawEvent): void {
    if (this.terminal) return
    switch (event.type) {
      case 'init':
        return
      case 'thinking':
        this.appendSnapshot('reasoning', event.text)
        return
      case 'text':
        this.appendSnapshot('text', event.text)
        return
      case 'tool-start':
        this.startTools([{ callId: event.callId, name: event.name, args: event.args }])
        return
      case 'tool-starts':
        this.startTools(event.calls)
        return
      case 'tool-end':
        this.endTool(event.callId, event.name, event.result, event.isError)
        return
      case 'usage':
        this.sink.chunk({ type: 'usage', usage: toDshUsage(event.usage) })
        return
      case 'status':
        if (event.status === 'ERROR' || event.status === 'EXPIRED') {
          const message = event.message ?? `Cursor run ended with status ${event.status}`
          const code = event.status === 'EXPIRED' ? 'TIMEOUT' : mapCursorStatusErrorCode(event.errorCode)
          this.runError = { message, code }
          this.runErrorCode = event.errorCode
          const codeNote = event.errorCode === undefined ? '' : ` [${event.errorCode}]`
          this.sink.debug(`cursor run status ${event.status}${codeNote}: ${message}`)
        } else if (event.status === 'CANCELLED') {
          this.runCancelled = true
          this.sink.debug(`cursor run status CANCELLED${event.message === undefined ? '' : `: ${event.message}`}`)
        }
        return
      case 'ignored':
        this.sink.debug(`cursor event "${event.sdkType}" is not mirrored`)
        return
    }
  }

  /**
   * Close open text, settle unfinished tools, and emit the terminal finish.
   * If Cursor reported a status error or cancellation, that failure takes
   * precedence over a normal stop so errors are never reported as success.
   */
  succeed(): void {
    if (this.terminal) return
    if (this.runError !== undefined) {
      this.fail(this.runError)
      return
    }
    if (this.runCancelled) {
      this.fail({ message: 'Cursor run was cancelled', code: 'ABORTED' })
      return
    }
    this.finishStop()
  }

  /**
   * Close open text, settle unfinished tools, and emit a stop finish after this
   * loop cancelled the Cursor run because the user dismissed a plan review.
   * The resulting `CANCELLED` status is not a turn failure. A Cursor status
   * error still fails the step.
   */
  succeedLocalCancel(): void {
    if (this.terminal) return
    if (this.runError !== undefined) {
      this.fail(this.runError)
      return
    }
    this.finishStop()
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
    this.sink.chunk({ type: 'finish', reason: { kind: 'aborted', failure } })
  }

  /**
   * Close open text, settle unfinished tools, and emit an error finish.
   * @param failure - serializable failure facts.
   */
  fail(failure: LlmFailure): void {
    if (this.terminal) return
    this.closeBlock()
    this.failPendingTools('Error: the Cursor run failed before this tool reported a result.')
    this.terminal = true
    this.sink.chunk({ type: 'finish', reason: { kind: 'error', failure } })
  }

  /**
   * Append one text fragment into its content block. Cursor's local runtime
   * sends incremental token deltas while legacy/cloud polling may send
   * cumulative snapshots. Once a fragment does not extend the emitted buffer,
   * the block locks to incremental mode so repeated short tokens (such as a
   * closing backtick or punctuation matching the block's first character) are
   * never dropped.
   */
  private appendSnapshot(kind: 'text' | 'reasoning', snapshot: string): void {
    if (snapshot.length === 0) return
    const emitted = kind === 'text' ? this.emittedText : this.emittedThinking
    const mode = kind === 'text' ? this.textMode : this.thinkingMode
    let delta: string
    let nextMode: StreamDeltaMode = mode
    if (emitted.length === 0) {
      delta = snapshot
    } else if (mode === 'incremental') {
      delta = snapshot
    } else if (snapshot.length > emitted.length && snapshot.startsWith(emitted)) {
      nextMode = 'snapshot'
      delta = snapshot.slice(emitted.length)
    } else if (mode === 'snapshot' && emitted.startsWith(snapshot)) {
      return
    } else {
      nextMode = 'incremental'
      delta = snapshot
    }
    if (kind === 'text') {
      this.emittedText = emitted + delta
      this.textMode = nextMode
    } else {
      this.emittedThinking = emitted + delta
      this.thinkingMode = nextMode
    }
    if (delta.length === 0) return
    const block = this.ensureBlock(kind)
    block.text += delta
    this.sink.chunk({ type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text: delta })
  }

  /** A tool call starts a new Cursor step; close the previous content and reset fragment tracking. */
  private beginToolBoundary(): void {
    this.closeBlock()
    this.emittedText = ''
    this.emittedThinking = ''
    this.textMode = 'unknown'
    this.thinkingMode = 'unknown'
  }

  /** Return the open block for this kind, closing a different open block first. */
  private ensureBlock(kind: 'text' | 'reasoning'): OpenBlock {
    if (this.openBlock?.kind === kind) return this.openBlock
    this.closeBlock()
    const block: OpenBlock = { kind, index: this.nextIndex++, text: '' }
    this.openBlock = block
    this.sink.chunk({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  /** Emit the completed block for the currently open content. */
  private closeBlock(): void {
    const block = this.openBlock
    if (block === undefined) return
    this.openBlock = undefined
    const content: ContentBlock = block.kind === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'reasoning', text: block.text }
    this.sink.chunk({ type: 'block-end', index: block.index, block: content })
  }

  /**
   * Advertise one or more starting tool calls as assistant `tool-call` blocks,
   * flush the owning assistant message via `beforeToolCall`, and then emit the
   * matching `tool/call` observations. Repeated starts keep the first record.
   */
  private startTools(
    calls: readonly { readonly callId: string; readonly name: string; readonly args: unknown }[],
  ): void {
    const fresh: { readonly callId: ToolCallId; readonly name: string; readonly argsJson: string }[] = []
    const seen = new Set<string>()
    for (const call of calls) {
      if (this.pending.has(call.callId) || seen.has(call.callId)) continue
      seen.add(call.callId)
      fresh.push({
        callId: brandString<ToolCallId>(call.callId),
        name: call.name,
        argsJson: jsonText(call.args, '{}'),
      })
    }
    if (fresh.length === 0) return
    this.beginToolBoundary()
    for (const call of fresh) {
      const index = this.nextIndex++
      this.sink.chunk({ type: 'block-start', index, blockType: 'tool-call' })
      this.sink.chunk({
        type: 'tool-call-delta',
        index,
        id: call.callId,
        name: call.name,
        argumentsDelta: call.argsJson,
      })
      this.sink.chunk({
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: call.callId, name: call.name, arguments: call.argsJson },
      })
    }
    this.sink.beforeToolCall?.()
    for (const call of fresh) {
      this.pending.set(call.callId, call.name)
      this.sink.toolCall(call.callId, call.name, call.argsJson)
    }
  }

  /** Mirror one finished tool call, synthesizing a start when its beginning was missed. */
  private endTool(callId: string, name: string, result: unknown, isError: boolean): void {
    if (!this.pending.has(callId)) this.startTools([{ callId, name, args: undefined }])
    else this.beginToolBoundary()
    this.pending.delete(callId)
    const sanitized = sanitizeToolResultForLog(result)
    const serialized = jsonText(sanitized.value, isError ? 'Error: the tool failed.' : 'null')
    this.sink.toolResult(
      brandString<ToolCallId>(callId),
      serialized,
      isError,
      { name, rawBytes: serialized.length + sanitized.omittedBytes },
    )
  }

  /** Emit the successful terminal finish after open content and pending tools settle. */
  private finishStop(): void {
    this.closeBlock()
    this.failPendingTools('Error: the Cursor run ended before this tool reported a result.')
    this.terminal = true
    this.sink.chunk({ type: 'finish', reason: { kind: 'stop' } })
  }

  /** Settle every tool that never reported completion. */
  private failPendingTools(message: string): void {
    for (const callId of [...this.pending.keys()]) {
      this.pending.delete(callId)
      this.sink.toolResult(brandString<ToolCallId>(callId), message, true)
    }
  }
}

/** Map Cursor's required counters to the harness's optional disjoint counters. */
function toDshUsage(usage: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  reasoningTokens?: number
}): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens },
    ...usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens },
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
}
