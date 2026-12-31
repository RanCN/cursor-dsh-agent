/**
 * Interactive `ServerRequest` bridge between Codex app-server and DSH's
 * `ctx.userQuestions` channel. Routes `item/tool/requestUserInput` and
 * client-directed approval requests into Web UI cards and returns structured
 * JSON-RPC responses to Codex.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/interaction-bridge
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-questions'
import {
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type AskUserQuestionOption,
} from '@deepseek-ai/dsh-user-questions'
import type { CodexPermissionMode } from './config.ts'
import { isPlainRecord, stringField, type CodexServerRequest, type JsonObject } from './codex-client.ts'

/** Tool name recognized by `@deepseek-ai/dsh-client-ui-tool` for question rows. */
export const ASK_USER_QUESTION_TOOL = 'ask_user_question'

/** Callbacks and context needed to handle Codex `ServerRequest` callbacks. */
export interface CodexInteractionBridgeOptions {
  /** Loop context providing optional `ctx.userQuestions`. */
  readonly ctx: Context
  /** Live agent owning the turn. */
  readonly agent: Agent
  /** Configured permission mode governing fallback decisions. */
  readonly permissionMode: CodexPermissionMode
  /** Turn cancellation signal. */
  readonly signal: AbortSignal
  /** Suspend the stall watchdog while awaiting human input. */
  readonly onInteractiveWaitStart: () => void
  /** Resume the stall watchdog after human input settles. */
  readonly onInteractiveWaitEnd: () => void
  /** Mirror a synthesized `ask_user_question` call into the Session log. */
  readonly onQuestionCall?: (callId: ToolCallId, argsJson: string) => void
  /** Mirror a synthesized `ask_user_question` result into the Session log. */
  readonly onQuestionResult?: (callId: ToolCallId, output: string, isError: boolean) => void
}

/**
 * Convert Codex `ToolRequestUserInputQuestion` records into DSH
 * {@link AskUserQuestionItem} descriptors.
 * @param rawQuestions - `params.questions` array from `item/tool/requestUserInput`.
 * @returns normalized question list.
 */
export function mapCodexQuestions(rawQuestions: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(rawQuestions)) return []
  const items: AskUserQuestionItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const entry: unknown = rawQuestions[i]
    if (!isPlainRecord(entry)) continue
    const questionText = stringField(entry, 'question')?.trim()
    if (questionText === undefined || questionText.length === 0) continue
    const rawId = stringField(entry, 'id')?.trim()
    const baseId = rawId !== undefined && rawId.length > 0 ? rawId : `q${String(i + 1)}`
    const id = seen.has(baseId) ? `${baseId}-${String(i + 1)}` : baseId
    seen.add(id)
    const header = stringField(entry, 'header')?.trim()
    const options: AskUserQuestionOption[] = []
    if (Array.isArray(entry.options)) {
      for (const option of entry.options) {
        if (!isPlainRecord(option)) continue
        const label = stringField(option, 'label')?.trim()
        if (label === undefined || label.length === 0) continue
        const description = stringField(option, 'description')?.trim()
        options.push({
          label,
          ...description === undefined || description.length === 0 ? {} : { description },
        })
      }
    }
    items.push({
      id,
      question: questionText,
      ...header === undefined || header.length === 0 ? {} : { header },
      ...options.length === 0 ? {} : { options },
    })
  }
  return items
}

/**
 * Convert a DSH {@link AskUserQuestionAnswer} back into Codex's
 * `ToolRequestUserInputResponse` format.
 * @param answer - user answers collected by `ctx.userQuestions`.
 * @returns response payload `{ answers: Record<id, { answers: string[] }> }`.
 */
export function toCodexUserInputResponse(answer: AskUserQuestionAnswer): {
  readonly answers: Record<string, { readonly answers: readonly string[] }>
} {
  const answers: Record<string, { readonly answers: readonly string[] }> = {}
  for (const item of answer.answers) {
    const values: string[] = [...item.selected]
    if (item.custom !== undefined && item.custom.trim().length > 0) {
      values.push(item.custom.trim())
    }
    answers[item.id] = { answers: values }
  }
  return { answers }
}

/** Build the ordered approval choices supported by Codex for one request. */
function approvalOptionsFor(params: JsonObject): readonly {
  readonly label: string
  readonly description: string
  readonly decision: string
}[] {
  const available = Array.isArray(params.availableDecisions)
    ? params.availableDecisions.filter((item): item is string => typeof item === 'string')
    : undefined
  const allowed = (decision: string): boolean => available === undefined || available.includes(decision)
  const choices: { readonly label: string; readonly description: string; readonly decision: string }[] = []
  if (allowed('accept')) {
    choices.push({ label: 'Allow once', description: 'Approve this action once.', decision: 'accept' })
  }
  if (allowed('acceptForSession')) {
    choices.push({ label: 'Allow for session', description: 'Approve similar actions for this session.', decision: 'acceptForSession' })
  }
  if (allowed('decline')) {
    choices.push({ label: 'Decline', description: 'Decline this action and let Codex adjust.', decision: 'decline' })
  }
  if (allowed('cancel')) {
    choices.push({ label: 'Cancel turn', description: 'Decline and interrupt this turn.', decision: 'cancel' })
  }
  if (choices.length === 0) {
    choices.push(
      { label: 'Allow once', description: 'Approve this action once.', decision: 'accept' },
      { label: 'Decline', description: 'Decline this action.', decision: 'decline' },
    )
  }
  return choices
}

function unattendedDeclineDecision(params: JsonObject): 'cancel' | 'decline' {
  const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined
  if (available !== undefined && available.includes('cancel') && !available.includes('decline')) {
    return 'cancel'
  }
  return 'decline'
}

/**
 * Create a {@link CodexServerRequest} handler wired to DSH's `ctx.userQuestions`
 * service for one Codex turn.
 * @param options - context, agent, permission policy, and watchdog hooks.
 * @returns async server-request handler.
 */
export function createCodexInteractionHandler(
  options: CodexInteractionBridgeOptions,
): (request: CodexServerRequest) => Promise<unknown> {
  const {
    ctx,
    agent,
    permissionMode,
    signal,
    onInteractiveWaitStart,
    onInteractiveWaitEnd,
    onQuestionCall,
    onQuestionResult,
  } = options

  const askInteractive = async (questions: AskUserQuestionItem[]): Promise<AskUserQuestionAnswer | undefined> => {
    const interaction = ctx.get('userQuestions')
    if (interaction === undefined) return undefined
    onInteractiveWaitStart()
    try {
      return await interaction.ask({ questions, agent, signal })
    } catch (error: unknown) {
      if (error instanceof UserQuestionError) {
        if (error.code === 'ASK_CANCELLED' || error.code === 'NO_PROVIDER') return undefined
      }
      throw error
    } finally {
      onInteractiveWaitEnd()
    }
  }

  const promptApprovalDecision = async (
    params: JsonObject,
    header: string,
    question: string,
    detailLines: readonly string[],
  ): Promise<{ readonly decision: string }> => {
    if (permissionMode === 'never' || permissionMode === 'dangerously-bypass-approvals-and-sandbox') {
      return { decision: unattendedDeclineDecision(params) }
    }
    const choices = approvalOptionsFor(params)
    const answer = await askInteractive([{
      id: 'approval',
      header,
      question,
      ...detailLines.length === 0 ? {} : { detail: detailLines.join('\n') },
      options: choices.map(choice => ({ label: choice.label, description: choice.description })),
    }])
    const selectedLabel = answer?.answers[0]?.selected[0]
    const matched = choices.find(choice => choice.label === selectedLabel)
    return { decision: matched?.decision ?? unattendedDeclineDecision(params) }
  }

  return async (request: CodexServerRequest): Promise<unknown> => {
    const { method, params } = request
    switch (method) {
      case 'item/tool/requestUserInput': {
        const questions = mapCodexQuestions(params.questions)
        if (questions.length === 0) return { answers: {} }
        const callId = brandString<ToolCallId>(stringField(params, 'itemId') ?? `ask-${randomUUID()}`)
        onQuestionCall?.(callId, JSON.stringify({ questions }))
        const answer = await askInteractive(questions)
        if (answer === undefined) {
          onQuestionResult?.(callId, 'The user dismissed or could not answer the question prompt.', true)
          return { answers: {} }
        }
        onQuestionResult?.(callId, JSON.stringify(answer), false)
        return toCodexUserInputResponse(answer)
      }

      case 'item/commandExecution/requestApproval': {
        const command = stringField(params, 'command') ?? '(command)'
        const cwd = stringField(params, 'cwd')
        const reason = stringField(params, 'reason')
        return promptApprovalDecision(params, 'Command approval', 'Allow Codex to run this command?', [
          `Command: \`${command}\``,
          ...cwd === undefined ? [] : [`Directory: \`${cwd}\``],
          ...reason === undefined ? [] : [`Reason: ${reason}`],
        ])
      }

      case 'item/fileChange/requestApproval': {
        const reason = stringField(params, 'reason')
        const grantRoot = stringField(params, 'grantRoot')
        return promptApprovalDecision(params, 'File change approval', 'Allow Codex to apply these file changes?', [
          ...grantRoot === undefined ? [] : [`Workspace root: \`${grantRoot}\``],
          ...reason === undefined ? [] : [`Reason: ${reason}`],
        ])
      }

      case 'item/permissions/requestApproval': {
        if (permissionMode === 'never' || permissionMode === 'dangerously-bypass-approvals-and-sandbox') {
          return { permissions: {} }
        }
        const reason = stringField(params, 'reason') ?? 'Codex requested additional permissions.'
        const requested = params.permissions ?? {}
        const answer = await askInteractive([{
          id: 'permissions',
          header: 'Permission request',
          question: reason,
          detail: `\`\`\`json\n${JSON.stringify(requested, null, 2)}\n\`\`\``,
          options: [
            { label: 'Grant', description: 'Grant the requested permissions for this turn.' },
            { label: 'Deny', description: 'Deny the extra permissions.' },
          ],
        }])
        const selectedLabel = answer?.answers[0]?.selected[0]
        return { permissions: selectedLabel === 'Grant' ? requested : {} }
      }

      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null }

      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: 'denied' }

      default:
        throw new Error(`agent-loop-codex: unsupported server request "${method}"`)
    }
  }
}
