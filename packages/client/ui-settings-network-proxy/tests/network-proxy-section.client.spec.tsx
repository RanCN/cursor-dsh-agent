// @vitest-environment jsdom
/**
 * NetworkProxySection and NetworkProxyController: mode selection, custom URL
 * validation (including SOCKS5 guidance), staged save, active routing display,
 * and draft connectivity test feedback.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type {
  SettingsFormPathOp,
  SettingsFormScope,
  SettingsFormScopeSnapshot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { NetworkProxyStatus, NetworkProxyTestRequest, NetworkProxyTestResponse } from '../src/types.ts'
import type {} from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'
import {
  NetworkProxyController,
  type NetworkProxyRemoteClient,
  type NetworkProxySettings,
} from '../src/client/network-proxy-controller.ts'
import { NetworkProxySection, type NetworkProxySectionProps } from '../src/client/NetworkProxySection.tsx'

afterEach(cleanup)

const t: NetworkProxySectionProps['t'] = makeTranslate(en, commonEn)

function createMockScope(initial: NetworkProxySettings = { mode: 'env', proxyUrl: '', noProxy: '' }) {
  let state: NetworkProxySettings = { ...initial }
  let userRecord: Record<string, unknown> = {}
  let revision = 1
  const store = createSnapshotStore<SettingsFormScopeSnapshot<NetworkProxySettings>>({
    status: 'ready',
    writable: true,
    value: state,
    base: { mode: 'env', proxyUrl: '', noProxy: '' },
    user: userRecord,
    revision,
  })
  const mutate = vi.fn(async (ops: readonly SettingsFormPathOp[]) => {
    const next: Record<string, unknown> = { ...state }
    const nextUser: Record<string, unknown> = { ...userRecord }
    for (const op of ops) {
      const key = op.path[0]
      if (key === undefined) continue
      if (op.op === 'set') {
        next[key] = op.value
        nextUser[key] = op.value
      } else {
        Reflect.deleteProperty(next, key)
        Reflect.deleteProperty(nextUser, key)
      }
    }
    state = next
    userRecord = nextUser
    revision += 1
    store.set({
      ...store.getSnapshot(),
      value: state,
      user: nextUser,
      revision,
    })
    return true
  })
  const scope: SettingsFormScope<NetworkProxySettings> = {
    getSnapshot: () => store.getSnapshot(),
    subscribe: listener => store.subscribe(listener),
    mutate,
  }
  return { scope, mutate }
}

function renderSection(options: {
  initial?: NetworkProxySettings
  status?: NetworkProxyStatus
  testResponse?: RemoteResult<NetworkProxyTestResponse>
} = {}) {
  const { scope, mutate } = createMockScope(options.initial)
  const statusValue: NetworkProxyStatus = options.status ?? {
    mode: options.initial?.mode ?? 'env',
    activeSource: 'none',
    effectiveNoProxy: '',
    probeUrl: 'https://api2.cursor.sh',
    diagnostics: [],
  }
  const statusFn = vi.fn(async (): Promise<RemoteResult<NetworkProxyStatus>> => ({
    ok: true,
    value: statusValue,
  }))
  const testFn = vi.fn(async (_req: NetworkProxyTestRequest): Promise<RemoteResult<NetworkProxyTestResponse>> =>
    options.testResponse ?? {
      ok: true,
      value: {
        ok: true,
        latencyMs: 84,
        targetHost: 'api2.cursor.sh:443',
        viaProxy: 'http://127.0.0.1:7897',
        alpnProtocol: 'h2',
      },
    })
  const remote: NetworkProxyRemoteClient = { status: statusFn, test: testFn }
  const controller = new NetworkProxyController(scope, remote)
  const face = controller.inject()
  const useNetworkProxy = bindSnapshotSelector(face.hooks.networkProxy)
  const props = {
    close: vi.fn(),
    t,
    useNetworkProxy,
    edit: face.edit,
    resetField: face.resetField,
    save: face.save,
    discard: face.discard,
    selectMode: face.selectMode,
    refreshStatus: face.refreshStatus,
    runTest: face.runTest,
  } as NetworkProxySectionProps
  void controller.loadStatus()
  const view = render(<NetworkProxySection {...props} />)
  return { controller, mutate, statusFn, testFn, view }
}

describe('NetworkProxySection', () => {
  it('renders active status and lets the user configure http://127.0.0.1:7897 and save', async () => {
    const { controller, mutate, testFn } = renderSection()
    try {
      await waitFor(() => {
        expect(screen.getByText('Direct connection')).toBeTruthy()
      })

      // Open mode selector and choose Custom proxy.
      fireEvent.click(screen.getByRole('button', { name: /Proxy mode/i }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Custom proxy' }))

      const urlInput = screen.getByLabelText('Proxy URL')
      const saveButton = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement

      // Empty custom URL blocks saving.
      expect(saveButton.disabled).toBe(true)

      // SOCKS5 URL shows helpful HTTP-port guidance and blocks saving.
      fireEvent.change(urlInput, { target: { value: 'socks5://127.0.0.1:7897' } })
      expect(screen.getByText(/SOCKS URLs are not supported/i)).toBeTruthy()
      expect(saveButton.disabled).toBe(true)

      // Valid HTTP proxy URL unlocks both connection test and save.
      fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:7897' } })
      expect(saveButton.disabled).toBe(false)

      // Test draft connectivity before saving.
      fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
      await waitFor(() => {
        expect(screen.getByText(/Connected to api2\.cursor\.sh:443 via H2 in 84 ms/i)).toBeTruthy()
      })
      expect(testFn).toHaveBeenCalledWith({
        mode: 'custom',
        proxyUrl: 'http://127.0.0.1:7897',
      })

      // Save commits both mode and proxyUrl atomically.
      fireEvent.click(saveButton)
      await waitFor(() => {
        expect(mutate).toHaveBeenCalledTimes(1)
      })
      expect(mutate.mock.calls[0]?.[0]).toEqual([
        { op: 'set', path: ['mode'], value: 'custom' },
        { op: 'set', path: ['proxyUrl'], value: 'http://127.0.0.1:7897' },
      ])
    } finally {
      controller.dispose()
    }
  })

  it('surfaces actionable guidance when the proxy port refuses connections', async () => {
    const { controller } = renderSection({
      initial: { mode: 'custom', proxyUrl: 'http://127.0.0.1:7897', noProxy: '' },
      testResponse: {
        ok: true,
        value: {
          ok: false,
          latencyMs: 3,
          targetHost: 'api2.cursor.sh:443',
          viaProxy: 'http://127.0.0.1:7897',
          errorCode: 'ECONNREFUSED',
          errorMessage: 'connect ECONNREFUSED 127.0.0.1:7897',
        },
      },
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
      await waitFor(() => {
        expect(screen.getByText(/Could not reach proxy/i)).toBeTruthy()
      })
    } finally {
      controller.dispose()
    }
  })
})
