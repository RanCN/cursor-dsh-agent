import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import {
  parseAccountResponse,
  parseRateLimitsResponse,
  parseUsageResponse,
  type CodexAppServerBackend,
} from '../src/codex-client.ts'
import CodexAgentLoop from '../src/index.ts'
import CodexQuota from '../src/quota.ts'
import type { CodexQuotaSnapshot } from '../src/quota-types.ts'

describe('Codex quota parsers and Host Remote', () => {
  it('parses account, rateLimits, and usage responses from codex app-server', () => {
    const account = parseAccountResponse({
      account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro', workspaceName: null },
    })
    expect(account).toEqual({ type: 'chatgpt', email: 'dev@example.com', planType: 'pro' })

    const limits = parseRateLimitsResponse({
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1798934450 },
        secondary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1798370000 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        spendControlReached: false,
        planType: 'pro',
      },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 3, windowDurationMins: 10080 } },
        spark: { limitId: 'spark', limitName: 'Spark', primary: { usedPercent: 25, windowDurationMins: 300 } },
      },
      rateLimitResetCredits: { availableCount: 2 },
    })
    expect(limits.ordinaryUsageAllowed).toBe(true)
    expect(limits.primaryBucket?.primary?.usedPercent).toBe(3)
    expect(limits.primaryBucket?.secondary?.windowDurationMins).toBe(300)
    expect(limits.buckets.map(b => b.limitId)).toEqual(['codex', 'spark'])
    expect(limits.resetCreditsAvailable).toBe(2)

    const usage = parseUsageResponse({
      summary: { lifetimeTokens: 5_000_000, currentStreakDays: 15 },
      dailyUsageBuckets: [
        { startDate: '2026-12-27', tokens: 100_609 },
        { startDate: '2026-12-26', tokens: 392_128 },
      ],
    })
    expect(usage?.currentStreakDays).toBe(15)
    expect(usage?.dailyBuckets.map(b => b.startDate)).toEqual(['2026-12-26', '2026-12-27'])
  })

  it('serves snapshot() and streams watch() updates via CodexQuota', async () => {
    const listeners = new Set<() => void>()
    let usedPercent = 3
    let reads = 0
    const backend: CodexAppServerBackend = {
      startThread: async () => 'thr_1',
      resumeThread: async () => {},
      startTurn: async () => { throw new Error('unused') },
      compactThread: async () => {},
      listModels: async () => [],
      readQuotaSnapshot: async (): Promise<CodexQuotaSnapshot> => {
        reads += 1
        return {
          fetchedAt: Date.now(),
          account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro' },
          ordinaryUsageAllowed: true,
          primaryBucket: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent, windowDurationMins: 10080 },
            spendControlReached: false,
          },
          buckets: [{
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent, windowDurationMins: 10080 },
            spendControlReached: false,
          }],
          resetCreditsAvailable: 0,
        }
      },
      onRateLimitsUpdated: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      dispose: async () => {},
    }

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('codexAppServerBackend', backend)
    await ctx.plugin(CodexAgentLoop, {
      provider: 'codex-app-server',
      transport: 'app-server',
      command: 'codex',
      extraArgs: [],
      defaultModel: 'gpt-6.3-astra',
      reasoningSummary: 'auto',
      permissionMode: 'approve-for-me',
      sandbox: 'workspace-write',
      enableTurnSteer: true,
      stallTimeoutMs: 0,
      disposeGraceMs: 50,
      bootstrapHistoryMaxChars: 4_000,
    })
    await ctx.plugin(CodexQuota, {
      watchDebounceMs: 25,
      snapshotCoalesceMs: 500,
    })

    const [initialA, initialB] = await Promise.all([
      ctx.codexQuota.snapshot(),
      ctx.codexQuota.snapshot(),
    ])
    expect(initialA.primaryBucket?.primary?.usedPercent).toBe(3)
    expect(initialB.primaryBucket?.primary?.usedPercent).toBe(3)
    expect(reads).toBe(1)

    const ac = new AbortController()
    const iter = ctx.codexQuota.watch(ac.signal)[Symbol.asyncIterator]()
    const nextPromise = iter.next()
    usedPercent = 12
    for (const listener of listeners) {
      listener()
      listener()
      listener()
    }
    const pushed = await nextPromise
    expect(pushed.done).toBe(false)
    if (!pushed.done) {
      expect(pushed.value.primaryBucket?.primary?.usedPercent).toBe(12)
    }
    expect(reads).toBe(2)
    ac.abort()
    await iter.next()
    await ctx.fiber.dispose()
  })
})
