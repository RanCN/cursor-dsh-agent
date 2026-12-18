/** Browser helpers for Cursor login notices and the write-only API-key path. */

import type { CursorAuthStatus, CursorLoginEvent } from '@deepseek-ai/dsh-agent-loop-cursor/auth-types'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'

/** Cursor credential reference saved by the Models page and onboarding. */
export const CURSOR_API_KEY_REF = 'CURSOR_API_KEY'

/** Cursor login record address described by the credentials Remote. */
export const CURSOR_LOGIN_RECORD = 'agent-loop-cursor/login'

/** Remote face used by the Cursor settings plugin. */
export interface CursorRemoteFace {
  status(): Promise<RemoteResult<CursorAuthStatus>>
  login(signal?: AbortSignal): RemoteStreamHandle<CursorLoginEvent, never>
  cancelLogin(): Promise<RemoteResult<void>>
  logout(): Promise<RemoteResult<void>>
}

/** Credentials Remote methods this plugin calls. */
export interface CursorCredentialsFace {
  describe(refs: string[]): Promise<RemoteResult<Record<string, { configured: boolean }>>>
  set(ref: string, value: string): Promise<RemoteResult<void>>
}

/**
 * Open a blank tab during the click that starts login, so the later URL can
 * navigate it without a second popup gesture.
 * @returns the opened window, or `null` when the browser blocked it.
 */
export function preopenLoginTab(): Window | null {
  return window.open('about:blank', '_blank')
}

/**
 * Send a preopened tab to the login URL, or report that the user must open it.
 * @param popup - window from {@link preopenLoginTab}.
 * @param url - Cursor login page.
 * @returns whether the tab accepted the navigation.
 */
export function navigateLoginTab(popup: Window | null, url: string): boolean {
  if (popup === null || popup.closed) return false
  popup.location.replace(url)
  return true
}

/**
 * Drive one Cursor login stream until it settles.
 * @param remote - Cursor Remote namespace.
 * @param signal - aborting withdraws the attempt.
 * @param onNotice - receives each notice, including the login URL.
 * @returns the settlement status.
 */
export async function followCursorLogin(
  remote: CursorRemoteFace,
  signal: AbortSignal,
  onNotice: (event: Extract<CursorLoginEvent, { type: 'notice' }>) => void,
): Promise<'authorized' | 'cancelled'> {
  const stream = remote.login(signal)
  try {
    for await (const event of stream) {
      if (event.type === 'notice') onNotice(event)
      if (event.type === 'settled') return event.status
    }
    return signal.aborted ? 'cancelled' : 'authorized'
  } finally {
    stream.dispose()
  }
}

/**
 * Read whether a stored Cursor API key is configured.
 * @param credentials - credentials Remote namespace.
 * @returns whether `CURSOR_API_KEY` is configured.
 */
export async function cursorApiKeyConfigured(credentials: CursorCredentialsFace): Promise<boolean> {
  const described = await credentials.describe([CURSOR_API_KEY_REF])
  if (!described.ok) return false
  return described.value[CURSOR_API_KEY_REF]?.configured === true
}
