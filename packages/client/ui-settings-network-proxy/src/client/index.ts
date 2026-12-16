/**
 * Browser half of the generic Network proxy settings plugin: mounts the `networkProxy`
 * Remote client and registers a dedicated `settings.section` + `settings.section.icon`
 * while the Host serves the `network-proxy` settings namespace.
 * @module @deepseek-ai/dsh-client-ui-settings-network-proxy/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-general/client'
import networkProxyRemote from '@deepseek-ai/dsh-client-ui-settings-network-proxy/remote'
import { de, en, es, fr, ja, pt, ru, zh, type NetworkProxyLocaleKey } from './locales.ts'
import {
  NETWORK_PROXY_NS,
  NetworkProxyController,
  type NetworkProxySectionFace,
  type NetworkProxySectionState,
  type NetworkProxySettings,
} from './network-proxy-controller.ts'
import {
  NetworkProxySection,
  NetworkProxySectionIcon,
  type NetworkProxySectionProps,
} from './NetworkProxySection.tsx'

export type {
  NetworkProxyLocaleKey,
  NetworkProxySectionFace,
  NetworkProxySectionProps,
  NetworkProxySectionState,
  NetworkProxySettings,
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Network proxy settings page copy. */
    'settings.networkProxy': NetworkProxyLocaleKey
  }
}

const NS = 'settings.networkProxy' as const
const SECTION_ID = 'network-proxy'

/** Services required by the Network proxy settings client plugin. */
export const inject = ['slots', 'locale', 'remote', 'configForms']

/**
 * Mount the `networkProxy` Remote and register the dedicated Settings navigation section
 * while the Host serves the `network-proxy` settings namespace.
 * @param ctx - browser plugin context.
 * @returns after the Remote client is mounted and listeners are registered.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  await ctx.remote.$mount(networkProxyRemote)
  ctx.effect(
    () => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }),
    'ui-settings-network-proxy: dictionaries',
  )
  const t = ctx.locale.bind(NS)
  ctx.inject(['remote.networkProxy'], (scope) => {
    const controller = new NetworkProxyController(
      scope.configForms.get<NetworkProxySettings>(NETWORK_PROXY_NS),
      scope.remote.networkProxy,
    )
    scope.effect(() => () => { controller.dispose() }, 'ui-settings-network-proxy: controller')
    scope.effect(() => {
      const stopStatus = scope.remote.$on('settings/document-updated', (ns) => {
        if (ns === NETWORK_PROXY_NS) void controller.loadStatus()
      })
      const stopReset = scope.on('connection/reset', () => {
        void controller.loadStatus()
      })
      void controller.loadStatus()
      return () => {
        stopStatus()
        stopReset()
      }
    }, 'ui-settings-network-proxy: status sync')

    scope.effect(() => scope.configForms.whileServed([NETWORK_PROXY_NS], () => {
      const disposeSection = scope.slots.inject('settings.section', () => scope.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 30,
        label: () => t('nav'),
        locale: NS,
        inject: () => controller.inject(),
      }, NetworkProxySection))
      const disposeIcon = scope.slots.inject('settings.section.icon', () => scope.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
      }, NetworkProxySectionIcon))
      return () => {
        disposeIcon()
        disposeSection()
      }
    }), 'ui-settings-network-proxy: section')
  })
}
