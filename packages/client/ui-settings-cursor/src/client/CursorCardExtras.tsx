/** Login status and actions rendered inside the Cursor Models card. */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { CursorAuthStatus } from '@deepseek-ai/dsh-agent-loop-cursor/auth-types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import {
  followCursorLogin,
  navigateLoginTab,
  preopenLoginTab,
  type CursorRemoteFace,
} from './login.ts'
import type { NS } from './locales.ts'
import css from './CursorAuth.module.css'

/** Callbacks the Cursor card extras invoke. */
export interface CursorCardExtrasInjected {
  /** Cursor login Remote. */
  remote: CursorRemoteFace
  /** Re-read login status after a credential change. */
  subscribe: (listener: () => void) => () => void
}

/** Full props of the Cursor provider-card extras. */
export type CursorCardExtrasProps =
  PropsRuntime<'settings.models.provider-card'> & InjectFace<CursorCardExtrasInjected> & PropsLocale<typeof NS>

/**
 * Show Cursor login state on the Models card and start or withdraw a login.
 * @param props - card owner facts, Remote callbacks, and localized copy.
 * @returns the extras block, or null when this card is not the Cursor route.
 */
export function CursorCardExtras(props: CursorCardExtrasProps): ReactNode {
  const { remote, subscribe, t } = props
  const [status, setStatus] = useState<CursorAuthStatus | undefined>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [blockedUrl, setBlockedUrl] = useState<string | undefined>()
  const [copied, setCopied] = useState(false)
  const [abort, setAbort] = useState<AbortController | undefined>()

  const refresh = useCallback(async () => {
    const result = await remote.status()
    if (result.ok) setStatus(result.value)
  }, [remote])

  useEffect(() => {
    void refresh()
    return subscribe(() => { void refresh() })
  }, [refresh, subscribe])

  const startLogin = useCallback(async () => {
    const popup = preopenLoginTab()
    const controller = new AbortController()
    setAbort(controller)
    setBusy(true)
    setError(undefined)
    setBlockedUrl(undefined)
    setCopied(false)
    try {
      const settled = await followCursorLogin(remote, controller.signal, (notice) => {
        if (notice.url === undefined) return
        if (!navigateLoginTab(popup, notice.url)) setBlockedUrl(notice.url)
      })
      if (settled === 'cancelled') popup?.close()
      await refresh()
    } catch (cause: unknown) {
      popup?.close()
      if (!controller.signal.aborted) {
        setError(t('loginFailed').replace('{message}', () => cause instanceof Error ? cause.message : String(cause)))
      }
    } finally {
      setBusy(false)
      setAbort(undefined)
    }
  }, [refresh, remote, t])

  const cancelLogin = useCallback(() => {
    abort?.abort()
    void remote.cancelLogin()
  }, [abort, remote])

  const signOut = useCallback(async () => {
    setBusy(true)
    setError(undefined)
    const result = await remote.logout()
    if (!result.ok) setError(t('loginFailed').replace('{message}', () => result.error.message))
    await refresh()
    setBusy(false)
  }, [refresh, remote, t])

  const copyLink = useCallback(async () => {
    if (blockedUrl === undefined) return
    await navigator.clipboard.writeText(blockedUrl)
    setCopied(true)
  }, [blockedUrl])

  const onSignOut = useCallback(() => { void signOut() }, [signOut])
  const onStartLogin = useCallback(() => { void startLogin() }, [startLogin])
  const onCopyLink = useCallback(() => { void copyLink() }, [copyLink])

  if (props.provider.provider !== 'cursor-sdk') return null

  const expiry = status?.expiresAt === undefined
    ? undefined
    : t('expires').replace('{when}', () => new Date(status.expiresAt ?? 0).toLocaleString())

  return (
    <div className={css.extras}>
      <p className={css.status}>
        {status?.loggedIn === true
          ? (status.email === undefined ? t('signedIn') : t('signedInAs').replace('{email}', () => status.email ?? ''))
          : t('signedOut')}
      </p>
      {expiry !== undefined && <p className={css.hint}>{expiry}</p>}
      {status?.loggedIn === true && <p className={css.hint}>{t('logoutHint')}</p>}
      {busy && <p className={css.hint}>{t('signingIn')}</p>}
      {blockedUrl !== undefined && (
        <>
          <p className={css.hint}>{t('popupBlocked')}</p>
          <p className={css.link}>{blockedUrl}</p>
        </>
      )}
      {error !== undefined && <p className={css.error}>{error}</p>}
      <div className={css.actions}>
        {status?.loggedIn === true
          ? <Button variant="outline" size="sm" disabled={busy} onClick={onSignOut}>{t('signOut')}</Button>
          : (
            <Button variant="primary" size="sm" disabled={busy} onClick={onStartLogin}>
              {t('signIn')}
            </Button>
          )}
        {busy && <Button variant="ghost" size="sm" onClick={cancelLogin}>{t('cancelLogin')}</Button>}
        {blockedUrl !== undefined && (
          <Button variant="outline" size="sm" onClick={onCopyLink}>
            {copied ? t('copied') : t('copyLink')}
          </Button>
        )}
      </div>
    </div>
  )
}
