/**
 * Browser half of the Cursor settings plugin: Models-card login extras and the
 * Cursor first-run credential dialog.
 * @module @deepseek-ai/dsh-client-ui-settings-cursor/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import { CursorCardExtras, type CursorCardExtrasInjected } from './CursorCardExtras.tsx'
import { CursorOnboardingDialog, type CursorOnboardingInjected } from './CursorOnboardingDialog.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type CursorSettingsKey } from './locales.ts'

export type { CursorSettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Cursor login and onboarding copy. */
    'settings.cursor': CursorSettingsKey
  }
}

/** Services required to register Cursor card extras and onboarding. */
export const inject = [
  'slots', 'locale', 'remote', 'remote.cursor', 'remote.credentials',
]

/**
 * Register Cursor dictionaries, Models-card extras, and the first-run dialog.
 * @param ctx - browser plugin root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-cursor: dictionaries')

  const subscribe = (listener: () => void): (() => void) => {
    const stopRecord = ctx.remote.$on('credentials/record-updated', listener)
    const stopReference = ctx.remote.$on('credentials/reference-updated', listener)
    const stopReset = ctx.on('connection/reset', listener)
    return () => {
      stopRecord()
      stopReference()
      stopReset()
    }
  }

  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card',
    key: 'llm-cursor-catalog',
    locale: NS,
    inject: (): CursorCardExtrasInjected => ({
      remote: ctx.remote.cursor,
      subscribe,
    }),
  }, CursorCardExtras))

  ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding',
    id: 'cursor-auth',
    order: 1,
    locale: NS,
    inject: (): CursorOnboardingInjected => ({
      remote: ctx.remote.cursor,
      credentials: ctx.remote.credentials,
    }),
  }, CursorOnboardingDialog))
}
