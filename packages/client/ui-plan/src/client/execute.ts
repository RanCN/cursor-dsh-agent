/** Whether the current plan projection allows executing one submitted plan. */
import type { PlanProjection } from '@deepseek-ai/dsh-plan-mode/client'

/**
 * Whether plan mode is the effective target.
 * @param plan - current plan projection, or undefined when the capability is absent.
 * @returns true while plan mode is active or a pending entry still targets it.
 */
export function planModeTarget(plan: PlanProjection | undefined): boolean {
  if (plan === undefined) return false
  return plan.pending ? !plan.active : plan.active
}

/**
 * Whether the Execute action belongs on this plan document.
 * @param plan - current plan projection.
 * @param callId - logged invocation identity, when the document has one.
 * @param temporary - true for an unlogged pending-review preview.
 * @returns true when this document is the latest unapproved plan, or a temporary review.
 */
export function canExecutePlan(
  plan: PlanProjection | undefined,
  callId: string | undefined,
  temporary = false,
): boolean {
  if (!planModeTarget(plan) || plan === undefined) return false
  if (temporary) return true
  return callId !== undefined && plan.latestCallId === callId
}
