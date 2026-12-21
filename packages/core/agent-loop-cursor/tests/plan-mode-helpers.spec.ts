/** Plan Mode helper coverage for Cursor review tools. */

import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  asToolCallId,
  buildPlanModeCustomTools,
  createPlanRevisionNotice,
  cursorPlanStateProjectionDefinition,
  extractPlanArg,
  isCreatePlanInvocation,
  normalizePlanMarkdown,
  runPlanReview,
} from '../src/plan-mode.ts'

const plan = '# Ship it\n\nDo the work.'
const agent = { session: {} } as Agent

function context(ask?: (request: { signal?: AbortSignal }) => Promise<AskUserQuestionAnswer>): Context {
  return {
    get: (name: string) => name === 'userQuestions' && ask !== undefined ? { ask } : undefined,
  } as Context
}

describe('cursor plan-mode helpers', () => {
  it('normalizes plan markdown and extracts tool arguments', () => {
    expect(normalizePlanMarkdown('   ')).toBe('')
    expect(normalizePlanMarkdown('# Ready\n\nGo')).toBe('# Ready\n\nGo')
    expect(normalizePlanMarkdown('No heading')).toBe('# Plan\n\nNo heading')
    expect(extractPlanArg(null)).toBeUndefined()
    expect(extractPlanArg({ plan: 1 })).toBeUndefined()
    expect(extractPlanArg({ plan: '  ' })).toBeUndefined()
    expect(extractPlanArg({ plan: 'Ship it' })).toBe('# Plan\n\nShip it')
    expect(isCreatePlanInvocation('createPlan')).toBe(true)
    expect(isCreatePlanInvocation('exit_plan_mode', 'cursor-create-plan')).toBe(true)
    expect(isCreatePlanInvocation('exit_plan_mode')).toBe(false)
    expect(asToolCallId('call-1')).toBe('call-1')
    expect(createPlanRevisionNotice('').content[0]).toMatchObject({ type: 'text' })
    expect(createPlanRevisionNotice('  add tests  ').content[0]).toMatchObject({
      text: 'The user chose to keep planning. Feedback: add tests. Revise the plan and submit it again through exit_plan_mode.',
    })
    const idle = cursorPlanStateProjectionDefinition.init()
    expect(cursorPlanStateProjectionDefinition.apply(idle, { type: 'turn/start' } as never)).toBe(idle)
    expect(cursorPlanStateProjectionDefinition.apply(idle, { type: 'plan/mode', data: { active: false } } as never)).toBe(idle)
    expect(cursorPlanStateProjectionDefinition.apply(idle, { type: 'plan/mode', data: { active: true } } as never)).toEqual({ active: true })
  })

  it('maps review answers and missing channels', async () => {
    const signal = new AbortController().signal
    await expect(runPlanReview({ ctx: context(), agent, plan, signal })).resolves.toMatchObject({ kind: 'unavailable' })
    await expect(runPlanReview({
      ctx: context(async () => ({ answers: [{ id: 'plan-review', selected: ['Approve'] }] })),
      agent, plan, signal,
    })).resolves.toEqual({ kind: 'approved', plan })
    await expect(runPlanReview({
      ctx: context(async () => ({ answers: [{ id: 'plan-review', selected: ['Keep planning'] }] })),
      agent, plan, callId: asToolCallId('call-1'), signal,
    })).resolves.toEqual({ kind: 'revise', feedback: '' })
    await expect(runPlanReview({
      ctx: context(async () => ({ answers: [] })),
      agent, plan, signal,
    })).resolves.toEqual({ kind: 'revise', feedback: '' })
    await expect(runPlanReview({
      ctx: context(async () => ({ answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'more tests' }] })),
      agent, plan, signal,
    })).resolves.toEqual({ kind: 'revise', feedback: 'more tests' })
    await expect(runPlanReview({
      ctx: context(async () => { throw new UserQuestionError('dismissed', 'ASK_CANCELLED') }),
      agent, plan, signal,
    })).resolves.toEqual({ kind: 'dismissed' })
    await expect(runPlanReview({
      ctx: context(async () => { throw new UserQuestionError('no ui', 'NO_PROVIDER') }),
      agent, plan, signal,
    })).resolves.toEqual({ kind: 'unavailable', reason: 'no ui' })
    await expect(runPlanReview({
      ctx: context(async () => { throw new Error('boom') }),
      agent, plan, signal,
    })).rejects.toThrow('boom')
  })

  it('covers custom-tool validation and question failures', async () => {
    const onApproved = vi.fn()
    const onDismissed = vi.fn()
    const onRevise = vi.fn()
    const tools = buildPlanModeCustomTools({
      ctx: context(async () => ({ answers: [{ id: 'plan-review', selected: ['Approve'] }] })),
      agent,
      signal: new AbortController().signal,
      resolveLoggedCallId: () => undefined,
      onInteractiveWaitStart: () => undefined,
      onInteractiveWaitEnd: () => undefined,
      onApproved,
      onDismissed,
      onRevise,
    })
    await expect(tools.exit_plan_mode!.execute({ plan: 'no heading' }, {})).resolves.toMatchObject({ isError: true })
    await expect(tools.exit_plan_mode!.execute({ plan }, {})).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('Plan approved') }],
    })
    expect(onApproved).toHaveBeenCalledOnce()

    const asking = buildPlanModeCustomTools({
      ctx: context(),
      agent,
      signal: new AbortController().signal,
      resolveLoggedCallId: () => undefined,
      onInteractiveWaitStart: () => undefined,
      onInteractiveWaitEnd: () => undefined,
      onApproved,
      onDismissed,
      onRevise,
    })
    await expect(asking.ask_user_question!.execute({ questions: [] }, {})).resolves.toMatchObject({ isError: true })
    await expect(asking.ask_user_question!.execute({
      questions: [{ question: 'Pick one', options: ['A', { label: 'B', description: 'bee' }] }],
    }, {})).resolves.toMatchObject({ isError: true })

    const reviewing = (ask: (request: { signal?: AbortSignal }) => Promise<AskUserQuestionAnswer>) =>
      buildPlanModeCustomTools({
        ctx: context(ask),
        agent,
        signal: new AbortController().signal,
        resolveLoggedCallId: raw => raw === undefined ? undefined : asToolCallId(raw),
        onInteractiveWaitStart: () => undefined,
        onInteractiveWaitEnd: () => undefined,
        onApproved,
        onDismissed,
        onRevise,
      })
    await reviewing(async () => { throw new UserQuestionError('dismissed', 'ASK_CANCELLED') })
      .exit_plan_mode!.execute({ plan }, { toolCallId: 'call-1', signal: new AbortController().signal })
    expect(onDismissed).toHaveBeenCalledOnce()
    await reviewing(async () => ({ answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'more' }] }))
      .exit_plan_mode!.execute({ plan }, { toolCallId: 'call-2' })
    expect(onRevise).toHaveBeenCalledOnce()
    await reviewing(async () => ({ answers: [{ id: 'plan-review', selected: ['Keep planning'] }] }))
      .exit_plan_mode!.execute({ plan }, { toolCallId: 'call-3' })
    expect(onRevise).toHaveBeenCalledTimes(2)
    await expect(reviewing(async () => { throw new UserQuestionError('no ui', 'NO_PROVIDER') })
      .exit_plan_mode!.execute({ plan }, {})).resolves.toMatchObject({ isError: true })

    const questions = reviewing(async () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
    await expect(questions.ask_user_question!.execute({
      questions: [
        { id: 'q1', header: 'H', detail: 'D', question: 'Pick', multiSelect: true, options: ['A', { label: '' }, 1] },
        { id: 'q1', question: 'Again' },
        { question: '' },
      ],
    }, { signal: new AbortController().signal })).resolves.toMatchObject({ isError: true })
    await expect(questions.ask_user_question!.execute({
      questions: [{ question: 'Pick', options: ['', { label: '' }, 1] }],
    }, {})).resolves.toMatchObject({ content: [{ type: 'text' }] })
    await expect(questions.ask_user_question!.execute({
      questions: [{ id: 'q1', header: 'H', detail: 'D', question: 'Pick', multiSelect: true, options: ['A'] }],
    }, {})).resolves.toMatchObject({ content: [{ type: 'text' }] })
    await expect(reviewing(async () => { throw new UserQuestionError('dismissed', 'ASK_CANCELLED') })
      .ask_user_question!.execute({ questions: [{ question: 'Pick' }] }, {})).resolves.toMatchObject({ isError: true })
    await expect(reviewing(async () => { throw new UserQuestionError('no ui', 'NO_PROVIDER') })
      .ask_user_question!.execute({ questions: [{ question: 'Pick' }] }, {})).resolves.toMatchObject({ isError: true })
    await expect(reviewing(async () => { throw new UserQuestionError('aborted', 'ASK_ABORTED') })
      .ask_user_question!.execute({ questions: [{ question: 'Pick' }] }, {})).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    await expect(reviewing(async () => { throw new Error('boom') })
      .ask_user_question!.execute({ questions: [{ question: 'Pick' }] }, {})).rejects.toThrow('boom')
  })
})
