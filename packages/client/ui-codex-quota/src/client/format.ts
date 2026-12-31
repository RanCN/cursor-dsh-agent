/**
 * Pure formatting and window-derivation helpers for the Codex quota UI.
 * @module @deepseek-ai/dsh-client-ui-codex-quota/client/format
 */

import type {
  CodexAccountInfo,
  CodexDailyUsageBucket,
  CodexRateLimitWindow,
} from '@deepseek-ai/dsh-agent-loop-codex/quota-types'

/** Severity tone derived from remaining quota percentage. */
export type QuotaTone = 'normal' | 'warning' | 'danger'

/** One aligned day entry for the compact 7-day token chart. */
export interface DailyBarEntry {
  /** ISO date `YYYY-MM-DD`. */
  readonly date: string
  /** Token count recorded for that day (`0` when absent). */
  readonly tokens: number
  /** Normalized height ratio in `[0, 1]` relative to the 7-day maximum. */
  readonly ratio: number
  /** Whether this bar corresponds to today. */
  readonly isToday: boolean
}

/**
 * Compute remaining quota percentage clamped to `0..100`.
 * @param usedPercent - percentage consumed (`0..100`).
 * @returns integer percentage remaining.
 */
export function remainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)))
}

/**
 * Pick semantic severity tone from remaining quota percentage.
 * @param left - remaining percentage (`0..100`).
 * @returns `'danger'` at `<= 10%`, `'warning'` at `<= 30%`, otherwise `'normal'`.
 */
export function quotaTone(left: number): QuotaTone {
  if (left <= 10) return 'danger'
  if (left <= 30) return 'warning'
  return 'normal'
}

/**
 * Format a raw Codex plan tier string into a display label (e.g. `pro` -> `Pro`).
 * @param planType - raw plan identifier from Codex.
 * @returns capitalized display label, or undefined when empty.
 */
export function formatPlanLabel(planType: string | undefined): string | undefined {
  if (planType === undefined) return undefined
  const trimmed = planType.trim()
  if (trimmed.length === 0) return undefined
  const first = trimmed.charAt(0)
  return `${first.toUpperCase()}${trimmed.slice(1)}`
}

/**
 * Derive a short human-readable display label for the sidebar footer account chip.
 * @param account - account summary from Codex.
 * @param fallback - localized fallback when no name or email exists.
 * @returns display label.
 */
export function accountDisplayLabel(account: CodexAccountInfo | undefined, fallback: string): string {
  if (account === undefined) return fallback
  if (account.workspaceName !== undefined && account.workspaceName.trim().length > 0) {
    return account.workspaceName.trim()
  }
  if (account.email !== undefined && account.email.trim().length > 0) {
    const email = account.email.trim()
    const at = email.indexOf('@')
    return at > 0 ? email.slice(0, at) : email
  }
  return fallback
}

/**
 * Derive a 1-2 character avatar monogram from the account label.
 * @param label - display label shown beside the avatar.
 * @returns uppercase 1-2 character monogram.
 */
export function accountMonogram(label: string): string {
  const words = label.trim().split(/[\s._-]+/).filter(part => part.length > 0)
  const [firstWord, secondWord] = words
  if (firstWord !== undefined && secondWord !== undefined) {
    return `${firstWord.charAt(0)}${secondWord.charAt(0)}`.toUpperCase()
  }
  const single = firstWord ?? 'CX'
  return single.slice(0, 2).toUpperCase()
}

/**
 * Format a token count compactly (e.g. `100609` -> `100.6K`, `302536141` -> `302.5M`).
 * @param count - non-negative token count.
 * @returns compact formatted string.
 */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(1)}B`
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`
  return String(Math.round(count))
}

/**
 * Format an epoch-seconds timestamp into a short local date/time string.
 * @param resetsAtSec - epoch seconds.
 * @param locale - BCP 47 locale tag.
 * @returns localized month/day/time label.
 */
export function formatResetClock(resetsAtSec: number, locale: string): string {
  const date = new Date(resetsAtSec * 1000)
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
  } catch (_invalidLocale: unknown) {
    // Fallback to host locale formatting when an unknown locale code is passed.
    return date.toLocaleString()
  }
}

/**
 * Break remaining milliseconds until reset into days, hours, and minutes.
 * @param resetsAtSec - epoch seconds when the window resets.
 * @param nowMs - current epoch milliseconds.
 * @returns structured countdown parts, or undefined if already elapsed.
 */
export function splitResetCountdown(
  resetsAtSec: number,
  nowMs: number,
): { readonly days: number; readonly hours: number; readonly minutes: number } | undefined {
  const remainingMs = resetsAtSec * 1000 - nowMs
  if (remainingMs <= 0) return undefined
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  return { days, hours, minutes }
}

/**
 * Classify a Codex rate-limit window duration in minutes.
 * @param window - rate-limit window metadata.
 * @returns classification tag and numeric unit for localization.
 */
export function classifyWindowDuration(
  window: CodexRateLimitWindow,
): { readonly kind: 'weekly' | 'five-hour' | 'daily' | 'days' | 'hours'; readonly count: number } {
  const mins = window.windowDurationMins
  if (mins === 10_080) return { kind: 'weekly', count: 7 }
  if (mins === 300) return { kind: 'five-hour', count: 5 }
  if (mins === 1_440) return { kind: 'daily', count: 1 }
  if (mins >= 1_440 && mins % 1_440 === 0) return { kind: 'days', count: mins / 1_440 }
  return { kind: 'hours', count: Math.max(1, Math.round(mins / 60)) }
}

/** Format a local calendar date as `YYYY-MM-DD`. */
function localIsoDate(date: Date): string {
  const y = String(date.getFullYear())
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Align sparse daily usage buckets into a contiguous 7-day window ending today.
 * @param buckets - raw daily usage buckets from Codex.
 * @param nowMs - current epoch milliseconds.
 * @returns 7 daily bar entries oldest-to-newest plus today's token count.
 */
export function buildSevenDayBars(
  buckets: readonly CodexDailyUsageBucket[],
  nowMs: number,
): { readonly bars: readonly DailyBarEntry[]; readonly todayTokens: number } {
  const byDate = new Map<string, number>()
  for (const bucket of buckets) {
    byDate.set(bucket.startDate, bucket.tokens)
  }
  const days: { readonly date: string; readonly tokens: number; readonly isToday: boolean }[] = []
  const today = new Date(nowMs)
  for (let offset = 6; offset >= 0; offset -= 1) {
    const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset)
    const iso = localIsoDate(cursor)
    days.push({
      date: iso,
      tokens: byDate.get(iso) ?? 0,
      isToday: offset === 0,
    })
  }
  let maxTokens = 0
  for (const day of days) {
    if (day.tokens > maxTokens) maxTokens = day.tokens
  }
  const bars: DailyBarEntry[] = days.map(day => ({
    date: day.date,
    tokens: day.tokens,
    ratio: maxTokens > 0 ? day.tokens / maxTokens : 0,
    isToday: day.isToday,
  }))
  const todayTokens = bars[bars.length - 1]?.tokens ?? 0
  return { bars, todayTokens }
}
