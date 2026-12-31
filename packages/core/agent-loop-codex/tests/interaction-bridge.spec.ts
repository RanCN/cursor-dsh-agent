import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionRequest, AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  createCodexInteractionHandler,
  mapCodexQuestions,
  toCodexUserInputResponse,
} from '../src/interaction-bridge.ts'

function createCtxWithQuestions(responder: (req: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>) {
  const ctx = new Context()
  ctx.provide('userQuestions', { ask: responder } as never)
  return ctx
}

describe('Codex interaction bridge', () => {
  it('maps Codex requestUserInput questions to DSH userQuestions and back', async () => {
    const asked: AskUserQuestionRequest[] = []
    const ctx = createCtxWithQuestions(async (req) => {
      asked.push(req)
      return {
        answers: [{ id: 'q1', selected: ['Option A'] }],
      }
    })
    let pauses = 0
    let resumes = 0
    const handler = createCodexInteractionHandler({
      ctx,
      agent: {} as Agent,
      permissionMode: 'approve-for-me',
      signal: new AbortController().signal,
      onInteractiveWaitStart: () => { pauses += 1 },
      onInteractiveWaitEnd: () => { resumes += 1 },
    })

    const response = await handler({
      method: 'item/tool/requestUserInput',
      params: {
        itemId: 'req-1',
        questions: [{
          id: 'q1',
          header: 'Scope',
          question: 'Which approach?',
          options: [{ label: 'Option A', description: 'Fast path' }],
        }],
      },
    })

    expect(pauses).toBe(1)
    expect(resumes).toBe(1)
    expect(asked[0]?.questions[0]).toMatchObject({ id: 'q1', header: 'Scope', question: 'Which approach?' })
    expect(response).toEqual({
      answers: { q1: { answers: ['Option A'] } },
    })
  })

  it('bridges command approval requests into userQuestions under on-request mode', async () => {
    const ctx = createCtxWithQuestions(async () => ({
      answers: [{ id: 'approval', selected: ['Allow for session'] }],
    }))
    const handler = createCodexInteractionHandler({
      ctx,
      agent: {} as Agent,
      permissionMode: 'on-request',
      signal: new AbortController().signal,
      onInteractiveWaitStart: () => {},
      onInteractiveWaitEnd: () => {},
    })

    const response = await handler({
      method: 'item/commandExecution/requestApproval',
      params: {
        command: 'rm -rf dist',
        cwd: '/repo',
        availableDecisions: ['accept', 'acceptForSession', 'decline'],
      },
    })

    expect(response).toEqual({ decision: 'acceptForSession' })
  })

  it('declines client approval requests automatically under never mode', async () => {
    const ctx = new Context()
    const handler = createCodexInteractionHandler({
      ctx,
      agent: {} as Agent,
      permissionMode: 'never',
      signal: new AbortController().signal,
      onInteractiveWaitStart: () => {},
      onInteractiveWaitEnd: () => {},
    })

    const response = await handler({
      method: 'item/fileChange/requestApproval',
      params: { availableDecisions: ['accept', 'decline'] },
    })
    expect(response).toEqual({ decision: 'decline' })
  })

  it('normalizes duplicate question ids and combines selected + custom answers', () => {
    const mapped = mapCodexQuestions([
      { id: 'dup', question: 'First?' },
      { id: 'dup', question: 'Second?' },
    ])
    expect(mapped.map(q => q.id)).toEqual(['dup', 'dup-2'])
    expect(toCodexUserInputResponse({
      answers: [{ id: 'dup', selected: ['A'], custom: 'Extra note' }],
    })).toEqual({
      answers: { dup: { answers: ['A', 'Extra note'] } },
    })
  })
})
