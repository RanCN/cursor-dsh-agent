import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import type { ContentBlock, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { CursorEventMapper, sanitizeToolResultForLog, type CursorEventSink } from '../src/event-mapper.ts'
import type { CursorRawEvent } from '../src/cursor-client.ts'

interface Captured {
  chunks: StreamChunk[]
  calls: { callId: string; name: string; args: string }[]
  results: { callId: string; output: string; isError: boolean }[]
  debug: string[]
}

function harness() {
  const captured: Captured = { chunks: [], calls: [], results: [], debug: [] }
  const sink: CursorEventSink = {
    chunk: chunk => captured.chunks.push(chunk),
    toolCall: (callId: ToolCallId, name, args) => captured.calls.push({ callId, name, args }),
    toolResult: (callId: ToolCallId, output, isError) => captured.results.push({ callId, output, isError }),
    debug: message => captured.debug.push(message),
  }
  return { mapper: new CursorEventMapper(sink), captured }
}

const blockText = (block: ContentBlock): string => block.type === 'text' ? block.text : ''

describe('CursorEventMapper', () => {
  it('EM-01 streams text as one block with paired start and end', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: 'Hello' })
    mapper.succeed()
    expect(captured.chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hello' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? blockText(end.block) : undefined).toBe('Hello')
  })

  it('EM-02 closes reasoning before opening text with a higher index', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'thinking', text: 'plan' })
    mapper.handle({ type: 'text', text: 'answer' })
    mapper.succeed()
    expect(captured.chunks.map(chunk => chunk.type)).toEqual([
      'block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'block-end', 'finish',
    ])
    const starts = captured.chunks.filter(chunk => chunk.type === 'block-start')
    expect(starts.map(start => start.type === 'block-start' ? [start.index, start.blockType] : undefined))
      .toEqual([[0, 'reasoning'], [1, 'text']])
  })

  it('EM-03 emits only the unseen suffix of cumulative snapshots', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: 'Hel' })
    mapper.handle({ type: 'text', text: 'Hello' })
    mapper.succeed()
    const deltas = captured.chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : [])
    expect(deltas).toEqual(['Hel', 'lo'])
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? blockText(end.block) : undefined).toBe('Hello')
  })

  it('EM-03b appends incremental fragments without inserting separators', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: '工作' })
    mapper.handle({ type: 'text', text: '区根目录' })
    mapper.succeed()
    const deltas = captured.chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : [])
    expect(deltas).toEqual(['工作', '区根目录'])
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? blockText(end.block) : undefined).toBe('工作区根目录')
  })

  it('EM-03c preserves repeated short incremental tokens matching the opening character (e.g. backticks and asterisks)', () => {
    const { mapper, captured } = harness()
    for (const token of ['`', 'dsh', '`', ' and ', '`', 'cursor-web', '`']) {
      mapper.handle({ type: 'text', text: token })
    }
    mapper.succeed()
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? blockText(end.block) : undefined).toBe('`dsh` and `cursor-web`')

    const bold = harness()
    for (const token of ['*', '*', 'bold', '*', '*']) {
      bold.mapper.handle({ type: 'text', text: token })
    }
    bold.mapper.succeed()
    const boldEnd = bold.captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(boldEnd?.type === 'block-end' ? blockText(boldEnd.block) : undefined).toBe('**bold**')
  })

  it('EM-03d ignores exact replays after entering cumulative snapshot mode', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: 'Hel' })
    mapper.handle({ type: 'text', text: 'Hello' })
    mapper.handle({ type: 'text', text: 'Hello' })
    mapper.handle({ type: 'text', text: 'Hello!' })
    mapper.succeed()
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? blockText(end.block) : undefined).toBe('Hello!')
  })

  it('EM-04c advertises batched tool-starts as tool-call blocks before beforeToolCall and toolCall', () => {
    const order: string[] = []
    const toolBlocks: ContentBlock[] = []
    const mapper = new CursorEventMapper({
      chunk: (chunk) => {
        order.push(`chunk:${chunk.type}`)
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') toolBlocks.push(chunk.block)
      },
      beforeToolCall: () => { order.push('beforeToolCall') },
      toolCall: (id) => { order.push(`toolCall:${id}`) },
      toolResult: () => undefined,
      debug: () => undefined,
    })
    mapper.handle({
      type: 'tool-starts',
      calls: [
        { callId: 'c-a', name: 'read', args: { path: 'a.ts' } },
        { callId: 'c-b', name: 'grep', args: { q: 'x' } },
      ],
    })
    expect(toolBlocks).toEqual([
      { type: 'tool-call', id: 'c-a', name: 'read', arguments: '{"path":"a.ts"}' },
      { type: 'tool-call', id: 'c-b', name: 'grep', arguments: '{"q":"x"}' },
    ])
    const flushIndex = order.indexOf('beforeToolCall')
    expect(flushIndex).toBeGreaterThan(-1)
    expect(order.indexOf('toolCall:c-a')).toBeGreaterThan(flushIndex)
    expect(order.indexOf('toolCall:c-b')).toBeGreaterThan(flushIndex)
  })

  it('EM-04 mirrors a complete tool lifecycle', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'tool-start', callId: 'c1', name: 'read', args: { path: 'a.ts' } })
    mapper.handle({ type: 'tool-end', callId: 'c1', name: 'read', result: { text: 'x' }, isError: false })
    mapper.succeed()
    expect(captured.calls).toEqual([{ callId: 'c1', name: 'read', args: '{"path":"a.ts"}' }])
    expect(captured.results).toEqual([{ callId: 'c1', output: '{"text":"x"}', isError: false }])
  })

  it('EM-04b mirrors a failed tool and synthesizes a missing start', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'tool-end', callId: 'c2', name: 'shell', result: undefined, isError: true })
    mapper.succeed()
    expect(captured.calls.map(call => call.callId)).toEqual(['c2'])
    expect(captured.results).toEqual([{ callId: 'c2', output: 'Error: the tool failed.', isError: true }])
  })

  it('EM-05 settles unfinished tools as errors when the stream fails', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'tool-start', callId: 'c3', name: 'edit', args: {} })
    mapper.fail({ message: 'boom', code: 'TRANSPORT' })
    expect(captured.results).toEqual([
      { callId: 'c3', output: 'Error: the Cursor run failed before this tool reported a result.', isError: true },
    ])
    expect(captured.chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'TRANSPORT' } } })
  })

  it('EM-05b settles unfinished tools as errors on cancellation', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'tool-start', callId: 'c4', name: 'edit', args: {} })
    mapper.abort({ message: 'cancelled', code: 'ABORTED' })
    expect(captured.results[0]?.isError).toBe(true)
    expect(captured.chunks.at(-1)?.type).toBe('finish')
  })

  it('EM-06 skips unknown events without throwing', () => {
    const { mapper, captured } = harness()
    expect(() => {
      mapper.handle({ type: 'ignored', sdkType: 'future-event' } satisfies CursorRawEvent)
      mapper.succeed()
    }).not.toThrow()
    expect(captured.debug).toEqual(['cursor event "future-event" is not mirrored'])
  })

  it('EM-07 maps Cursor usage into disjoint token counters', () => {
    const { mapper, captured } = harness()
    mapper.handle({
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 20, reasoningTokens: 1 },
    })
    mapper.succeed()
    expect(captured.chunks[0]).toEqual({
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 20, reasoningTokens: 1 },
    })
  })

  it('starts a new text block when a later step sends unrelated text', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: 'first' })
    mapper.handle({ type: 'tool-start', callId: 'c5', name: 'read', args: {} })
    mapper.handle({ type: 'tool-end', callId: 'c5', name: 'read', result: 'ok', isError: false })
    mapper.handle({ type: 'text', text: 'second' })
    mapper.succeed()
    const deltas = captured.chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : [])
    expect(deltas.join('')).toContain('first')
    expect(deltas.join('')).toContain('second')
  })

  it('ignores every event after the terminal finish', () => {
    const { mapper, captured } = harness()
    mapper.succeed()
    mapper.handle({ type: 'text', text: 'late' })
    expect(captured.chunks).toHaveLength(1)
  })

  it('EM-08 turns status ERROR into an error finish instead of stop', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'tool-start', callId: 'c6', name: 'shell', args: {} })
    mapper.handle({ type: 'status', status: 'ERROR', message: 'quota exhausted' })
    mapper.succeed()
    expect(captured.results[0]?.isError).toBe(true)
    expect(captured.chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'quota exhausted', code: 'TRANSPORT' } },
    })
  })

  it('EM-08b maps status EXPIRED to a TIMEOUT failure', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'status', status: 'EXPIRED', message: 'session expired' })
    mapper.succeed()
    expect(captured.chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'session expired', code: 'TIMEOUT' } },
    })
  })

  it('EM-08c invokes beforeToolCall after closing preceding text and before toolCall', () => {
    const order: string[] = []
    const mapper = new CursorEventMapper({
      chunk: (chunk) => { order.push(`chunk:${chunk.type}`) },
      beforeToolCall: () => { order.push('beforeToolCall') },
      toolCall: (_id, name) => { order.push(`toolCall:${name}`) },
      toolResult: (_id, _out, isError) => { order.push(`toolResult:${String(isError)}`) },
      debug: () => undefined,
    })
    mapper.handle({ type: 'text', text: 'checking' })
    mapper.handle({ type: 'tool-start', callId: 'c7', name: 'read', args: {} })
    mapper.handle({ type: 'tool-end', callId: 'c7', name: 'read', result: 'ok', isError: false })
    mapper.succeed()
    expect(order.indexOf('chunk:block-end')).toBeLessThan(order.indexOf('beforeToolCall'))
    expect(order.indexOf('beforeToolCall')).toBeLessThan(order.indexOf('toolCall:read'))
  })

  it('fails a Cursor CANCELLED status on a normal succeed', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'status', status: 'CANCELLED' })
    mapper.succeed()
    expect(captured.chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'Cursor run was cancelled', code: 'ABORTED' } },
    })
  })

  it('stops cleanly when this loop cancelled the run after a plan-review dismissal', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'text', text: 'plan ready' })
    mapper.handle({ type: 'status', status: 'CANCELLED' })
    mapper.succeedLocalCancel()
    mapper.succeedLocalCancel()
    expect(captured.chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(captured.chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
  })

  it('still fails a Cursor status error after a local plan-review cancel', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'status', status: 'ERROR', message: 'transport down' })
    mapper.handle({ type: 'status', status: 'CANCELLED' })
    mapper.succeedLocalCancel()
    expect(captured.chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'transport down', code: 'TRANSPORT' } },
    })
  })

  it('preserves structured Cursor errorCode and maps RESOURCE_EXHAUSTED to RATE_LIMIT', () => {
    const { mapper, captured } = harness()
    mapper.handle({
      type: 'status',
      status: 'ERROR',
      errorCode: '[RESOURCE_EXHAUSTED] Unable to reach the model provider',
      message: 'Unable to reach the model provider',
    })
    mapper.succeed()
    expect(mapper.terminalErrorCode).toBe('[RESOURCE_EXHAUSTED] Unable to reach the model provider')
    expect(captured.chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'Unable to reach the model provider', code: 'RATE_LIMIT' },
      },
    })
  })

  it('sanitizes raw binary Buffers and oversized base64 payloads before mirroring tool/result', () => {
    const rawBuffer = Buffer.alloc(12_345, 9)
    const sanitized = sanitizeToolResultForLog({
      status: 'success',
      value: {
        content: [
          { text: { text: 'Took a screenshot.' } },
          { image: { data: rawBuffer } },
          { image: { data: { type: 'Buffer', data: [137, 80, 78, 71] } } },
          { type: 'image', mimeType: 'image/jpeg', data: 'A'.repeat(8_000) },
        ],
      },
    })
    expect(sanitized.omittedBytes).toBe(12_345 + 4 + 6_000)
    const json = JSON.stringify(sanitized.value)
    expect(json).toContain('Took a screenshot.')
    expect(json).toContain('"omittedBytes":12345')
    expect(json).toContain('"omittedBytes":4')
    expect(json).toContain('[binary data omitted: 6000 bytes]')
    expect(json.length).toBeLessThan(400)
  })
})
