/** Native Session completion reminders; they never focus the window until the user clicks. */
import { app, Notification } from 'electron'

/** Window operations used to decide delivery and restore the product window. */
export interface SessionNotificationWindow {
  isDestroyed(): boolean
  isFocused(): boolean
  isMinimized(): boolean
  flashFrame(flag: boolean): void
  show(): void
  focus(): void
  restore(): void
}

/** Payload accepted from the product renderer. */
export interface DesktopSessionNotificationRequest {
  readonly sessionId: string
  readonly title: string
  readonly body: string
}

const MAX_TEXT = 200

/**
 * Validate a renderer notification request.
 * @param value - untrusted IPC payload.
 * @returns the accepted request.
 */
export function parseSessionNotificationRequest(value: unknown): DesktopSessionNotificationRequest {
  if (typeof value !== 'object' || value === null) {
    throw new Error('dsh desktop: session notification must be an object')
  }
  const record = value as Record<string, unknown>
  const sessionId = textField(record.sessionId, 'sessionId')
  const title = textField(record.title, 'title')
  const body = textField(record.body, 'body')
  return { sessionId, title, body }
}

function textField(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_TEXT) {
    throw new Error(`dsh desktop: session notification ${name} is invalid`)
  }
  return value
}

/** Owns one native reminder per Session until click, focus, or replacement. */
export class DesktopSessionNotifications {
  private readonly notices = new Map<string, Notification>()
  private bounce: number | undefined
  private flashing = false

  /**
   * Own native Session reminders for the product window.
   * @param window - main product window.
   * @param openSession - delivers the clicked Session identity to the renderer.
   * @param platform - native attention implementation, replaceable for tests.
   */
  constructor(
    private readonly window: () => SessionNotificationWindow | undefined,
    private readonly openSession: (sessionId: string) => void,
    private readonly platform: string = process.platform,
  ) {}

  /**
   * Show or replace the reminder for one Session while the window is unfocused.
   * @param request - validated Session identity and copy.
   */
  show(request: DesktopSessionNotificationRequest): void {
    const parent = this.window()
    if (parent === undefined || parent.isDestroyed() || parent.isFocused()) return
    this.clearSession(request.sessionId)
    this.attention(parent)
    try {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title: request.title, body: request.body, silent: true })
      this.notices.set(request.sessionId, notification)
      notification.on('failed', () => {
        if (this.notices.get(request.sessionId) === notification) this.notices.delete(request.sessionId)
        notification.removeAllListeners()
      })
      notification.once('click', () => {
        if (this.notices.get(request.sessionId) !== notification) return
        this.clear()
        this.reveal(parent)
        this.openSession(request.sessionId)
      })
      notification.show()
    } catch (error) { console.warn('desktop session: notification unavailable', error) }
  }

  /** Release every owned reminder and attention request. */
  clear(): void {
    for (const sessionId of [...this.notices.keys()]) this.clearSession(sessionId)
    const parent = this.window()
    if (this.flashing && parent !== undefined && !parent.isDestroyed() && this.platform === 'win32') {
      try { parent.flashFrame(false) }
      catch (error) { console.warn('desktop session: could not clear attention', error) }
    }
    this.flashing = false
    if (this.bounce !== undefined) {
      app.dock?.cancelBounce(this.bounce)
      this.bounce = undefined
    }
  }

  private clearSession(sessionId: string): void {
    const notification = this.notices.get(sessionId)
    this.notices.delete(sessionId)
    notification?.removeAllListeners()
    try { notification?.close() }
    catch (error) { console.warn('desktop session: could not close notification', error) }
  }

  private attention(parent: SessionNotificationWindow): void {
    try {
      if (this.platform === 'win32') {
        parent.flashFrame(true)
        this.flashing = true
      }
      if (this.platform === 'darwin' && this.bounce === undefined) {
        this.bounce = app.dock?.bounce('informational')
      }
    } catch (error) { console.warn('desktop session: attention unavailable', error) }
  }

  private reveal(parent: SessionNotificationWindow): void {
    if (parent.isDestroyed()) return
    if (parent.isMinimized()) parent.restore()
    parent.show()
    parent.focus()
  }
}
