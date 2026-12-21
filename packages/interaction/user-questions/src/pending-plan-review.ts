/**
 * Process-local registry of in-flight plan reviews. `/plan approve` settles a
 * waiting review through this map so native `exit_plan_mode` and the Cursor
 * loop share one approval path without a live service lookup.
 *
 * @module @deepseek-ai/dsh-user-questions/pending-plan-review
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionAnswer } from './types.ts'

const pending = new WeakMap<Session, () => void>()

/** Approve answer used when `/plan approve` settles a waiting review. */
export const PLAN_REVIEW_APPROVE_ANSWER: AskUserQuestionAnswer = {
  answers: [{ id: 'plan-review', selected: ['Approve'] }],
}

/**
 * Record the approval callback for the Session's current plan review.
 * @param session - Session whose review is waiting.
 * @param approve - Settles that review as approved.
 * @returns a disposer that drops this registration if it is still current.
 */
export function holdPlanReview(session: Session, approve: () => void): () => void {
  pending.set(session, approve)
  return () => {
    if (pending.get(session) === approve) pending.delete(session)
  }
}

/**
 * Approve the Session's waiting plan review, if one is held.
 * @param session - Session whose review may be waiting.
 * @returns whether a waiting review was settled.
 */
export function approveHeldPlanReview(session: Session): boolean {
  const approve = pending.get(session)
  if (approve === undefined) return false
  pending.delete(session)
  approve()
  return true
}

/**
 * Wait for a plan-review answer, or for `/plan approve` to settle the wait.
 * Aborting the command path also aborts the UI ask so the review card closes.
 * @param session - Session whose review is waiting.
 * @param signal - Tool or turn abort signal.
 * @param ask - Presents the review and waits for the UI answer.
 * @returns the UI answer, or the Approve answer when `/plan approve` settles first.
 */
export async function askPlanReview(
  session: Session,
  signal: AbortSignal,
  ask: (signal: AbortSignal) => Promise<AskUserQuestionAnswer>,
): Promise<AskUserQuestionAnswer> {
  const ui = new AbortController()
  const fused = AbortSignal.any([signal, ui.signal])
  let commandApproved = false
  let releaseCommand: (() => void) | undefined
  const commanded = new Promise<void>((resolve) => {
    releaseCommand = holdPlanReview(session, () => {
      commandApproved = true
      ui.abort()
      resolve()
    })
  })
  const asked = ask(fused).then(
    answer => ({ kind: 'answer' as const, answer }),
    (error: unknown) => ({ kind: 'error' as const, error }),
  )
  try {
    const winner = await Promise.race([
      asked,
      commanded.then(() => ({ kind: 'command' as const })),
    ])
    if (winner.kind === 'command' || commandApproved) return PLAN_REVIEW_APPROVE_ANSWER
    if (winner.kind === 'error') throw winner.error
    return winner.answer
  } finally {
    releaseCommand?.()
  }
}
