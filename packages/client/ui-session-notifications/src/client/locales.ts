/** Copy for Session completion and attention notifications. */

/** Locale namespace owning the settings row and system-notification copy. */
export const NS = 'session-notifications' as const

/** English dictionary (the key-set source of truth). */
export const en = {
  'settings.title': 'Notify when a session finishes or needs you',
  'settings.description': 'Show a system notification when this window is in the background.',
  'settings.denied': 'The browser blocked notifications. Allow them for this site, then turn the switch on again.',
  'settings.failed': 'Could not save the notification preference.',
  'notice.completed': 'Task finished',
  'notice.failed': 'Task failed',
  'notice.planReview': 'Plan ready for review',
  'notice.question': 'Waiting for your answer',
  'notice.approval': 'Waiting for approval',
  'notice.untitled': 'Untitled session',
} as const

/** Session notification locale key union. */
export type SessionNotificationKey = keyof typeof en

/** Simplified Chinese dictionary, checked complete against the English key set. */
export const zh: Record<SessionNotificationKey, string> = {
  'settings.title': '会话完成或需要你处理时通知我',
  'settings.description': '窗口在后台时显示系统通知。',
  'settings.denied': '浏览器已阻止通知。请允许此站点发送通知，然后重新打开开关。',
  'settings.failed': '无法保存通知设置。',
  'notice.completed': '任务已完成',
  'notice.failed': '任务失败',
  'notice.planReview': '计划待确认',
  'notice.question': '等待你的回答',
  'notice.approval': '等待批准',
  'notice.untitled': '未命名会话',
}

/** Japanese copy, checked against the English keys. */
export const ja: Record<SessionNotificationKey, string> = { ...en }
/** Spanish dictionary, checked against the English keys. */
export const es: Record<SessionNotificationKey, string> = { ...en }
/** French dictionary, checked against the English keys. */
export const fr: Record<SessionNotificationKey, string> = { ...en }
/** German dictionary, checked against the English keys. */
export const de: Record<SessionNotificationKey, string> = { ...en }
/** Russian dictionary, checked against the English keys. */
export const ru: Record<SessionNotificationKey, string> = { ...en }
/** Portuguese dictionary, checked against the English keys. */
export const pt: Record<SessionNotificationKey, string> = { ...en }
