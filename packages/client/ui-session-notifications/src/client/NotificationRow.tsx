/** General Settings row for Session completion and attention notifications. */
import { useCallback } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionNotificationPreferenceState } from './preference.ts'
import css from './NotificationRow.module.css'

/** Registration-side preference face. */
export interface NotificationRowInjected {
  hooks: {
    preference: SnapshotStore<SessionNotificationPreferenceState>
  }
  setEnabled(enabled: boolean): Promise<void>
}

type Face = InjectFace<NotificationRowInjected> & PropsLocale<'session-notifications'>

/**
 * Render the notification preference switch.
 * @param props - settings hooks, writer, and localized copy.
 * @returns the notifications preference row.
 */
export function NotificationRow({
  usePreference, setEnabled, t,
}: PropsRuntime<'settings.general.group.notifications.item'> & Face) {
  const preference = usePreference(value => value)
  const onToggle = useCallback((enabled: boolean) => { void setEnabled(enabled) }, [setEnabled])
  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('settings.title')}</div>
      <div className={css.description}>{t('settings.description')}</div>
      {preference.denied ? <div className={css.warning}>{t('settings.denied')}</div> : null}
      {preference.failed ? <div className={css.warning}>{t('settings.failed')}</div> : null}
    </div>
    <Switch checked={preference.enabled} label={t('settings.title')}
      disabled={preference.busy || !preference.ready || !preference.writable}
      onChange={onToggle} />
  </div>
}
