import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { describe, expect, it } from 'vitest'
import type { SessionNotificationSettings } from '../src/config.ts'
import { resolveNotificationsEnabled, userOverrodeEnabled } from '../src/client/preference.ts'

function snapshot(
  over: Partial<ConfigFormSnapshot<SessionNotificationSettings>> = {},
): ConfigFormSnapshot<SessionNotificationSettings> {
  return {
    status: 'ready',
    value: { enabled: false },
    base: { enabled: false },
    user: undefined,
    revision: 1,
    writable: true,
    ...over,
  }
}

describe('notification preference', () => {
  it('keeps the Web default off until the user enables it', () => {
    expect(resolveNotificationsEnabled(snapshot(), false)).toBe(false)
    expect(resolveNotificationsEnabled(snapshot({ value: { enabled: true }, user: { enabled: true } }), false)).toBe(true)
  })

  it('treats a missing Desktop override as on', () => {
    expect(userOverrodeEnabled(undefined)).toBe(false)
    expect(resolveNotificationsEnabled(snapshot(), true)).toBe(true)
    expect(resolveNotificationsEnabled(snapshot({
      value: { enabled: false }, user: { enabled: false },
    }), true)).toBe(false)
  })
})
