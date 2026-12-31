import { describe, expect, it } from 'vitest'
import {
  buildThreadPermissionParams,
  parseModelListResponse,
  translateCodexNotification,
} from '../src/codex-client.ts'
import {
  classifyCodexFailure,
  createExecSigkillContinuationNotice,
  isCodexThreadMissingError,
  isTurnNotSteerableError,
  mapCodexTurnError,
} from '../src/recovery.ts'

describe('Codex protocol & recovery helpers', () => {
  it('classifies context overflow, transient, and fatal Codex errors accurately', () => {
    const overflow = mapCodexTurnError({ message: 'too long', codexErrorInfo: 'contextWindowExceeded' })
    expect(overflow.code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(classifyCodexFailure(overflow)).toBe('context-window')

    const overloaded = mapCodexTurnError({ message: 'busy', codexErrorInfo: 'serverOverloaded' })
    expect(overloaded.code).toBe('SERVER')
    expect(classifyCodexFailure(overloaded)).toBe('transient')

    const disconnected = mapCodexTurnError({
      message: 'stream lost',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    })
    expect(disconnected).toEqual({ message: 'stream lost (HTTP 502)', code: 'TRANSPORT' })
    expect(classifyCodexFailure(disconnected)).toBe('transient')

    const auth = mapCodexTurnError({ message: 'expired', codexErrorInfo: 'unauthorized' })
    expect(auth.code).toBe('AUTH')
    expect(classifyCodexFailure(auth)).toBe('fatal')
  })

  it('detects missing thread and non-steerable turn errors', () => {
    expect(isCodexThreadMissingError(new Error('Thread not found: thr_123'))).toBe(true)
    expect(isCodexThreadMissingError(new Error('network reset'))).toBe(false)
    expect(isTurnNotSteerableError(new Error('activeTurnNotSteerable'))).toBe(true)

    const notice = createExecSigkillContinuationNotice(1, 2, {
      message: 'Codex exec exited (code=null, signal=SIGKILL)',
      code: 'TRANSPORT',
    })
    expect(notice.source).toEqual({
      kind: 'codex-recovery',
      form: 'notice',
      summary: 'Codex exec exited with SIGKILL; automatically continuing (1/2).',
    })
    const text = notice.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
    expect(text).toContain('SIGKILL')
    expect(text).toContain('Codex exec exited (code=null, signal=SIGKILL)')
  })

  it('maps approve-for-me and on-request permission parameters', () => {
    expect(buildThreadPermissionParams('approve-for-me', 'workspace-write')).toEqual({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })
    expect(buildThreadPermissionParams('on-request', 'read-only')).toEqual({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
  })

  it('parses model/list pages including reasoning efforts and modalities', () => {
    const parsed = parseModelListResponse({
      data: [{
        id: 'm1',
        model: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        description: 'Frontier coding model',
        hidden: false,
        isDefault: true,
        inputModalities: ['text', 'image'],
        defaultReasoningEffort: 'ultra',
        supportedReasoningEfforts: [
          { reasoningEffort: 'high', description: 'Deep thinking' },
          { reasoningEffort: 'ultra', description: 'Maximum reasoning' },
        ],
      }],
      nextCursor: 'page-2',
    })

    expect(parsed.nextCursor).toBe('page-2')
    expect(parsed.models[0]).toMatchObject({
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      defaultReasoningEffort: 'ultra',
      inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [
        { id: 'high', description: 'Deep thinking' },
        { id: 'ultra', description: 'Maximum reasoning' },
      ],
    })
  })

  it('translates thread/tokenUsage/updated using last breakdown', () => {
    const event = translateCodexNotification('thread/tokenUsage/updated', {
      threadId: 't1',
      turnId: 'turn-1',
      tokenUsage: {
        modelContextWindow: 256_000,
        total: {
          inputTokens: 9000,
          outputTokens: 2000,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          totalTokens: 11000,
          reasoningOutputTokens: 0,
        },
        last: {
          inputTokens: 1200,
          outputTokens: 300,
          cachedInputTokens: 400,
          cacheWriteInputTokens: 50,
          totalTokens: 1500,
          reasoningOutputTokens: 100,
        },
      },
    })
    expect(event).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 400,
        cacheWriteTokens: 50,
        totalTokens: 1500,
        reasoningTokens: 100,
        modelContextWindow: 256_000,
      },
    })
  })
})
