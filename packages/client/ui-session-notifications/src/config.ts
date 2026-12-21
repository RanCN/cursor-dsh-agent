/** Host-backed preference for Session completion and attention notifications. */

/** Settings namespace owned by this plugin's Loader entry. */
export const SESSION_NOTIFICATIONS_NAMESPACE = 'ui-session-notifications'

/** Durable notification preference projected to the browser. */
export interface SessionNotificationSettings {
  /** Whether background Session completion and attention raise a system notification. */
  enabled: boolean
}
