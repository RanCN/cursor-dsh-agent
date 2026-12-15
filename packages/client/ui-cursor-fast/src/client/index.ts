/** Cursor Fast mode switch inside the composer model menu and active trigger badge. */
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { FastModeModelLabel, FastModeToggle, type FastModeToggleInjected } from './FastModeToggle.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type CursorFastKey } from './locales.ts'

export type { CursorFastKey } from './locales.ts'
export { FastModeModelLabel, FastModeToggle, type FastModeLabelProps, type FastModeToggleInjected, type FastModeToggleProps } from './FastModeToggle.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Cursor Fast mode toggle copy. */
    'cursor-fast': CursorFastKey
  }
}

/** Services required for registering the Fast toggle and localized copy. */
export const inject = ['slots', 'remote', 'remote.commands', 'locale']

/**
 * Register the Cursor Fast mode dictionary, model-menu switch row, and active trigger badge.
 * @param ctx - browser plugin root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-cursor-fast: dictionaries')

  ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
    name: 'conversation.input.model.options',
    id: 'cursor-fast',
    locale: NS,
    inject: (sessionId: SessionId): FastModeToggleInjected => ({
      setFastMode: async (enabled: boolean) => {
        const command = enabled ? '/fast on' : '/fast off'
        const result = await ctx.remote.commands.execute(sessionId, command, [])
        if (!result.ok) return `${result.error.message} (${result.error.code})`
        if (result.value === undefined) return `unknown command: ${command}`
        if (result.value.result.kind === 'error') return result.value.result.text
        return null
      },
    }),
  }, FastModeToggle))

  ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
    name: 'conversation.input.model.label',
    locale: NS,
  }, FastModeModelLabel))
}
