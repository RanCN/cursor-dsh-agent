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
   * @param output - JSON or error text of the result.
   * @param isError - whether Cursor reported the call as failed.
   */
  toolResult(callId: ToolCallId, output: string, isError: boolean): void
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

/** Mapper state for one Cursor run. */
export class CursorEventMapper {
  private nextIndex = 0
  private openBlock: OpenBlock | undefined
  private emittedText = ''
  private emittedThinking = ''
  private readonly pending = new Map<string, string>()
  private runError: LlmFailure | undefined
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

  /** Whether Cursor reported a remote/server-side `CANCELLED` status. */
  get wasCancelled(): boolean {
    return this.runCancelled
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
        this.startTool(event.callId, event.name, event.args)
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
          this.runError = { message, code: event.status === 'EXPIRED' ? 'TIMEOUT' : 'TRANSPORT' }
          this.sink.debug(`cursor run status ${event.status}: ${message}`)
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
    this.closeBlock()
    this.failPendingTools('Error: the Cursor run ended before this tool reported a result.')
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
   * Append one text fragment into its content block. Cursor may send a
   * cumulative snapshot or an incremental fragment; an extending snapshot
   * contributes only its suffix, a non-extending snapshot appends as a
   * fragment, and a replay of emitted text contributes nothing.
   */
  private appendSnapshot(kind: 'text' | 'reasoning', snapshot: string): void {
    if (snapshot.length === 0) return
    const emitted = kind === 'text' ? this.emittedText : this.emittedThinking
    let delta: string
    if (snapshot.startsWith(emitted)) delta = snapshot.slice(emitted.length)
    else if (emitted.startsWith(snapshot)) return
    else delta = snapshot
    if (kind === 'text') this.emittedText = emitted + delta
    else this.emittedThinking = emitted + delta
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

  /** Mirror one starting tool call; a repeated start keeps the first record. */
  private startTool(callId: string, name: string, args: unknown): void {
    if (this.pending.has(callId)) return
    this.beginToolBoundary()
    this.sink.beforeToolCall?.()
    this.pending.set(callId, name)
    this.sink.toolCall(brandString<ToolCallId>(callId), name, jsonText(args, '{}'))
  }

  /** Mirror one finished tool call, synthesizing a start when its beginning was missed. */
  private endTool(callId: string, name: string, result: unknown, isError: boolean): void {
    if (!this.pending.has(callId)) this.startTool(callId, name, undefined)
    else this.beginToolBoundary()
    this.pending.delete(callId)
    this.sink.toolResult(brandString<ToolCallId>(callId), jsonText(result, isError ? 'Error: the tool failed.' : 'null'), isError)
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
