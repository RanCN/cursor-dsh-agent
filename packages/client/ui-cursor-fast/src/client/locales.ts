/** Localized strings for the Cursor Fast mode switch and trigger badge. */

export const NS = 'cursor-fast' as const

export const en = {
  'toggle.label': 'Fast',
  'toggle.title': 'Use Cursor Fast mode for this session (off by default)',
  'toggle.failed': 'Failed to update Fast mode: {message}',
  'badge.label': 'Fast',
} as const

export type CursorFastKey = keyof typeof en

export const zh: Record<CursorFastKey, string> = {
  'toggle.label': 'Fast 模式',
  'toggle.title': '为当前会话启用 Cursor Fast 极速模式（默认关闭）',
  'toggle.failed': '切换 Fast 模式失败：{message}',
  'badge.label': 'Fast',
}

export const ja: Record<CursorFastKey, string> = {
  'toggle.label': 'Fast',
  'toggle.title': 'このセッションで Cursor Fast モードを使用（既定オフ）',
  'toggle.failed': 'Fast モードの更新に失敗しました: {message}',
  'badge.label': 'Fast',
}

export const es: Record<CursorFastKey, string> = { ...en }
export const fr: Record<CursorFastKey, string> = { ...en }
export const de: Record<CursorFastKey, string> = { ...en }
export const ru: Record<CursorFastKey, string> = { ...en }
export const pt: Record<CursorFastKey, string> = { ...en }
