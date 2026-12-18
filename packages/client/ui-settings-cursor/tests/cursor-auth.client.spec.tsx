// @vitest-environment jsdom
/**
 * Cursor Models-card extras and first-run onboarding: login, cancel, logout,
 * popup-blocked copy, and API-key save.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  allowAllAccess,
  contextMenuHook,
  makeTranslate,
  responsiveHooks,
  themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CursorAuthStatus, CursorLoginEvent } from '@deepseek-ai/dsh-agent-loop-cursor/auth-types'
import type {} from '../src/client/index.ts'
import { CursorCardExtras, type CursorCardExtrasProps } from '../src/client/CursorCardExtras.tsx'
import { CursorOnboardingDialog, type CursorOnboardingDialogProps } from '../src/client/CursorOnboardingDialog.tsx'
import { zh } from '../src/client/locales.ts'
import type { CursorCredentialsFace, CursorRemoteFace } from '../src/client/login.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const t: CursorCardExtrasProps['t'] = makeTranslate(zh, commonZh)

function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

const sessions: SessionListState = {
  ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
}
const workspaces: WorkspaceSnapshot = {
  items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const noStatus: SessionStatusSnapshot = new Map()
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

const standard: GlobalStandardProps = {
  useSessions: hook(sessions),
  useSessionStatus: hook(noStatus),
  useSessionRetainInfo: () => undefined,
  usePanelInfo,
  useContextMenu: contextMenuHook(), ...responsiveHooks(), ...themeHooks(), useResource,
  useWorkspaces: hook(workspaces),
  ...allowAllAccess,
}

function remoteOf(options: {
  status?: CursorAuthStatus
  login?: CursorLoginEvent[]
} = {}): CursorRemoteFace {
  return {
    status: async () => ({ ok: true, value: options.status ?? { loggedIn: false, inFlight: false } }),
    login: () => {
      const events = options.login ?? [
        { type: 'notice', message: 'open', url: 'https://cursor.com/login' },
        { type: 'settled', status: 'authorized' },
      ]
      return {
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event
        },
        send() {},
        end() {},
        dispose() {},
      }
    },
    cancelLogin: async () => ({ ok: true, value: undefined }),
    logout: async () => ({ ok: true, value: undefined }),
  }
}

function extrasProps(remote: CursorRemoteFace): CursorCardExtrasProps {
  return {
    ...standard,
    provider: {
      provider: 'cursor-sdk',
      displayName: 'Cursor SDK',
      settingsNs: 'llm-cursor-catalog',
      settingsPath: [],
      active: true,
    },
    configured: true,
    keyConfigured: false,
    remote,
    subscribe: () => () => {},
    t,
  }
}

describe('Cursor Models card extras', () => {
  it('starts login, opens the notice URL, and refreshes signed-in status', async () => {
    const popup = { closed: false, location: { replace: vi.fn() }, close: vi.fn() }
    vi.stubGlobal('open', vi.fn(() => popup))
    let loggedIn = false
    const remote = remoteOf()
    remote.status = async () => ({
      ok: true,
      value: loggedIn
        ? { loggedIn: true, email: 'dev@example.com', expiresAt: Date.now() + 60_000, inFlight: false }
        : { loggedIn: false, inFlight: false },
    })
    const originalLogin = remote.login
    remote.login = (signal) => {
      loggedIn = true
      return originalLogin(signal)
    }
    render(<CursorCardExtras {...extrasProps(remote)} />)
    expect(await screen.findByText('未登录')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '登录 Cursor' }))
    await waitFor(() => {
      expect(popup.location.replace).toHaveBeenCalledWith('https://cursor.com/login')
    })
    expect(await screen.findByText('已登录为 dev@example.com')).toBeTruthy()
  })

  it('offers a copyable link when the browser blocks the login window', async () => {
    vi.stubGlobal('open', vi.fn(() => null))
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    render(<CursorCardExtras {...extrasProps(remoteOf({
      login: [{ type: 'notice', message: 'open', url: 'https://cursor.com/login' }],
    }))} />)
    fireEvent.click(await screen.findByRole('button', { name: '登录 Cursor' }))
    expect(await screen.findByText('https://cursor.com/login')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '复制登录链接' }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith('https://cursor.com/login') })
  })
})

describe('Cursor first-run onboarding', () => {
  it('completes after a saved API key and stays hidden when a key is already configured', async () => {
    const complete = vi.fn()
    const credentials: CursorCredentialsFace = {
      describe: async () => ({ ok: true, value: { CURSOR_API_KEY: { configured: false } } }),
      set: async () => ({ ok: true, value: undefined }),
    }
    const props: CursorOnboardingDialogProps = {
      ...standard,
      complete,
      remote: remoteOf(),
      credentials,
      t,
      stepId: 'cursor-auth',
      openSection: () => {},
    }
    const view = render(<CursorOnboardingDialog {...props} />)
    expect(await screen.findByText('连接 Cursor 后继续')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '使用 API Key' }))
    fireEvent.change(screen.getByPlaceholderText('粘贴 CURSOR_API_KEY'), { target: { value: 'cursor-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }))
    await waitFor(() => { expect(complete).toHaveBeenCalled() })
    view.unmount()

    credentials.describe = async () => ({ ok: true, value: { CURSOR_API_KEY: { configured: true } } })
    render(<CursorOnboardingDialog {...props} />)
    await waitFor(() => { expect(complete).toHaveBeenCalledTimes(2) })
    expect(screen.queryByText('连接 Cursor 后继续')).toBeNull()
  })
})
