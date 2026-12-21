/** Effective notification preference, including the Desktop default-on rule. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SessionNotificationSettings } from '../config.ts'
import { desktopNotifications, requestNotificationPermission } from './deliver.ts'

/** Settings-row state derived from the Host form and the current carrier. */
export interface SessionNotificationPreferenceState {
  readonly ready: boolean
  readonly writable: boolean
  readonly enabled: boolean
  readonly busy: boolean
  readonly denied: boolean
  readonly failed: boolean
}

/**
 * Whether the raw user layer already stores an `enabled` override.
 * @param user - Host user layer from the configuration form.
 * @returns true when the user has written the field.
 */
export function userOverrodeEnabled(user: unknown): boolean {
  return typeof user === 'object' && user !== null && 'enabled' in user
}

/**
 * Resolve the live preference. Desktop treats a missing user override as on.
 * @param snapshot - current configuration-form snapshot.
 * @param desktop - whether the page is running inside the Desktop shell.
 * @returns whether notifications may fire.
 */
export function resolveNotificationsEnabled(
  snapshot: ConfigFormSnapshot<SessionNotificationSettings>,
  desktop: boolean,
): boolean {
  if (snapshot.status !== 'ready' || snapshot.value === undefined) return false
  if (userOverrodeEnabled(snapshot.user)) return snapshot.value.enabled
  return desktop || snapshot.value.enabled
}

/** Owns the Settings switch and the ordered Host write. */
export class SessionNotificationPreference {
  /** Observable row state. */
  readonly state: SnapshotStore<SessionNotificationPreferenceState>
  private readonly unsubscribe: () => void
  private busy = false
  private denied = false
  private failed = false

  /**
   * @param form - Host configuration form for this plugin.
   * @param desktop - whether the page is running inside the Desktop shell.
   */
  constructor(
    private readonly form: ConfigForm<SessionNotificationSettings>,
    private readonly desktop: boolean,
  ) {
    this.state = createSnapshotStore(this.snapshot())
    this.unsubscribe = form.subscribe(() => { this.publish() })
  }

  /**
   * Current effective enablement used by the delivery controller.
   * @returns whether notifications may fire.
   */
  enabled(): boolean {
    return resolveNotificationsEnabled(this.form.getSnapshot(), this.desktop)
  }

  /**
   * Persist the requested switch. Web asks for notification permission before enabling.
   * @param enabled - requested preference.
   * @returns completion after the write or permission check settles.
   */
  async setEnabled(enabled: boolean): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.denied = false
    this.failed = false
    this.publish()
    try {
      if (enabled && !this.desktop) {
        const permission = await requestNotificationPermission()
        if (permission !== 'granted') {
          this.denied = true
          return
        }
      }
      const accepted = await this.form.set('enabled', enabled)
      this.failed = !accepted
    } catch (_error) {
      // The row reports the failed write while the form retains the accepted value.
      this.failed = true
    } finally {
      this.busy = false
      this.publish()
    }
  }

  /** Release the form subscription. */
  dispose(): void {
    this.unsubscribe()
  }

  private snapshot(): SessionNotificationPreferenceState {
    const form = this.form.getSnapshot()
    return {
      ready: form.status === 'ready',
      writable: form.writable,
      enabled: resolveNotificationsEnabled(form, this.desktop),
      busy: this.busy,
      denied: this.denied,
      failed: this.failed,
    }
  }

  private publish(): void {
    this.state.set(this.snapshot())
  }
}

/**
 * Whether this page is the Desktop shell.
 * @returns true when the Desktop preload exposed `dshDesktop`.
 */
export function isDesktopShell(): boolean {
  return desktopNotifications() !== undefined || 'dshDesktop' in globalThis
}
