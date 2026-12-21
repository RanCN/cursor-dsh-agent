/**
 * Latest submitted `exit_plan_mode` invocation folded from Session events.
 *
 * @module @deepseek-ai/dsh-plan-mode/submitted-plan
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function titledPlan(markdown: string): boolean {
  return /^#\s+\S/.test(markdown.trim())
}

function planMarkdown(args: unknown): string | undefined {
  if (!record(args) || typeof args.plan !== 'string') return undefined
  return titledPlan(args.plan) ? args.plan : undefined
}

/**
 * Read the submitted plan call id from a native or PTC `exit_plan_mode` event.
 * @param event - committed Session event.
 * @returns the call id, or undefined when the event is unrelated or incomplete.
 */
export function submittedPlanCallId(event: SessionEvent): string | undefined {
  const type: string = event.type
  if (type !== 'tool/call' && type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') {
    return undefined
  }
  const data: unknown = event.data
  if (!record(data) || data.name !== 'exit_plan_mode') return undefined
  const callId = type === 'tool/call' ? data.callId : data.subCallId
  if (typeof callId !== 'string' || callId === '') return undefined
  let args: unknown = data.arguments
  if (type === 'tool/call') {
    if (typeof args !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(args)
      args = parsed
    } catch (_error) {
      // Malformed model JSON stays on the generic tool row and is not a submitted plan.
      return undefined
    }
  }
  return planMarkdown(args) === undefined ? undefined : callId
}
