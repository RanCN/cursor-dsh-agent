/** Session completion and attention notifications for the Web and Desktop clients. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SESSION_NOTIFICATIONS_NAMESPACE, type SessionNotificationSettings } from '../config.ts'
import { SessionNotificationController, type SessionNoticeKind } from './controller.ts'
import { canDeliverNotifications, deliverSessionNotice, subscribeDesktopNoticeClicks } from './deliver.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh, type SessionNotificationKey } from './locales.ts'
import { NotificationRow, type NotificationRowInjected } from './NotificationRow.tsx'
import { isDesktopShell, SessionNotificationPreference } from './preference.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Session notification preference and system-notification copy. */
    'session-notifications': SessionNotificationKey
  }
}

/** Services required to watch Session status, persist the preference, and open a Session. */
export const inject = [
  'slots', 'locale', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace',
  'configForms', 'remoteAccess',
]

/**
 * Install the notification preference row and the background delivery watcher.
 * @param ctx - browser plugin root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-session-notifications: dictionaries')
  const form = ctx.configForms.get<SessionNotificationSettings>(SESSION_NOTIFICATIONS_NAMESPACE)
  const preference = new SessionNotificationPreference(form, isDesktopShell())
  ctx.effect(() => () => { preference.dispose() }, 'ui-session-notifications: preference')
  const face = (): NotificationRowInjected => ({
    hooks: { preference: preference.state },
    setEnabled: enabled => preference.setEnabled(enabled),
  })
  ctx.effect(() => ctx.configForms.whileServed([SESSION_NOTIFICATIONS_NAMESPACE], () => ctx.slots.inject(
    'settings.general.group.notifications.item',
    () => ctx.slots.register({
      name: 'settings.general.group.notifications.item', id: 'session-notifications', order: 0, locale: NS, inject: face,
    }, NotificationRow),
  )), 'ui-session-notifications: settings row')

  ctx.effect(() => ctx.remoteAccess.whenAccess('sessionStatus/follow', function* () {
    const controller = new SessionNotificationController()
    const t = ctx.locale.bind(NS)
    const open = (sessionId: SessionId): void => { ctx.uiWorkspace.openSession(sessionId) }
    const publish = (): void => {
      const notices = controller.observe(
        ctx.uiSession.sessionStatus.getSnapshot(),
        viewingSession(ctx.sessions),
        preference.enabled() && canDeliverNotifications(),
      )
      for (const notice of notices) {
        void deliverSessionNotice(notice, sessionTitle(ctx.sessions, notice.sessionId, t('notice.untitled')),
          t(noticeBody(notice.kind)), open)
      }
    }
    yield subscribeDesktopNoticeClicks(open)
    yield ctx.uiSession.sessionStatus.subscribe(publish)
    yield ctx.sessions.list.subscribe(publish)
    yield preference.state.subscribe(publish)
    yield watchViewVisibility(publish)
    publish()
  }), 'ui-session-notifications: watch Session status')
}

function viewingSession(sessions: Pick<ISessions, 'list'>): SessionId | undefined {
  if (typeof document === 'undefined') return undefined
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return undefined
  const list = sessions.list.getSnapshot()
  return Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
}

function sessionTitle(sessions: Pick<ISessions, 'list'>, sessionId: SessionId, untitled: string): string {
  const title = sessions.list.getSnapshot().byId[sessionId]?.displayTitle
  return title === undefined || title === '' ? untitled : title
}

function noticeBody(kind: SessionNoticeKind): SessionNotificationKey {
  switch (kind) {
    case 'completed': return 'notice.completed'
    case 'failed': return 'notice.failed'
    case 'plan-review': return 'notice.planReview'
    case 'question': return 'notice.question'
    case 'approval': return 'notice.approval'
    default: return assertNever(kind)
  }
}

function assertNever(value: never): never {
  throw new Error(`unexpected session notice kind: ${String(value)}`)
}

function watchViewVisibility(changed: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  document.addEventListener('visibilitychange', changed)
  window.addEventListener('focus', changed)
  window.addEventListener('blur', changed)
  return () => {
    document.removeEventListener('visibilitychange', changed)
    window.removeEventListener('focus', changed)
    window.removeEventListener('blur', changed)
  }
}
