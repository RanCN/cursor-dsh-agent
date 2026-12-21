/** Deliver a Session notice through Desktop IPC or the browser Notification API. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionNotice } from './controller.ts'

/** Desktop preload surface used when the page runs inside Electron. */
export interface DesktopSessionNotificationsApi {
  show(request: { sessionId: string; title: string; body: string }): Promise<void>
  subscribe(listener: (sessionId: string) => void): () => void
}

interface DesktopBridge {
  readonly notifications?: DesktopSessionNotificationsApi
}

/**
 * Read the Desktop notification bridge when the preload exposed one.
 * @returns the Desktop API, or undefined in an ordinary browser.
 */
export function desktopNotifications(): DesktopSessionNotificationsApi | undefined {
  const desktop = (globalThis as typeof globalThis & { dshDesktop?: DesktopBridge }).dshDesktop
  return desktop?.notifications
}

/**
 * Whether this page can raise a system notification with the current permission.
 * @returns true when Desktop IPC or a granted browser Notification is available.
 */
export function canDeliverNotifications(): boolean {
  if (desktopNotifications() !== undefined) return true
  return typeof Notification !== 'undefined' && Notification.permission === 'granted'
}

/**
 * Ask the browser for notification permission. Desktop delivery needs no page prompt.
 * @returns the resulting permission, or `granted` on Desktop.
 */
export async function requestNotificationPermission(): Promise<NotificationPermission | 'granted'> {
  if (desktopNotifications() !== undefined) return 'granted'
  if (typeof Notification === 'undefined') return 'denied'
  if (Notification.permission === 'granted' || Notification.permission === 'denied') {
    return Notification.permission
  }
  return Notification.requestPermission()
}

/**
 * Show one Session notification and invoke `onOpen` when the user activates it.
 * @param notice - Session and reason to present.
 * @param title - localized notification title.
 * @param body - localized notification body.
 * @param onOpen - opens the Session after a click.
 */
export async function deliverSessionNotice(
  notice: SessionNotice,
  title: string,
  body: string,
  onOpen: (sessionId: SessionId) => void,
): Promise<void> {
  const desktop = desktopNotifications()
  if (desktop !== undefined) {
    await desktop.show({ sessionId: notice.sessionId, title, body })
    return
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const notification = new Notification(title, { body, tag: `dsh-session:${notice.sessionId}`, silent: true })
  notification.onclick = () => {
    window.focus()
    onOpen(notice.sessionId)
    notification.close()
  }
}

/**
 * Listen for Desktop notification clicks.
 * @param onOpen - opens the Session named by the click.
 * @returns unsubscribe; a no-op in an ordinary browser.
 */
export function subscribeDesktopNoticeClicks(onOpen: (sessionId: SessionId) => void): () => void {
  const desktop = desktopNotifications()
  if (desktop === undefined) return () => {}
  return desktop.subscribe((sessionId) => { onOpen(sessionId as SessionId) })
}
