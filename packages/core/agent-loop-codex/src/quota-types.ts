/**
 * Client-safe Codex account, rate-limit, and usage payload types exposed over
 * the `ctx.remote.codex` Typert namespace. Sensitive auth identifiers never
 * cross this boundary.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/quota-types
 */

/** Signed-in Codex account summary shown in the quota card header. */
export interface CodexAccountInfo {
  /** Authentication mode reported by Codex (e.g. `chatgpt`, `apiKey`, or `unknown`). */
  readonly type: string
  /** Account email when present. */
  readonly email?: string
  /** Plan tier reported by Codex (e.g. `pro`, `plus`, `team`, `enterprise`, `free`). */
  readonly planType?: string
  /** Workspace display name when present. */
  readonly workspaceName?: string
}

/** One rolling or fixed rate-limit window (e.g. 5-hour or 7-day weekly limit). */
export interface CodexRateLimitWindow {
  /** Percentage of this window's quota already consumed (`0`..`100`). */
  readonly usedPercent: number
  /** Window length in minutes (e.g. `300` for 5 hours, `10080` for 7 days). */
  readonly windowDurationMins: number
  /** Epoch seconds when this window resets, when reported by Codex. */
  readonly resetsAt?: number
}

/** Extra credits balance attached to one rate-limit bucket. */
export interface CodexCreditsInfo {
  /** Whether the account has extra credits available. */
  readonly hasCredits: boolean
  /** Whether extra credits are unlimited. */
  readonly unlimited: boolean
  /** Formatted balance string reported by Codex (e.g. `"0"`). */
  readonly balance?: string
}

/** One named Codex rate-limit bucket (usually `codex`, plus optional per-model buckets). */
export interface CodexRateLimitBucket {
  /** Stable bucket identifier (e.g. `codex`). */
  readonly limitId: string
  /** Optional display name supplied by Codex. */
  readonly limitName?: string
  /** Plan tier echoed on this bucket. */
  readonly planType?: string
  /** Primary rate-limit window. */
  readonly primary?: CodexRateLimitWindow
  /** Optional secondary rate-limit window. */
  readonly secondary?: CodexRateLimitWindow
  /** Optional credits summary for this bucket. */
  readonly credits?: CodexCreditsInfo
  /** Whether spend control has been reached. */
  readonly spendControlReached: boolean
  /** Optional reason tag when a limit has been reached. */
  readonly rateLimitReachedType?: string
}

/** One daily token usage bucket from `account/usage/read`. */
export interface CodexDailyUsageBucket {
  /** Calendar date in `YYYY-MM-DD` format. */
  readonly startDate: string
  /** Total tokens recorded for that date. */
  readonly tokens: number
}

/** Aggregated account token usage summary. */
export interface CodexUsageSummary {
  /** Cumulative lifetime tokens when reported. */
  readonly lifetimeTokens?: number
  /** Peak single-day tokens when reported. */
  readonly peakDailyTokens?: number
  /** Current consecutive active days streak when reported. */
  readonly currentStreakDays?: number
  /** Longest consecutive active days streak when reported. */
  readonly longestStreakDays?: number
  /** Ordered daily usage buckets, newest last. */
  readonly dailyBuckets: readonly CodexDailyUsageBucket[]
}

/** Complete quota and usage snapshot served to the Web UI card. */
export interface CodexQuotaSnapshot {
  /** Epoch milliseconds when this snapshot was collected on the Host. */
  readonly fetchedAt: number
  /** Signed-in account metadata, or undefined when unavailable. */
  readonly account?: CodexAccountInfo
  /** Whether ordinary usage is currently permitted. */
  readonly ordinaryUsageAllowed: boolean
  /** Primary rate-limit bucket (`rateLimits`). */
  readonly primaryBucket?: CodexRateLimitBucket
  /** All reported buckets (including the primary bucket when present). */
  readonly buckets: readonly CodexRateLimitBucket[]
  /** Number of available rate-limit reset credits when reported. */
  readonly resetCreditsAvailable: number
  /** Optional recent daily token usage and streak statistics. */
  readonly usage?: CodexUsageSummary
}
