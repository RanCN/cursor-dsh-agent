/** First-run Cursor credential step: sign in, or paste an API key. */

import { useCallback, useEffect, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  CURSOR_API_KEY_REF,
  cursorApiKeyConfigured,
  followCursorLogin,
  navigateLoginTab,
  preopenLoginTab,
  type CursorCredentialsFace,
  type CursorRemoteFace,
} from './login.ts'
import type { NS } from './locales.ts'
import { OnboardingModal } from './OnboardingModal.tsx'
import css from './CursorAuth.module.css'

/** Callbacks the Cursor onboarding step invokes. */
export interface CursorOnboardingInjected {
  /** Cursor login Remote. */
  remote: CursorRemoteFace
  /** Credentials Remote used to describe and save `CURSOR_API_KEY`. */
  credentials: CursorCredentialsFace
}

/** Full props of the Cursor first-run dialog. */
export type CursorOnboardingDialogProps =
  PropsRuntime<'settings.onboarding'> & InjectFace<CursorOnboardingInjected> & PropsLocale<typeof NS>

/**
 * Offer Cursor sign-in or a write-only API key while neither credential is present.
 * @param props - onboarding owner state, Remote callbacks, and localized copy.
 * @returns the blocking dialog, or null after the step completes itself.
 */
export function CursorOnboardingDialog(props: CursorOnboardingDialogProps): ReactNode {
  const { complete, remote, credentials, t, explicit = false } = props
  const [ready, setReady] = useState(false)
  const [needed, setNeeded] = useState(false)
  const [apiKeyMode, setApiKeyMode] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [blockedUrl, setBlockedUrl] = useState<string | undefined>()
  const [copied, setCopied] = useState(false)
  const [abort, setAbort] = useState<AbortController | undefined>()

  const refresh = useCallback(async () => {
    const [status, keyConfigured] = await Promise.all([
      remote.status(),
      cursorApiKeyConfigured(credentials),
    ])
    const loggedIn = status.ok && status.value.loggedIn
    if (loggedIn || keyConfigured) {
      if (!explicit) complete()
      setNeeded(false)
    } else {
      setNeeded(true)
    }
    setReady(true)
  }, [complete, credentials, explicit, remote])

  useEffect(() => {
    void refresh()
  }, [refresh])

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
      if (settled === 'authorized') {
        popup?.close()
        complete()
        return
      }
      popup?.close()
    } catch (cause: unknown) {
      popup?.close()
      if (!controller.signal.aborted) {
        setError(t('loginFailed').replace('{message}', () => cause instanceof Error ? cause.message : String(cause)))
      }
    } finally {
      setBusy(false)
      setAbort(undefined)
    }
  }, [complete, remote, t])

  const saveKey = useCallback(async () => {
    const value = apiKey.trim()
    if (value.length === 0) {
      setError(t('keyRequired'))
      return
    }
    setBusy(true)
    setError(undefined)
    const result = await credentials.set(CURSOR_API_KEY_REF, value)
    setBusy(false)
    if (!result.ok) {
      setError(t('keyFailed').replace('{message}', () => result.error.message))
      return
    }
    complete()
  }, [apiKey, complete, credentials, t])

  const copyLink = useCallback(async () => {
    if (blockedUrl === undefined) return
    await navigator.clipboard.writeText(blockedUrl)
    setCopied(true)
  }, [blockedUrl])

  const onApiKeyChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setApiKey(event.target.value)
  }, [])
  const onCopyLink = useCallback(() => { void copyLink() }, [copyLink])
  const onSaveKey = useCallback(() => { void saveKey() }, [saveKey])
  const onUseApiKey = useCallback(() => { setApiKeyMode(true) }, [])
  const onCancelLogin = useCallback(() => {
    abort?.abort()
    void remote.cancelLogin()
  }, [abort, remote])
  const onStartLogin = useCallback(() => { void startLogin() }, [startLogin])

  if (!ready || !needed) return null

  return (
    <OnboardingModal title={t('onboardingTitle')}>
      <div className={css.onboarding}>
        <p className={css.description}>{t('onboardingDescription')}</p>
        {apiKeyMode
          ? (
            <div className={css.field}>
              <label className={css.label} htmlFor="cursor-onboarding-key">{t('apiKeyLabel')}</label>
              <Input
                id="cursor-onboarding-key"
                type="password"
                autoComplete="off"
                value={apiKey}
                placeholder={t('apiKeyPlaceholder')}
                disabled={busy}
                onChange={onApiKeyChange}
              />
            </div>
          )
          : null}
        {busy && !apiKeyMode && <p className={css.hint}>{t('signingIn')}</p>}
        {blockedUrl !== undefined && (
          <>
            <p className={css.hint}>{t('popupBlocked')}</p>
            <p className={css.link}>{blockedUrl}</p>
          </>
        )}
        {error !== undefined && <p className={css.error}>{error}</p>}
        <div className={css.footer}>
          <Button variant="ghost" disabled={busy} onClick={complete}>{t('later')}</Button>
          {blockedUrl !== undefined && (
            <Button variant="outline" onClick={onCopyLink}>
              {copied ? t('copied') : t('copyLink')}
            </Button>
          )}
          {apiKeyMode
            ? (
              <Button variant="primary" disabled={busy} onClick={onSaveKey}>
                {busy ? t('savingKey') : t('saveKey')}
              </Button>
            )
            : (
              <>
                <Button variant="outline" disabled={busy} onClick={onUseApiKey}>{t('useApiKey')}</Button>
                {busy
                  ? <Button variant="ghost" onClick={onCancelLogin}>{t('cancelLogin')}</Button>
                  : <Button variant="primary" onClick={onStartLogin}>{t('signIn')}</Button>}
              </>
            )}
        </div>
      </div>
    </OnboardingModal>
  )
}
