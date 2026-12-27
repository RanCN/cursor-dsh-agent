/**
 * Pure state machine translating Comagic JSON events into DSH stream chunks
 * and tool-call mirror callbacks. Comagic executes tools itself; this mapper
 * only produces the durable `tool/call` and `tool/result` observations.
 *
 * @module @deepseek-ai/dsh-agent-loop-comagic/event-mapper
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmFailure, StreamChunk, ToolCallId, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ComagicRawEvent, ComagicTokenUsage } from './comagic-client.ts'

/** Receives the mapped chunks and mirrored tool observations. */
export interface ComagicEventSink {
  /**
   * One ordered stream chunk.
   * @param chunk - raw chunk for the assistant attempt.
   */
  chunk(chunk: StreamChunk): void
  /**
   * Optional boundary hook invoked after any preceding text/thinking block is
   * closed and right before a mirrored tool call starts.
   */
  beforeToolCall?(): void
  /**
   * One tool call starting inside the Comagic run.
   * @param callId - Comagic-issued call identity.
   * @param name - tool name.
   * @param argsJson - JSON text of the arguments.
   */
  toolCall(callId: ToolCallId, name: string, argsJson: string): void
  /**
   * One tool call finishing inside the Comagic run.
   * @param callId - Comagic-issued call identity.
   * @param output - JSON or error text of the result.
   * @param isError - whether Comagic reported the call as failed.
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

const BASE64_OMIT_THRESHOLD_CHARS = 4_096

/* jscpd:ignore-start -- usage mapping matches the Cursor driver's DSH counters. */
/**
 * Convert Comagic token counts into the DSH usage record.
 * @param usage - tokens reported by `step_finish`.
 * @returns DSH token usage.
 */
export function toDshUsage(usage: ComagicTokenUsage): TokenUsage {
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
 * Render one tool argument or result as bounded JSON text.
 * @param value - arbitrary tool payload.
 * @param fallback - text used when the value cannot be serialized.
 * @returns JSON text, with oversized base64 omitted.
 */
export function jsonText(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value === 'string') {
    if (value.length > BASE64_OMIT_THRESHOLD_CHARS && /^[A-Za-z0-9+/=\s]+$/.test(value.slice(0, 80))) {
      return `[binary data omitted: ${String(value.length)} chars]`
    }
    return value
  }
  try {
    const text: unknown = JSON.stringify(value)
    return typeof text === 'string' ? text : fallback
  } catch (_unrepresentable: unknown) {
    // Cyclic or hostile values have no JSON form; the caller's label stands in.
    return fallback
  }
}

/** Mapper state for one Comagic run. */
export class ComagicEventMapper {
  private nextIndex = 0
  private openBlock: OpenBlock | undefined
  private readonly pending = new Map<string, string>()
  private terminal = false

  /**
   * @param sink - chunk and mirror callbacks owned by the driving step.
   */
  constructor(private readonly sink: ComagicEventSink) {}

  /** Whether any mirrored tool call is still awaiting its result. */
  get hasPendingTools(): boolean {
    return this.pending.size > 0
  }

  /**
   * Apply one raw Comagic event.
   * @param event - raw event from the run stream.
   */
  handle(event: ComagicRawEvent): void {
    if (this.terminal) return
    switch (event.type) {
      case 'init':
      case 'step-start':
        return
      case 'thinking':
        this.appendText('reasoning', event.text)
        return
      case 'text':
        this.appendText('text', event.text)
        return
      case 'tool':
        this.handleTool(event)
        return
      case 'usage':
        this.sink.chunk({ type: 'usage', usage: toDshUsage(event.usage) })
        return
      case 'step-finish':
        if (event.usage !== undefined) {
          this.sink.chunk({ type: 'usage', usage: toDshUsage(event.usage) })
        }
        return
      case 'error':
        this.fail({ message: event.message, code: 'UNKNOWN' })
        return
      case 'ignored':
        this.sink.debug(`comagic event "${event.cliType}" is not mirrored`)
        return
    }
  }

  /* jscpd:ignore-start -- terminal mapper settlement matches the Cursor driver. */
  /** Close open text, settle unfinished tools, and emit a stop finish. */
  succeed(): void {
    if (this.terminal) return
    this.closeBlock()
    this.failPendingTools('Error: the Comagic run ended before this tool reported a result.')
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
    this.failPendingTools('Error: the Comagic run failed before this tool reported a result.')
    this.terminal = true
    this.sink.chunk({ type: 'finish', reason: { kind: 'error', failure } })
  }
  /* jscpd:ignore-end */

  private handleTool(event: Extract<ComagicRawEvent, { type: 'tool' }>): void {
    const status = event.status
    if (status === 'pending' || status === 'running' || status === '') {
      this.startTool(event.callId, event.name, event.args)
      return
    }
    this.startTool(event.callId, event.name, event.args)
    const isError = status === 'error' || event.error !== undefined
    const output = isError
      ? jsonText(event.error ?? event.output, 'tool failed')
      : jsonText(event.output, '')
    this.endTool(event.callId, output, isError)
  }

  private startTool(callId: string, name: string, args: unknown): void {
    if (this.pending.has(callId)) return
    this.beginToolBoundary()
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

  private endTool(callId: string, output: string, isError: boolean): void {
    if (!this.pending.has(callId)) {
      this.startTool(callId, this.pending.get(callId) ?? 'tool', {})
    }
    this.pending.delete(callId)
    this.sink.toolResult(brandString<ToolCallId>(callId), output, isError)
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

  /* jscpd:ignore-start -- text and reasoning block streaming matches the Cursor mapper. */
  private beginToolBoundary(): void {
    this.closeBlock()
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
