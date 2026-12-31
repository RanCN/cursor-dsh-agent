import { describe, expect, it } from 'vitest'
import type { StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  CodexEventMapper,
  describeCommandExecution,
  parseUnifiedDiffToHunk,
  sanitizePayloadForLog,
} from '../src/event-mapper.ts'

function createSink() {
  const chunks: StreamChunk[] = []
  const calls: { callId: ToolCallId; name: string; argsJson: string }[] = []
  const results: { callId: ToolCallId; output: string; isError: boolean; meta?: JsonValue }[] = []
  let beforeToolCalls = 0
  return {
    chunks,
    calls,
    results,
    get beforeToolCalls() { return beforeToolCalls },
    sink: {
      chunk: (chunk: StreamChunk) => { chunks.push(chunk) },
      beforeToolCall: () => { beforeToolCalls += 1 },
      toolCall: (callId: ToolCallId, name: string, argsJson: string) => {
        calls.push({ callId, name, argsJson })
      },
      toolResult: (callId: ToolCallId, output: string, isError: boolean, meta?: JsonValue) => {
        results.push({ callId, output, isError, ...meta === undefined ? {} : { meta } })
      },
      debug: () => {},
    },
  }
}

describe('CodexEventMapper', () => {
  it('aligns commandExecution items to native DSH bash TerminalBlock calls', () => {
    const rec = createSink()
    const mapper = new CodexEventMapper(rec.sink)
    mapper.handle({ type: 'text-delta', itemId: 'msg-1', text: 'Checking tests...' })
    mapper.handle({
      type: 'item-started',
      item: {
        type: 'commandExecution',
        id: 'cmd-1',
        command: 'pnpm test',
        cwd: '/repo/app',
        commandActions: [{ type: 'unknown', command: 'pnpm test' }],
      },
    })
    mapper.handle({ type: 'command-output-delta', itemId: 'cmd-1', delta: 'FAIL 1 test' })
    mapper.handle({
      type: 'item-completed',
      item: {
        type: 'commandExecution',
        id: 'cmd-1',
        command: 'pnpm test',
        cwd: '/repo/app',
        status: 'failed',
        exitCode: 1,
        aggregatedOutput: 'FAIL 1 test',
      },
    })
    mapper.handle({ type: 'turn-completed', status: 'completed' })

    expect(rec.beforeToolCalls).toBe(1)
    expect(rec.calls[0]?.name).toBe('bash')
    expect(JSON.parse(rec.calls[0]!.argsJson)).toEqual({
      command: 'pnpm test',
      description: 'pnpm test',
      workdir: '/repo/app',
    })
    expect(rec.results[0]).toMatchObject({
      callId: 'cmd-1',
      output: 'FAIL 1 test\n[exit code: 1]',
      isError: false,
      meta: { cwd: '/repo/app' },
    })
  })

  it('aligns fileChange items to native DSH edit DiffBlock metadata', () => {
    const rec = createSink()
    const mapper = new CodexEventMapper(rec.sink)
    mapper.handle({
      type: 'item-started',
      item: {
        type: 'fileChange',
        id: 'fc-1',
        changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '' }],
      },
    })
    mapper.handle({
      type: 'item-completed',
      item: {
        type: 'fileChange',
        id: 'fc-1',
        status: 'completed',
        changes: [{
          path: 'src/a.ts',
          kind: { type: 'update' },
          diff: '@@ -1,2 +1,2 @@\n const x = 1\n-const y = 2\n+const y = 3',
        }],
      },
    })
    mapper.handle({ type: 'turn-completed', status: 'completed' })

    expect(rec.calls[0]?.name).toBe('edit')
    expect(rec.results[0]?.isError).toBe(false)
    expect(rec.results[0]?.meta).toEqual({
      diffs: [{
        path: 'src/a.ts',
        oldText: 'const x = 1\nconst y = 2',
        newText: 'const x = 1\nconst y = 3',
      }],
    })
  })

  it('deduplicates raw reasoning text when reasoning summary deltas already arrived', () => {
    const rec = createSink()
    const mapper = new CodexEventMapper(rec.sink)
    mapper.handle({ type: 'reasoning-summary-delta', itemId: 'r-1', text: 'Summary thought' })
    mapper.handle({ type: 'reasoning-text-delta', itemId: 'r-1', text: 'Raw duplicate' })
    mapper.handle({ type: 'turn-completed', status: 'completed' })

    const reasoningDeltas = rec.chunks.filter(c => c.type === 'reasoning-delta')
    expect(reasoningDeltas).toHaveLength(1)
    expect(reasoningDeltas[0]).toMatchObject({ text: 'Summary thought' })
  })

  it('collects plan text from plan-delta and completed plan items', () => {
    const rec = createSink()
    const mapper = new CodexEventMapper(rec.sink)
    mapper.handle({ type: 'plan-delta', itemId: 'p-1', text: '# Plan\n\nStep 1' })
    mapper.handle({ type: 'item-completed', item: { type: 'plan', id: 'p-1', text: '# Final Plan\n\nStep 1' } })
    mapper.handle({ type: 'turn-completed', status: 'completed' })

    expect(mapper.collectedPlan).toBe('# Final Plan\n\nStep 1')
  })

  it('sanitizes oversized base64 strings and serialized buffers', () => {
    const huge = 'A'.repeat(5_000)
    const sanitized = sanitizePayloadForLog({
      img: huge,
      buf: { type: 'Buffer', data: [1, 2, 3, 4] },
      ok: 'hello',
    })
    expect(sanitized).toEqual({
      img: '[binary data omitted: 5000 chars]',
      buf: '[binary buffer omitted: 4 bytes]',
      ok: 'hello',
    })
  })

  it('formats command action descriptions and parses add diffs cleanly', () => {
    expect(describeCommandExecution('cat foo.ts', [{ type: 'read', path: 'foo.ts' }])).toBe('Read foo.ts')
    expect(parseUnifiedDiffToHunk('new.ts', { type: 'add' }, '@@ -0,0 +1,2 @@\n+line1\n+line2')).toEqual({
      path: 'new.ts',
      oldText: null,
      newText: 'line1\nline2',
    })
  })
})
