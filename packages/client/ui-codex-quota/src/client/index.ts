/**
 * Browser half of the Codex quota plugin: registers the sidebar footer quota
 * gauge, settings launcher, and floating usage popover card backed by
 * `ctx.remote.codex`.
 *
 * @module @deepseek-ai/dsh-client-ui-codex-quota/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { CodexQuotaSnapshot } from '@deepseek-ai/dsh-agent-loop-codex/quota-types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { CodexQuotaLauncher, type CodexQuotaInjected } from './CodexQuotaLauncher.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type CodexQuotaKey } from './locales.ts'

export type { CodexQuotaKey } from './locales.ts'
export {
  CodexQuotaLauncher,
  type CodexQuotaInjected,
  type CodexQuotaLauncherProps,
} from './CodexQuotaLauncher.tsx'
export { QuotaGaugeIcon, type QuotaGaugeIconProps } from './QuotaGaugeIcon.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Codex quota gauge and usage popover copy. */
    'codex.quota': CodexQuotaKey
  }
}

/** Services required to register the Codex quota launcher and live stream. */
export const inject = ['slots', 'locale', 'remote', 'remote.codex']

/**
 * Register Codex quota dictionaries, live rate-limit subscription, and sidebar footer launcher.
 * @param ctx - browser plugin root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-codex-quota: dictionaries')

  const listeners = new Set<(snapshot: CodexQuotaSnapshot) => void>()
  const emit = (snapshot: CodexQuotaSnapshot): void => {
    for (const listener of [...listeners]) listener(snapshot)
  }

  let watchAbort: AbortController | undefined
  const startWatch = (): void => {
    watchAbort?.abort()
    const controller = new AbortController()
    watchAbort = controller
    void (async () => {
      const stream = ctx.remote.codex.watch(controller.signal)
      try {
        for await (const snapshot of stream) {
          if (controller.signal.aborted) break
          emit(snapshot)
        }
      } catch (_streamError: unknown) {
        // Reconnect and explicit popover opens refresh snapshots when the background stream closes.
      } finally {
        stream.dispose()
      }
    })()
  }

  startWatch()
  ctx.effect(() => () => { watchAbort?.abort() }, 'ui-codex-quota: watch')
  ctx.on('connection/reset', () => {
    startWatch()
    void ctx.remote.codex.snapshot().then((result) => {
      if (result.ok) emit(result.value)
    })
  })

  const injected: CodexQuotaInjected = {
    loadSnapshot: async () => {
      const result = await ctx.remote.codex.snapshot()
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    activeLocale: () => ctx.locale.getSnapshot().active,
  }

  ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher',
    locale: NS,
    inject: () => injected,
  }, CodexQuotaLauncher))
}
