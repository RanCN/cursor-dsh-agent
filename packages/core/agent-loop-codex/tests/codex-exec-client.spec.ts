import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { CodexThreadMissingError } from '../src/codex-client.ts'
import {
  CodexExecSignalError,
  OfficialCodexExecBackend,
  PENDING_EXEC_THREAD_ID,
  buildCodexExecArgv,
  extractCodexExecInputs,
  isCodexExecSigkillError,
  translateCodexExecEvent,
} from '../src/codex-exec-client.ts'
import { CodexEventMapper } from '../src/event-mapper.ts'

describe('codex exec client helpers', () => {
  it('builds fresh and resumed argv with permissions, effort, and images', () => {
    const fresh = buildCodexExecArgv({
      command: 'codex',
      extraArgs: ['--profile', 'dev'],
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      effort: 'high',
      summary: 'concise',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
      imagePaths: ['/tmp/a.png'],
    })
    expect(fresh).toEqual([
      'codex', '--profile', 'dev', 'exec', '--json', '--skip-git-repo-check',
      '-C', '/repo', '-m', 'gpt-6.3-astra',
      '-c', 'model_reasoning_effort=high',
      '-c', 'model_reasoning_summary=concise',
      '--approve-for-me',
      '-i', '/tmp/a.png',
      '-',
    ])

    const resumed = buildCodexExecArgv({
      command: 'codex',
      extraArgs: [],
      threadId: '01a2b684-1c89-7dd0-8ebb-837be9876e65',
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      effort: 'low',
      summary: 'auto',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
      imagePaths: [],
    })
    expect(resumed).toEqual([
      'codex', 'exec', 'resume', '--json', '--skip-git-repo-check',
      '-m', 'gpt-6.3-astra',
      '-c', 'model_reasoning_effort=low',
      '-c', 'approval_policy=on-request',
      '-c', 'approvals_reviewer=auto_review',
      '-c', 'sandbox_mode=workspace-write',
      '01a2b684-1c89-7dd0-8ebb-837be9876e65', '-',
    ])
  })

  it('extracts stdin prompt text and local image paths', () => {
    const extracted = extractCodexExecInputs([
      { type: 'text', text: 'first line', text_elements: [] },
      { type: 'localImage', path: '/tmp/img1.png' },
      { type: 'text', text: 'second line', text_elements: [] },
    ])
    expect(extracted).toEqual({
      prompt: 'first line\n\nsecond line',
      imagePaths: ['/tmp/img1.png'],
    })
  })

  it('translates snake_case JSONL events into CodexRawEvents aligned with CodexEventMapper', () => {
    expect(translateCodexExecEvent({ type: 'thread.started', thread_id: 'thr_exec_1' }))
      .toEqual([{ type: 'thread-started', threadId: 'thr_exec_1' }])

    const started = translateCodexExecEvent({
      type: 'item.started',
      item: {
        id: 'item_2',
        type: 'command_execution',
        command: '/bin/zsh -lc "echo hi"',
        aggregated_output: '',
        exit_code: null,
        status: 'in_progress',
      },
    })
    const completed = translateCodexExecEvent({
      type: 'item.completed',
      item: {
        id: 'item_2',
        type: 'command_execution',
        command: '/bin/zsh -lc "echo hi"',
        aggregated_output: 'hi\n',
        exit_code: 0,
        status: 'completed',
      },
    })
    const wrapper = translateCodexExecEvent({
      type: 'item.started',
      item: { id: 'item_1', type: 'tool_call', tool: 'exec' },
    })
    expect(wrapper[0]?.type).toBe('ignored')

    const done = translateCodexExecEvent({
      type: 'turn.completed',
      usage: {
        input_tokens: 1000,
        cached_input_tokens: 400,
        output_tokens: 50,
        reasoning_output_tokens: 10,
      },
    })
    expect(done).toHaveLength(2)
    expect(done[0]).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 1000,
        outputTokens: 50,
        cacheReadTokens: 400,
        reasoningTokens: 10,
        totalTokens: 1050,
      },
    })
    expect(done[1]).toEqual({ type: 'turn-completed', status: 'completed' })

    const calls: string[] = []
    const results: string[] = []
    const mapper = new CodexEventMapper({
      chunk: () => {},
      toolCall: (_id, name) => { calls.push(name) },
      toolResult: (_id, output) => { results.push(output) },
      debug: () => {},
    })
    for (const ev of [...started, ...completed, ...done]) mapper.handle(ev)
    expect(calls).toEqual(['bash'])
    expect(results).toEqual(['hi\n'])
  })

  it('spawns per-turn subprocesses and surfaces CodexThreadMissingError on missing resume thread', async () => {
    const spawns: SubprocessSpawnSpec[] = []
    let nextOutput: { stdout: string; stderr?: string; exitCode: number } = {
      stdout: [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_real_99' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'OK' } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
      ].join('\n') + '\n',
      exitCode: 0,
    }

    const ctx = new Context()
    ctx.provide('subprocess', {
      spawn: (spec: SubprocessSpawnSpec): SubprocessHandle => {
        spawns.push(spec)
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const current = nextOutput
        queueMicrotask(() => {
          if (current.stderr) stderr.end(current.stderr)
          else stderr.end()
          stdout.end(current.stdout)
        })
        return {
          stdin: undefined,
          stdout,
          stderr,
          control: undefined,
          collected: {},
          done: Promise.resolve({ exitCode: current.exitCode, signal: null }),
          terminate: () => {},
          waitForExit: () => Promise.resolve(true),
        }
      },
    } as never)

    const backend = new OfficialCodexExecBackend(ctx, {
      command: 'codex',
      extraArgs: [],
      stallTimeoutMs: 0,
      disposeGraceMs: 50,
    })

    const ac = new AbortController()
    const pendingId = await backend.startThread({
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
    }, ac.signal)
    expect(pendingId).toBe(PENDING_EXEC_THREAD_ID)

    const handle = await backend.startTurn({
      threadId: pendingId,
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      summary: 'auto',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
      signal: ac.signal,
    })
    const events = []
    for await (const ev of handle.stream()) events.push(ev)
    expect(events.some(e => e.type === 'thread-started' && e.threadId === 'thr_real_99')).toBe(true)
    expect(spawns[0]?.argv.slice(0, 3)).toEqual(['codex', 'exec', '--json'])

    nextOutput = {
      stdout: '',
      stderr: 'Error: thread "thr_gone" not found\n',
      exitCode: 1,
    }
    const missingHandle = await backend.startTurn({
      threadId: 'thr_gone',
      input: [{ type: 'text', text: 'continue', text_elements: [] }],
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      summary: 'auto',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
      signal: ac.signal,
    })
    await expect((async () => {
      for await (const _ev of missingHandle.stream()) {
        // Drain stream until missing-thread rejection.
      }
    })()).rejects.toBeInstanceOf(CodexThreadMissingError)
    expect(spawns[1]?.argv.slice(0, 4)).toEqual(['codex', 'exec', 'resume', '--json'])
    await backend.dispose()
  })

  it('throws CodexExecSignalError with exitSignal when codex exec terminates via SIGKILL or SIGTERM', async () => {
    let nextOutcome: SubprocessOutcome = { exitCode: null, signal: 'SIGKILL' }
    const ctx = new Context()
    ctx.provide('subprocess', {
      spawn: (): SubprocessHandle => {
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const current = nextOutcome
        queueMicrotask(() => {
          stderr.end()
          stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr_kill_1' })}\n`)
        })
        return {
          stdin: undefined,
          stdout,
          stderr,
          control: undefined,
          collected: {},
          done: Promise.resolve(current),
          terminate: () => {},
          waitForExit: () => Promise.resolve(true),
        }
      },
    } as never)

    const backend = new OfficialCodexExecBackend(ctx, {
      command: 'codex',
      extraArgs: [],
      stallTimeoutMs: 0,
      disposeGraceMs: 50,
    })

    const ac = new AbortController()
    const runAndCatch = async (): Promise<unknown> => {
      const handle = await backend.startTurn({
        threadId: PENDING_EXEC_THREAD_ID,
        input: [{ type: 'text', text: 'run task', text_elements: [] }],
        cwd: '/repo',
        model: 'gpt-6.3-astra',
        summary: 'auto',
        permissionMode: 'approve-for-me',
        sandbox: 'workspace-write',
        signal: ac.signal,
      })
      try {
        for await (const _ev of handle.stream()) {
          // Drain until exit error.
        }
      } catch (error: unknown) {
        return error
      }
      return undefined
    }

    const sigkillErr = await runAndCatch()
    expect(sigkillErr).toBeInstanceOf(CodexExecSignalError)
    expect(isCodexExecSigkillError(sigkillErr)).toBe(true)
    expect((sigkillErr as CodexExecSignalError).exitSignal).toBe('SIGKILL')
    expect((sigkillErr as CodexExecSignalError).message).toContain('Codex exec exited (code=null, signal=SIGKILL)')

    nextOutcome = { exitCode: null, signal: 'SIGTERM' }
    const sigtermErr = await runAndCatch()
    expect(sigtermErr).toBeInstanceOf(CodexExecSignalError)
    expect(isCodexExecSigkillError(sigtermErr)).toBe(false)
    expect((sigtermErr as CodexExecSignalError).exitSignal).toBe('SIGTERM')
    await backend.dispose()
  })
})
