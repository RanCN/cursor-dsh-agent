import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import CursorAuth, { CURSOR_LOGIN_KEY_SERVICE, type CursorSdkLogin } from '../src/auth.ts'
import { CURSOR_LOGIN_KEY } from '../src/login-record.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

async function boot(login: CursorSdkLogin): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(MemoryCredentials)
  await ctx.plugin(AuthorizationService)
  ctx.provide(CURSOR_LOGIN_KEY_SERVICE, login)
  await ctx.plugin(CursorAuth)
  return ctx
}

describe('Cursor login Host Remote', () => {
  it('publishes the cursor namespace without returning a minted key', async () => {
    const ctx = await boot({
      login: async () => ({ apiKey: 'minted-secret', apiKeyExpiresAtMs: Date.now() + 60_000 }),
    })
    expect(ctx.cursorAuth.typertRemote.namespace).toBe('cursor')
    expect(remoteMethods(ctx.cursorAuth)).toEqual([
      { method: 'status', invocation: { kind: 'direct' } },
      { method: 'login', mode: 'stream', invocation: { kind: 'direct' } },
      { method: 'cancelLogin', invocation: { kind: 'direct' } },
      { method: 'logout', invocation: { kind: 'direct' } },
    ])
    expect(await ctx.cursorAuth.status()).toEqual({ loggedIn: false, inFlight: false })
  })

  it('commits a login grant from the stub SDK and reports email without the key', async () => {
    const expiresAt = Date.now() + 60_000
    const ctx = await boot({
      login: async ({ onLoginUrl }) => {
        onLoginUrl('https://cursor.com/login')
        return { apiKey: 'minted-secret', email: 'dev@example.com', apiKeyExpiresAtMs: expiresAt }
      },
    })
    const events = []
    for await (const event of ctx.cursorAuth.login(new AbortController().signal)) events.push(event)
    expect(events.some(event => event.type === 'notice' && event.url === 'https://cursor.com/login')).toBe(true)
    expect(events.at(-1)).toEqual({ type: 'settled', status: 'authorized' })
    expect(JSON.stringify(events)).not.toContain('minted-secret')
    expect(await ctx.cursorAuth.status()).toEqual({
      loggedIn: true,
      email: 'dev@example.com',
      expiresAt,
      inFlight: false,
    })
    const stored = await ctx.credentials.readRecord(CURSOR_LOGIN_KEY)
    expect(stored).toMatchObject({ kind: 'grant', payload: { apiKey: 'minted-secret' } })
  })

  it('cancels an in-flight login and deletes the grant on logout', async () => {
    let release: (() => void) | undefined
    const started = Promise.withResolvers<undefined>()
    const ctx = await boot({
      login: ({ signal, onLoginUrl }) => new Promise((resolve, reject) => {
        onLoginUrl('https://cursor.com/login')
        started.resolve(undefined)
        release = () => {
          if (signal.aborted) {
            reject(signal.reason ?? new Error('aborted'))
            return
          }
          resolve({ apiKey: 'minted-secret', apiKeyExpiresAtMs: Date.now() + 60_000 })
        }
        signal.addEventListener('abort', () => {
          reject(signal.reason ?? new Error('aborted'))
        }, { once: true })
      }),
    })
    const controller = new AbortController()
    const pending = (async () => {
      const events = []
      for await (const event of ctx.cursorAuth.login(controller.signal)) events.push(event)
      return events
    })()
    await started.promise
    ctx.cursorAuth.cancelLogin()
    const events = await pending
    expect(events.at(-1)).toEqual({ type: 'settled', status: 'cancelled' })
    expect(await ctx.cursorAuth.status()).toMatchObject({ loggedIn: false, inFlight: false })

    release?.()
    await ctx.credentials.modifyRecord(CURSOR_LOGIN_KEY, async () => ({
      kind: 'grant',
      payload: { apiKey: 'minted-secret', expiresAt: Date.now() + 60_000 },
    }))
    await ctx.cursorAuth.logout()
    expect(await ctx.credentials.readRecord(CURSOR_LOGIN_KEY)).toBeUndefined()
    expect(await ctx.cursorAuth.status()).toEqual({ loggedIn: false, inFlight: false })
  })
})
