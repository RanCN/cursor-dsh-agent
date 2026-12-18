/**
 * Cursor login Host plugin: registers the authorization flow and the browser
 * Remote that starts, cancels, and reports that login. Secrets stay on the Host.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/auth
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { Cursor } from '@cursor/sdk'
import type { SdkLoginResult } from '@cursor/sdk'
import type { AuthorizationNotice } from '@deepseek-ai/dsh-authorization'
import type {} from '@deepseek-ai/dsh-authorization'
import type {} from '@deepseek-ai/dsh-credentials'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { CursorAuthStatus, CursorLoginEvent } from './auth-types.ts'
import {
  CURSOR_LOGIN_KEY,
  cursorLoginStatusOf,
  readUnexpiredCursorLogin,
  type CursorLoginGrant,
} from './login-record.ts'

/** Replaceable Context service key for tests that stub Cursor SDK login. */
export const CURSOR_LOGIN_KEY_SERVICE = 'cursorSdkLogin'

/** Official SDK login, replaceable in tests. */
export interface CursorSdkLogin {
  /**
   * Run the official Cursor SDK login without persisting `~/.cursor/sdk/auth.json`.
   * @param options - browser suppression, URL callback, and cancellation.
   * @returns the minted key, optional email, and expiry.
   */
  login(options: {
    readonly signal: AbortSignal
    readonly onLoginUrl: (url: string) => void
  }): Promise<SdkLoginResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cursor login Host Remote. */
    cursorAuth: CursorAuth
    /** Replaceable Cursor SDK login implementation; absent in the default composition. */
    cursorSdkLogin: CursorSdkLogin
  }
}

const defaultSdkLogin: CursorSdkLogin = {
  login: options => Cursor.auth.login({
    openBrowser: false,
    store: null,
    signal: options.signal,
    onLoginUrl: options.onLoginUrl,
  }),
}

/**
 * Host service backing `ctx.remote.cursor`. Login writes `agent-loop-cursor/login`;
 * logout deletes that record and does not revoke the minted key at Cursor.
 */
export class CursorAuth extends TypertRemoteService {
  static inject = ['credentials', 'authorization']

  /** @param ctx - Host context with credentials and authorization. */
  constructor(ctx: Context) {
    super(ctx, 'cursorAuth', { namespace: 'cursor' })
  }

  async [Service.init](): Promise<void> {
    const login = this.ctx.get(CURSOR_LOGIN_KEY_SERVICE) ?? defaultSdkLogin
    this.ctx.effect(() => this.ctx.authorization.registerFlow({
      key: CURSOR_LOGIN_KEY,
      label: 'Cursor',
      methods: [{ id: 'oauth', label: 'Sign in with Cursor' }],
      run: async (session) => {
        session.notify({ message: 'Continue in your browser to sign in to Cursor.' })
        const result = await login.login({
          signal: session.signal,
          onLoginUrl: (url) => {
            session.notify({
              message: 'Open this page to continue signing in to Cursor.',
              url,
            })
          },
        })
        const grant: CursorLoginGrant = {
          apiKey: result.apiKey,
          ...result.email === undefined ? {} : { email: result.email },
          expiresAt: result.apiKeyExpiresAtMs,
        }
        await session.commit({ kind: 'grant', payload: grant })
      },
    }), 'cursorAuth.registerFlow()')
  }

  /**
   * Report whether an unexpired Cursor login is stored.
   * @returns login presence, email, expiry, and whether an attempt is running.
   */
  @Remote
  async status(): Promise<CursorAuthStatus> {
    const grant = await readUnexpiredCursorLogin(this.ctx.credentials)
    const inFlight = this.ctx.authorization.describe(CURSOR_LOGIN_KEY)?.inFlight === true
    return { ...cursorLoginStatusOf(grant), inFlight }
  }

  /**
   * Start Cursor SDK login and stream notices until the attempt settles.
   * @param signal - stream lifetime; aborting it withdraws the attempt.
   * @returns notices, then the settlement.
   */
  @Remote({ mode: 'stream' })
  async *login(signal: AbortSignal): AsyncIterable<CursorLoginEvent> {
    const pending: CursorLoginEvent[] = []
    let wake: (() => void) | undefined
    const push = (event: CursorLoginEvent): void => {
      pending.push(event)
      wake?.()
    }
    const begun = this.ctx.authorization.begin({
      key: CURSOR_LOGIN_KEY,
      interaction: {
        notify: (notice: AuthorizationNotice) => {
          push({
            type: 'notice',
            message: notice.message,
            ...notice.url === undefined ? {} : { url: notice.url },
            ...notice.code === undefined ? {} : { code: notice.code },
          })
        },
        prompt: () => Promise.reject(new HarnessError(
          'Cursor login does not ask a follow-up question',
          'CURSOR_LOGIN_PROMPT',
        )),
      },
      signal,
    }).then(
      outcome => ({ ok: true as const, outcome }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    try {
      while (!signal.aborted) {
        const next = pending.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        const raced = await Promise.race([
          begun,
          new Promise<'wait'>((resolve) => { wake = () => { resolve('wait') } }),
        ])
        if (raced === 'wait') continue
        for (const event of pending) yield event
        pending.length = 0
        if (!raced.ok) throw raced.error
        yield { type: 'settled', status: raced.outcome.status }
        return
      }
      this.ctx.authorization.cancel(CURSOR_LOGIN_KEY)
      yield { type: 'settled', status: 'cancelled' }
    } finally {
      wake = undefined
    }
  }

  /**
   * Withdraw the running Cursor login attempt.
   */
  @Remote
  cancelLogin(): void {
    this.ctx.authorization.cancel(CURSOR_LOGIN_KEY)
  }

  /**
   * Delete the stored Cursor login grant. The minted key stays valid at Cursor
   * until it expires or is revoked from the Cursor dashboard.
   */
  @Remote
  async logout(): Promise<void> {
    await this.ctx.credentials.deleteRecord(CURSOR_LOGIN_KEY)
  }
}

export default CursorAuth
