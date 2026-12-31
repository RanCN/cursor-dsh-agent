/**
 * Localized copy for the Codex quota sidebar gauge and floating usage popover.
 * @module @deepseek-ai/dsh-client-ui-codex-quota/client/locales
 */

/** Locale namespace owned by this plugin. */
export const NS = 'codex.quota' as const

/** English dictionary for Codex quota UI. */
export const en = {
  accountFallback: 'Codex account',
  quotaTriggerLabel: 'Codex usage and limits',
  quotaTriggerWithPercent: 'Codex usage · {percent}% left',
  settingsLabel: 'Settings',
  usageSourcePlan: 'Usage source: Your {plan} plan',
  usageSourceDefault: 'Usage source: Codex account',
  refreshLabel: 'Refresh usage',
  retry: 'Retry',
  loading: 'Loading usage…',
  loadError: 'Could not load Codex usage.',
  weeklyLimit: 'Weekly limit',
  fiveHourLimit: '5-hour limit',
  dailyLimit: 'Daily limit',
  windowLimitHours: '{hours}-hour limit',
  windowLimitDays: '{days}-day limit',
  percentLeft: '{percent}% left',
  resetsIn: 'Resets in {duration} · {time}',
  resetsAt: 'Resets {time}',
  resetsSoon: 'Resets soon',
  credits: 'Credits',
  creditsCount: '{count} credits',
  creditsUnlimited: 'Unlimited',
  limitReachedWarning: 'Usage limit reached for ordinary requests.',
  spendControlWarning: 'Spend control limit reached.',
  resetCreditsAvailable: '{count} reset credits available',
  todayUsage: 'Today',
  tokensShort: '{value} tokens',
  streakDays: '{days}d streak',
  lastSevenDaysLabel: 'Last 7 days token usage',
  dayBarTooltip: '{date} · {value} tokens',
  manageUsage: 'Manage usage',
  durationDaysHours: '{days}d {hours}h',
  durationHoursMinutes: '{hours}h {minutes}m',
  durationMinutes: '{minutes}m',
} as const

/** Valid message keys in the `codex.quota` namespace. */
export type CodexQuotaKey = keyof typeof en

/** Simplified Chinese dictionary for Codex quota UI. */
export const zh: Record<CodexQuotaKey, string> = {
  accountFallback: 'Codex 账号',
  quotaTriggerLabel: 'Codex 用量与额度',
  quotaTriggerWithPercent: 'Codex 额度 · 剩余 {percent}%',
  settingsLabel: '设置',
  usageSourcePlan: '用量来源：你的 {plan} 套餐',
  usageSourceDefault: '用量来源：Codex 账号',
  refreshLabel: '刷新额度',
  retry: '重试',
  loading: '正在加载额度…',
  loadError: '无法加载 Codex 额度',
  weeklyLimit: '每周限额',
  fiveHourLimit: '5 小时限额',
  dailyLimit: '每日限额',
  windowLimitHours: '{hours} 小时限额',
  windowLimitDays: '{days} 天限额',
  percentLeft: '剩余 {percent}%',
  resetsIn: '{duration}后重置 · {time}',
  resetsAt: '{time} 重置',
  resetsSoon: '即将重置',
  credits: '额度余额',
  creditsCount: '{count} credits',
  creditsUnlimited: '无限制',
  limitReachedWarning: '当前常规用量已达上限',
  spendControlWarning: '已达到消费上限控制',
  resetCreditsAvailable: '可用重置次数：{count}',
  todayUsage: '今日用量',
  tokensShort: '{value} tokens',
  streakDays: '连续 {days} 天',
  lastSevenDaysLabel: '近 7 天 Token 用量',
  dayBarTooltip: '{date} · {value} tokens',
  manageUsage: '管理用量',
  durationDaysHours: '{days}天 {hours}小时',
  durationHoursMinutes: '{hours}小时 {minutes}分钟',
  durationMinutes: '{minutes}分钟',
}

/** Japanese dictionary for Codex quota UI. */
export const ja: Record<CodexQuotaKey, string> = {
  accountFallback: 'Codex アカウント',
  quotaTriggerLabel: 'Codex 使用量と上限',
  quotaTriggerWithPercent: 'Codex 残量 · 残り {percent}%',
  settingsLabel: '設定',
  usageSourcePlan: '使用元: {plan} プラン',
  usageSourceDefault: '使用元: Codex アカウント',
  refreshLabel: '更新',
  retry: '再試行',
  loading: '読み込み中…',
  loadError: 'Codex 使用量を読み込めませんでした。',
  weeklyLimit: '週間上限',
  fiveHourLimit: '5時間上限',
  dailyLimit: '1日上限',
  windowLimitHours: '{hours}時間上限',
  windowLimitDays: '{days}日間上限',
  percentLeft: '残り {percent}%',
  resetsIn: '{duration}後にリセット · {time}',
  resetsAt: '{time} にリセット',
  resetsSoon: 'まもなくリセット',
  credits: 'クレジット',
  creditsCount: '{count} credits',
  creditsUnlimited: '無制限',
  limitReachedWarning: '通常利用の上限に達しました。',
  spendControlWarning: '利用上限に達しました。',
  resetCreditsAvailable: 'リセットクレジット残数: {count}',
  todayUsage: '本日',
  tokensShort: '{value} tokens',
  streakDays: '{days}日連続',
  lastSevenDaysLabel: '過去7日間のトークン使用量',
  dayBarTooltip: '{date} · {value} tokens',
  manageUsage: '使用量を管理',
  durationDaysHours: '{days}日{hours}時間',
  durationHoursMinutes: '{hours}時間{minutes}分',
  durationMinutes: '{minutes}分',
}

/** Spanish dictionary for Codex quota UI. */
export const es: Record<CodexQuotaKey, string> = { ...en }
/** French dictionary for Codex quota UI. */
export const fr: Record<CodexQuotaKey, string> = { ...en }
/** German dictionary for Codex quota UI. */
export const de: Record<CodexQuotaKey, string> = { ...en }
/** Russian dictionary for Codex quota UI. */
export const ru: Record<CodexQuotaKey, string> = { ...en }
/** Portuguese dictionary for Codex quota UI. */
export const pt: Record<CodexQuotaKey, string> = { ...en }
