/** Process-local plan-review settlement used by `/plan approve`. */

import { describe, expect, it } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  PLAN_REVIEW_APPROVE_ANSWER,
  approveHeldPlanReview,
  askPlanReview,
  holdPlanReview,
} from '../src/pending-plan-review.ts'
import type { AskUserQuestionAnswer } from '../src/types.ts'

function session(): Session {
  return {} as Session
}

const KEEP: AskUserQuestionAnswer = { answers: [{ id: 'plan-review', selected: ['Keep planning'] }] }

describe('pending plan review', () => {
  it('settles only the current held review', () => {
    const current = session()
    expect(approveHeldPlanReview(current)).toBe(false)
    let approved = 0
    const release = holdPlanReview(current, () => { approved += 1 })
    const stale = holdPlanReview(current, () => { approved += 10 })
    release()
    expect(approveHeldPlanReview(current)).toBe(true)
    expect(approved).toBe(10)
    stale()
    expect(approveHeldPlanReview(current)).toBe(false)
  })

  it('returns the UI answer when the review settles first', async () => {
    const current = session()
    await expect(askPlanReview(current, new AbortController().signal, async () => KEEP)).resolves.toEqual(KEEP)
    expect(approveHeldPlanReview(current)).toBe(false)
  })

  it('lets /plan approve settle a waiting review and abort the UI ask', async () => {
    const current = session()
    const pending = askPlanReview(current, new AbortController().signal, signal => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    }))
    expect(approveHeldPlanReview(current)).toBe(true)
    await expect(pending).resolves.toEqual(PLAN_REVIEW_APPROVE_ANSWER)
  })

  it('propagates a UI failure when no command approved the review', async () => {
    const current = session()
    await expect(askPlanReview(current, new AbortController().signal, async () => {
      throw new Error('dismissed')
    })).rejects.toThrow('dismissed')
  })
})
