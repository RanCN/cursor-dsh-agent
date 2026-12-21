/** Session notification preference, Host half: exposes the durable `enabled` field. */
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionNotificationSettings } from './config.ts'

export {
  SESSION_NOTIFICATIONS_NAMESPACE, type SessionNotificationSettings,
} from './config.ts'

/** Live preference; the browser receives the field through its synced Config. */
export type Config = SessionNotificationSettings

/** Host default is off so a Web page does not request notification permission at boot. */
export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
})

/**
 * Register the notification preference namespace.
 * @param ctx - Host plugin context.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
