/**
 * Plan Mode bridge between DSH's `plan/mode` session state / `userQuestions`
 * review surfaces and `@cursor/sdk`'s native `mode: "plan"` + in-process
 * `customTools` (`exit_plan_mode` and `ask_user_question`).
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/plan-mode
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import {
  askPlanReview,
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type AskUserQuestionOption,
} from '@deepseek-ai/dsh-user-questions'
import { z } from 'zod'
import type { CursorCustomTools, CursorJsonValue } from './cursor-client.ts'

/** Tool name recognized by `@deepseek-ai/dsh-client-ui-plan` for Plan cards and sidebar previews. */
export const EXIT_PLAN_MODE_TOOL = 'exit_plan_mode'

/** Interactive clarifying-question tool bridged to `ctx.userQuestions`. */
export const ASK_USER_QUESTION_TOOL = 'ask_user_question'

const REVIEW_ID = 'plan-review'
const APPROVE_LABEL = 'Approve'
const KEEP_PLANNING_LABEL = 'Keep planning'

/** Host-only projection state tracking whether `plan/mode` is currently active. */
export interface CursorPlanState {
  readonly active: boolean
}

const cursorPlanStateSchema = z.object({
  active: z.boolean(),
}).strict()

/**
 * Host-only fold over `plan/mode` events. Keeping this fold independent of
 * `ctx.planMode` allows the driver to read committed plan state whether
 * `@deepseek-ai/dsh-plan-mode` is composed at the root (`cursor-headless`) or
 * isolated inside an agent preset (`cursor-web`).
 */
export const cursorPlanStateProjectionDefinition = {
  key: 'cursorPlanState',
  stateVersion: 1,
  stateSchema: cursorPlanStateSchema,
  init: (): CursorPlanState => ({ active: false }),
  apply: (state, event): CursorPlanState => {
    if (event.type !== 'plan/mode') return state
    return state.active === event.data.active ? state : { active: event.data.active }
  },
} satisfies ProjectionDefinition<'cursorPlanState', CursorPlanState>

/** Prompt hint prepended on local Plan Mode runs so Cursor invokes the DSH review tools. */
export const PLAN_MODE_PROMPT_HINT = [
  '[DSH Plan Mode Instructions]',
  '- You are currently in Plan Mode. Explore the repository using read-only tools and do not edit files or run mutating commands.',
  `- If you have genuine ambiguity that cannot be resolved by inspecting the codebase, call the custom tool \`${ASK_USER_QUESTION_TOOL}\` to ask the user structured clarifying questions.`,
  `- When your plan is ready for review, call the custom tool \`${EXIT_PLAN_MODE_TOOL}\` with a complete Markdown \`plan\` starting with a \`# \` heading as your final tool call.`,
  `- Do not start implementing until \`${EXIT_PLAN_MODE_TOOL}\` reports user approval.`,
].join('\n')

/** Outcome of presenting one plan to the user through `ctx.userQuestions`. */
export type PlanReviewOutcome =
  | { readonly kind: 'approved'; readonly plan: string }
  | { readonly kind: 'revise'; readonly feedback: string }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'unavailable'; readonly reason: string }

/** Ensure a non-empty plan begins with a `# ` Markdown heading for `ui-plan` rendering. */
export function normalizePlanMarkdown(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (/^#\s+\S/.test(trimmed)) return trimmed
  return `# Plan\n\n${trimmed}`
}

/** Build the internal continuation notice queued when a user approves a plan. */
export function createPlanApprovedNotice(): UserMessage {
  const text = 'The user approved the plan and exited plan mode. Carry out the approved plan now.'
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plan-mode', form: 'notice', summary: text },
  })
}

/** Build the internal revision notice queued when a fallback review requests plan changes. */
export function createPlanRevisionNotice(feedback: string): UserMessage {
  const text = feedback.trim() === ''
    ? 'The user chose to keep planning. Revise the plan and submit it again through exit_plan_mode.'
    : `The user chose to keep planning. Feedback: ${feedback.trim()}. Revise the plan and submit it again through exit_plan_mode.`
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plan-mode', form: 'notice', summary: text },
  })
}

/** Parameters for presenting a plan through DSH's `userQuestions` service. */
export interface RunPlanReviewOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly plan: string
  readonly callId?: ToolCallId | undefined
  readonly signal: AbortSignal
}

/**
 * Present one completed Markdown plan to the user via `ctx.userQuestions` with
 * the `plan-review` intent recognized by `ui-user-questions` and `ui-plan`.
 */
export async function runPlanReview(options: RunPlanReviewOptions): Promise<PlanReviewOutcome> {
  const { ctx, agent, plan, callId, signal } = options
  const interaction = ctx.get('userQuestions')
  if (interaction === undefined) {
    return {
      kind: 'unavailable',
      reason: 'no user-questions channel is available to review the plan; ask the user to switch the session mode with /plan off instead',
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

/** Runtime collaborators for building Plan Mode's in-process Cursor custom tools. */
export interface PlanModeCustomToolsOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly signal: AbortSignal
  /** Return the branded callId only if its `tool/call` event is already logged on the Session. */
  readonly resolveLoggedCallId: (rawCallId: string | undefined) => ToolCallId | undefined
  /** Suspend the SDK stall watchdog while waiting on human interaction. */
  readonly onInteractiveWaitStart: () => void
  /** Resume the SDK stall watchdog after human interaction settles. */
  readonly onInteractiveWaitEnd: () => void
  /** Invoked when the user approves the plan inside `exit_plan_mode`. */
  readonly onApproved: (plan: string, callId?: ToolCallId) => void
  /** Invoked when the user dismisses the review card to reply in their own words. */
  readonly onDismissed: (callId?: ToolCallId) => void
  /** Invoked when the user asks to keep planning and revise the plan. */
  readonly onRevise: (feedback: string, callId?: ToolCallId) => void
}

function isJsonRecord(value: CursorJsonValue | undefined): value is Record<string, CursorJsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseQuestionsArg(raw: CursorJsonValue | undefined): AskUserQuestionItem[] | string {
  if (!Array.isArray(raw) || raw.length === 0) {
    return 'ask_user_question requires a non-empty questions array.'
  }
  const items: AskUserQuestionItem[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (!isJsonRecord(entry) || typeof entry.question !== 'string' || entry.question.trim().length === 0) {
      return `questions[${String(i)}] must be an object with a non-empty string "question".`
    }
    const rawId = typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id.trim() : `q${String(i + 1)}`
    const id = seenIds.has(rawId) ? `${rawId}-${String(i + 1)}` : rawId
    seenIds.add(id)

    let options: AskUserQuestionOption[] | undefined
    if (Array.isArray(entry.options)) {
      const parsed: AskUserQuestionOption[] = []
      for (const option of entry.options) {
        if (typeof option === 'string' && option.trim().length > 0) {
          parsed.push({ label: option.trim() })
        } else if (isJsonRecord(option) && typeof option.label === 'string' && option.label.trim().length > 0) {
          parsed.push({
            label: option.label.trim(),
            ...typeof option.description === 'string' && option.description.trim().length > 0
              ? { description: option.description.trim() }
              : {},
          })
        }
      }
      if (parsed.length > 0) options = parsed
    }

    items.push({
      id,
      question: entry.question.trim(),
      ...typeof entry.header === 'string' && entry.header.trim().length > 0 ? { header: entry.header.trim() } : {},
      ...typeof entry.detail === 'string' && entry.detail.trim().length > 0 ? { detail: entry.detail.trim() } : {},
      ...options === undefined ? {} : { options },
      ...entry.multiSelect === true ? { multiSelect: true } : {},
    })
  }
  return items
}

/**
 * Construct `@cursor/sdk` in-process custom tools (`exit_plan_mode` and
 * `ask_user_question`) for one local Plan Mode run.
 */
export function buildPlanModeCustomTools(options: PlanModeCustomToolsOptions): CursorCustomTools {
  const {
    ctx,
    agent,
    signal: stepSignal,
    resolveLoggedCallId,
    onInteractiveWaitStart,
    onInteractiveWaitEnd,
    onApproved,
    onDismissed,
    onRevise,
  } = options

  const fuseSignal = (sdkSignal: AbortSignal | undefined): AbortSignal =>
    sdkSignal === undefined ? stepSignal : AbortSignal.any([stepSignal, sdkSignal])

  return {
    [EXIT_PLAN_MODE_TOOL]: {
      description:
        'Use only in plan mode. Present your complete Markdown plan (starting with a # heading) for the user to review and approve. '
        + 'If approved, stop this planning turn cleanly without editing files yet — implementation will immediately start in the next step in agent mode. '
        + 'If the user asks to keep planning, incorporate their feedback and call exit_plan_mode again.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan: {
            type: 'string',
            description: 'The complete plan, as Markdown, starting with a # heading that names it.',
          },
        },
        required: ['plan'],
      },
      annotations: {
        title: 'Submit plan for review',
        readOnlyHint: true,
      },
      execute: async (args, sdkContext) => {
        const rawPlan = args.plan
        if (typeof rawPlan !== 'string' || !/^#\s+\S/.test(rawPlan.trim())) {
          return {
            content: [{ type: 'text', text: `${EXIT_PLAN_MODE_TOOL} requires a non-empty markdown plan starting with a # heading.` }],
            isError: true,
          }
        }
        const plan = rawPlan.trim()
        const callId = resolveLoggedCallId(sdkContext.toolCallId)
        onInteractiveWaitStart()
        try {
          const outcome = await runPlanReview({
            ctx,
            agent,
            plan,
            callId,
            signal: fuseSignal(sdkContext.signal),
          })
          switch (outcome.kind) {
            case 'approved':
              onApproved(plan, callId)
              return {
                content: [{
                  type: 'text',
                  text: 'Plan approved — plan mode exited. Stop this planning turn cleanly without editing files yet; implementation will begin immediately in the next step in agent mode.',
                }],
              }
            case 'dismissed':
              onDismissed(callId)
              return {
                content: [{
                  type: 'text',
                  text: 'The user dismissed the plan review to reply in their own words; plan mode remains active. Stop here and wait for the user.',
                }],
              }
            case 'revise':
              onRevise(outcome.feedback, callId)
              return {
                content: [{
                  type: 'text',
                  text: outcome.feedback === ''
                    ? 'The user chose to keep planning; revise the plan and call exit_plan_mode again.'
                    : `The user chose to keep planning; their feedback: ${outcome.feedback}`,
                }],
                isError: true,
              }
            case 'unavailable':
              return {
                content: [{
                  type: 'text',
                  text: `${outcome.reason}. Stay in plan mode and ask the user to leave plan mode with /plan off.`,
                }],
                isError: true,
              }
          }
        } finally {
          onInteractiveWaitEnd()
        }
      },
    },
    [ASK_USER_QUESTION_TOOL]: {
      description:
        'Ask the user 1 to 4 concise clarifying questions with selectable options when genuine ambiguity cannot be resolved by inspecting the codebase.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          questions: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', description: 'Stable short identifier for the question.' },
                header: { type: 'string', description: 'Short section label.' },
                question: { type: 'string', description: 'Clear question to display to the user.' },
                detail: { type: 'string', description: 'Optional extra context.' },
                multiSelect: { type: 'boolean', description: 'Allow selecting multiple options.' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                    required: ['label'],
                  },
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
      annotations: {
        title: 'Ask user clarifying questions',
        readOnlyHint: true,
      },
      execute: async (args, sdkContext) => {
        const parsed = parseQuestionsArg(args.questions)
        if (typeof parsed === 'string') {
          return { content: [{ type: 'text', text: parsed }], isError: true }
        }
        const interaction = ctx.get('userQuestions')
        if (interaction === undefined) {
          return {
            content: [{ type: 'text', text: 'Interactive questions are unavailable in this environment; proceed with reasonable assumptions and state them in your plan.' }],
            isError: true,
          }
        }
        onInteractiveWaitStart()
        try {
          const answer = await interaction.ask({
            questions: parsed,
            agent,
            signal: fuseSignal(sdkContext.signal),
          })
          return {
            content: [{ type: 'text', text: JSON.stringify(answer) }],
          }
        } catch (error: unknown) {
          if (error instanceof UserQuestionError) {
            if (error.code === 'ASK_CANCELLED') {
              return {
                content: [{ type: 'text', text: 'The user dismissed the question dialog to reply in their own words.' }],
                isError: true,
              }
            }
            if (error.code === 'NO_PROVIDER') {
              return {
                content: [{ type: 'text', text: 'No interactive user-questions UI is attached; state assumptions in your plan instead.' }],
                isError: true,
              }
            }
          }
          throw error
        } finally {
          onInteractiveWaitEnd()
        }
      },
    },
  }
}

/** Extract a non-empty normalized plan string from a tool's `args` payload, if present. */
export function extractPlanArg(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const raw = (args as Record<string, unknown>).plan
  if (typeof raw !== 'string') return undefined
  const normalized = normalizePlanMarkdown(raw)
  return normalized.length === 0 ? undefined : normalized
}

/**
 * Whether a mirrored Cursor call is the built-in CreatePlan tool, including
 * the `exit_plan_mode` rewrite used by `ui-plan`.
 * @param name - normalized or raw tool name.
 * @param source - optional origin tag from `normalizeCursorToolInvocation`.
 * @returns true when the call is Cursor CreatePlan rather than the custom exit tool.
 */
export function isCreatePlanInvocation(name: string, source?: string): boolean {
  return source === 'cursor-create-plan' || name === 'createPlan'
}

/** Helper to brand a validated raw tool call id string. */
export function asToolCallId(raw: string): ToolCallId {
  return brandString<ToolCallId>(raw)
}
