/**
 * Plan Mode bridge between DSH's `plan/mode` session state / `userQuestions`
 * review surfaces and Codex app-server's native `collaborationMode: "plan"`.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/plan-mode
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import {
  askPlanReview,
  UserQuestionError,
  type AskUserQuestionAnswer,
} from '@deepseek-ai/dsh-user-questions'
import { z } from 'zod'
import type { CodexCollaborationMode } from './codex-client.ts'

/** Tool name recognized by `@deepseek-ai/dsh-client-ui-plan` for Plan cards and sidebar previews. */
export const EXIT_PLAN_MODE_TOOL = 'exit_plan_mode'

const REVIEW_ID = 'plan-review'
const APPROVE_LABEL = 'Approve'
const KEEP_PLANNING_LABEL = 'Keep planning'

/** Host-only projection state tracking whether `plan/mode` is currently active. */
export interface CodexPlanState {
  readonly active: boolean
}

const codexPlanStateSchema = z.object({
  active: z.boolean(),
}).strict()

/* jscpd:ignore-start -- plan-mode projection and review protocol match the Cursor driver's DSH UI contract. */
/**
 * Host-only fold over `plan/mode` events. Keeping this fold independent of
 * `ctx.planMode` allows the driver to read committed plan state whether
 * `@deepseek-ai/dsh-plan-mode` is mounted at root or isolated inside a preset.
 */
export const codexPlanStateProjectionDefinition = {
  key: 'codexPlanState',
  stateVersion: 1,
  stateSchema: codexPlanStateSchema,
  init: (): CodexPlanState => ({ active: false }),
  apply: (state, event): CodexPlanState => {
    if (event.type !== 'plan/mode') return state
    return state.active === event.data.active ? state : { active: event.data.active }
  },
} satisfies ProjectionDefinition<'codexPlanState', CodexPlanState>

/** Outcome of presenting one plan to the user through `ctx.userQuestions`. */
export type PlanReviewOutcome =
  | { readonly kind: 'approved'; readonly plan: string }
  | { readonly kind: 'revise'; readonly feedback: string }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'unavailable'; readonly reason: string }

/**
 * Ensure a non-empty plan begins with a `# ` Markdown heading for `ui-plan` rendering.
 * @param raw - raw Markdown plan text.
 * @returns normalized Markdown starting with `# `, or empty string when blank.
 */
export function normalizePlanMarkdown(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (/^#\s+\S/.test(trimmed)) return trimmed
  return `# Plan\n\n${trimmed}`
}

/**
 * Build the Codex `collaborationMode` payload for one turn.
 * @param active - whether DSH Plan Mode is active for this turn.
 * @param model - resolved model id.
 * @param effort - optional reasoning effort id.
 * @returns native Codex collaboration mode descriptor.
 */
export function buildCollaborationMode(
  active: boolean,
  model: string,
  effort: string | undefined,
): CodexCollaborationMode {
  return {
    mode: active ? 'plan' : 'default',
    settings: {
      model,
      reasoning_effort: effort ?? null,
      developer_instructions: null,
    },
  }
}

/**
 * Build the internal continuation notice queued when a user approves a plan.
 * @returns user message queued for the next step in default mode.
 */
export function createPlanApprovedNotice(): UserMessage {
  const text = 'The user approved the plan and exited plan mode. Carry out the approved plan now.'
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plan-mode', form: 'notice', summary: text },
  })
}

/**
 * Build the internal revision notice queued when a user asks to keep planning.
 * @param feedback - optional user revision feedback.
 * @returns user message queued for the next planning step.
 */
export function createPlanRevisionNotice(feedback: string): UserMessage {
  const text = feedback.trim() === ''
    ? 'The user chose to keep planning. Revise the plan and present an updated plan.'
    : `The user chose to keep planning. Feedback: ${feedback.trim()}. Revise the plan and present an updated plan.`
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plan-mode', form: 'notice', summary: text },
  })
}

/** Parameters for presenting a completed plan through DSH's `userQuestions` service. */
export interface RunPlanReviewOptions {
  /** Loop context providing optional `ctx.userQuestions`. */
  readonly ctx: Context
  /** Live agent owning the turn. */
  readonly agent: Agent
  /** Complete Markdown plan starting with `# `. */
  readonly plan: string
  /** Optional `exit_plan_mode` tool call id already logged on the Session. */
  readonly callId?: ToolCallId | undefined
  /** Cancellation signal for the review wait. */
  readonly signal: AbortSignal
}

/**
 * Present one completed Markdown plan to the user via `ctx.userQuestions` with
 * the `plan-review` intent recognized by `ui-user-questions` and `ui-plan`.
 * @param options - review context, plan markdown, and signal.
 * @returns user review decision.
 */
export async function runPlanReview(options: RunPlanReviewOptions): Promise<PlanReviewOutcome> {
  const { ctx, agent, plan, callId, signal } = options
  const interaction = ctx.get('userQuestions')
  if (interaction === undefined) {
    return {
      kind: 'unavailable',
      reason: 'no user-questions channel is available to review the plan; switch the session mode with /plan off instead',
    }
  }
  let answer: AskUserQuestionAnswer
  try {
    answer = await askPlanReview(agent.session, signal, fused => interaction.ask({
      questions: [{
        id: REVIEW_ID,
        header: 'Plan review',
        question: 'Approve this plan and leave plan mode?',
        detail: plan,
        options: [
          { label: APPROVE_LABEL, description: 'Leave plan mode; the plan is carried out from the next step.' },
          { label: KEEP_PLANNING_LABEL, description: 'Stay in plan mode; feedback goes back to the model.' },
        ],
        intent: {
          kind: 'plan-review',
          approve: APPROVE_LABEL,
          ...callId === undefined ? {} : { callId },
        },
      }],
      agent,
      signal: fused,
    }))
  } catch (error: unknown) {
    if (error instanceof UserQuestionError) {
      if (error.code === 'ASK_CANCELLED') return { kind: 'dismissed' }
      if (error.code === 'NO_PROVIDER') return { kind: 'unavailable', reason: error.message }
    }
    throw error
  }

  const reviewItems = answer.answers.filter(entry => entry.id === REVIEW_ID)
  const item = reviewItems.length === 1 ? reviewItems[0] : undefined
  if (item?.selected.length === 1 && item.selected[0] === APPROVE_LABEL && item.custom === undefined) {
    return { kind: 'approved', plan }
  }
  return { kind: 'revise', feedback: item?.custom ?? '' }
}
/* jscpd:ignore-end */
