import { describe, expect, it } from 'vitest'
import type { StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { ComagicEventMapper, type ComagicEventSink } from '../src/event-mapper.ts'
import { buildComagicRunArgv, parseComagicLine, toRawEvents } from '../src/comagic-client.ts'

interface Captured {
  chunks: StreamChunk[]
  calls: { callId: string; name: string; args: string }[]
  results: { callId: string; output: string; isError: boolean }[]
  debug: string[]
}

function harness() {
  const captured: Captured = { chunks: [], calls: [], results: [], debug: [] }
  const sink: ComagicEventSink = {
    chunk: chunk => captured.chunks.push(chunk),
    toolCall: (callId: ToolCallId, name, args) => captured.calls.push({ callId, name, args }),
    toolResult: (callId: ToolCallId, output, isError) => captured.results.push({ callId, output, isError }),
    debug: message => captured.debug.push(message),
  }
  return { mapper: new ComagicEventMapper(sink), captured }
}

describe('Comagic CLI event translation', () => {
  it('maps the measured text-run envelope into init, thinking, text, and usage', () => {
    const lines = [
      '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"type":"step-start"}}',
      '{"type":"reasoning","timestamp":2,"sessionID":"ses_1","part":{"type":"reasoning","text":"plan"}}',
      '{"type":"text","timestamp":3,"sessionID":"ses_1","part":{"type":"text","text":"ok"}}',
      '{"type":"step_finish","timestamp":4,"sessionID":"ses_1","part":{"type":"step-finish","reason":"stop","tokens":{"total":10,"input":3,"output":2,"reasoning":1,"cache":{"write":0,"read":4}}}}',
    ]
    const events = lines.flatMap(line => parseComagicLine(line))
    expect(events.filter(event => event.type === 'init').map(event => event.type === 'init' ? event.sessionId : '')).toEqual([
      'ses_1', 'ses_1', 'ses_1', 'ses_1',
    ])
    expect(events.some(event => event.type === 'thinking' && event.text === 'plan')).toBe(true)
    expect(events.some(event => event.type === 'text' && event.text === 'ok')).toBe(true)
    const finish = events.find(event => event.type === 'step-finish')
    expect(finish?.type === 'step-finish' ? finish.usage : undefined).toEqual({
      inputTokens: 3,
      outputTokens: 2,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
      totalTokens: 10,
      reasoningTokens: 1,
    })
  })

  it('maps a completed tool_use part', () => {
    const events = toRawEvents({
      type: 'tool_use',
      sessionID: 'ses_tool',
      part: {
        type: 'tool',
        tool: 'read',
        callID: 'call-1',
        state: { status: 'completed', input: { path: 'package.json' }, output: 'name', title: 'Read' },
      },
    })
    expect(events).toContainEqual({
      type: 'tool',
      callId: 'call-1',
      name: 'read',
      args: { path: 'package.json' },
      status: 'completed',
      output: 'name',
    })
  })

  it('builds run argv with json, thinking, dir, model, agent, auto, and session', () => {
    expect(buildComagicRunArgv('comagic', {
      prompt: 'hello',
      modelId: 'comagic-gateway/deepseek-v4p1-flash',
      agent: 'build',
      cwd: '/repo',
      autoApprove: true,
      sessionId: 'ses_1',
      signal: new AbortController().signal,
    })).toEqual([
      'comagic', 'run', '--format', 'json', '--thinking', '--dir', '/repo',
      '--model', 'comagic-gateway/deepseek-v4p1-flash', '--agent', 'build',
      '--auto', '--session', 'ses_1', '--', 'hello',
    ])
  })
})

describe('ComagicEventMapper', () => {
  it('streams reasoning then text as paired blocks', () => {
    const { mapper, captured } = harness()
    mapper.handle({ type: 'thinking', text: 'plan' })
    mapper.handle({ type: 'text', text: 'answer' })
    mapper.succeed()
    expect(captured.chunks.map(chunk => chunk.type)).toEqual([
      'block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'block-end', 'finish',
    ])
  })

  it('mirrors a completed tool as call then result', () => {
    const { mapper, captured } = harness()
    mapper.handle({
      type: 'tool',
      callId: 'call-1',
      name: 'read',
      args: { path: 'a.ts' },
      status: 'completed',
      output: 'contents',
    })
    mapper.succeed()
    expect(captured.chunks.map(chunk => chunk.type)).toEqual([
      'block-start', 'tool-call-delta', 'block-end', 'finish',
    ])
    const end = captured.chunks.find(chunk => chunk.type === 'block-end')
    expect(end?.type === 'block-end' ? end.block : undefined).toEqual({
      type: 'tool-call',
      id: 'call-1',
      name: 'read',
      arguments: '{"path":"a.ts"}',
    })
    expect(captured.calls).toEqual([{ callId: 'call-1', name: 'read', args: '{"path":"a.ts"}' }])
    expect(captured.results).toEqual([{ callId: 'call-1', output: 'contents', isError: false }])
  })

  it('records usage from step_finish', () => {
    const { mapper, captured } = harness()
    mapper.handle({
      type: 'step-finish',
      reason: 'tool-calls',
      usage: { inputTokens: 1, outputTokens: 2 },
    })
    mapper.succeed()
    expect(captured.chunks.some(chunk => chunk.type === 'usage')).toBe(true)
  })
})
