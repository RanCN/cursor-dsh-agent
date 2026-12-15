// @vitest-environment jsdom
/**
 * FastModeToggle and FastModeModelLabel over the `cursorFast` projection:
 * hidden for unsupported models and subagents, defaults to unchecked (OFF),
 * sends `/fast on|off` on click, reports failures, and shows the `Fast` badge
 * on the composer trigger only when Fast mode is active.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { CursorFastProjection } from '@deepseek-ai/dsh-agent-loop-cursor/fast-types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type {} from '../src/client/index.ts'
import {
  FastModeModelLabel,
  FastModeToggle,
  type FastModeLabelProps,
  type FastModeToggleProps,
} from '../src/client/FastModeToggle.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t: FastModeToggleProps['t'] = makeTranslate(zh, commonZh)

function setupToggle(
  projection: CursorFastProjection | undefined,
  options: {
    setFastMode?: (enabled: boolean) => Promise<string | null>
    reportFailure?: (message: string) => void
    locked?: boolean
    subagent?: boolean
    listedSubagent?: boolean
  } = {},
) {
  const store = createSnapshotStore<{ value: CursorFastProjection | undefined }>({ value: projection })
  const useProjection = (_key: string, selector?: (v: unknown) => unknown) =>
    bindSnapshotSelector(store)(s => (selector ?? (v => v))(s.value))
  const useSession = (selector: (snapshot: { subagent: unknown }) => unknown) =>
    selector({ subagent: options.subagent ? { id: 'sub-1' } : null })
  const useSessions = (selector: (state: { byId: Record<string, { origin?: string }> }) => unknown) =>
    selector({ byId: { 'session-1': { origin: options.listedSubagent ? 'subagent' : 'user' } } })
  const setFastMode = options.setFastMode ?? vi.fn(() => Promise.resolve<string | null>(null))
  const reportFailure = options.reportFailure ?? vi.fn()
  const props = {
    sessionId: 'session-1',
    useProjection,
    useSession,
    useSessions,
    locked: options.locked ?? false,
    reportFailure,
    setFastMode,
    t,
  } as unknown as FastModeToggleProps
  const view = render(<FastModeToggle {...props} />)
  return { store, setFastMode, reportFailure, view }
}

function setupLabel(
  projection: CursorFastProjection | undefined,
  placement: 'trigger' | 'option' | 'transcript' = 'trigger',
) {
  const store = createSnapshotStore<{ value: CursorFastProjection | undefined }>({ value: projection })
  const useProjection = (_key: string, selector?: (v: unknown) => unknown) =>
    bindSnapshotSelector(store)(s => (selector ?? (v => v))(s.value))
  const props = {
    model: { id: 'composer-2.5', name: 'Composer 2.5' },
    placement,
    useProjection,
    t,
  } as unknown as FastModeLabelProps
  const view = render(<FastModeModelLabel {...props} />)
  return { store, view }
}

describe('FastModeToggle', () => {
  it('renders nothing when projection is absent, unsupported, or session is a subagent', () => {
    const absent = setupToggle(undefined)
    expect(absent.view.container.innerHTML).toBe('')
    cleanup()

    const unsupported = setupToggle({ supported: false, enabled: false, pending: false })
    expect(unsupported.view.container.innerHTML).toBe('')
    cleanup()

    const subagent = setupToggle({ supported: true, enabled: false, pending: false }, { subagent: true })
    expect(subagent.view.container.innerHTML).toBe('')
    cleanup()

    const listedSubagent = setupToggle({ supported: true, enabled: false, pending: false }, { listedSubagent: true })
    expect(listedSubagent.view.container.innerHTML).toBe('')
  })

  it('renders an unchecked switch by default and calls setFastMode(true) on click', async () => {
    const setFastMode = vi.fn(() => Promise.resolve<string | null>(null))
    setupToggle({ supported: true, enabled: false, pending: false }, { setFastMode })
    const sw = screen.getByRole('switch')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.textContent).toBe('Fast 模式')

    fireEvent.click(sw)
    await waitFor(() => {
      expect(setFastMode).toHaveBeenCalledWith(true)
    })
  })

  it('calls setFastMode(false) when currently enabled and disables when locked or pending', async () => {
    const setFastMode = vi.fn(() => Promise.resolve<string | null>(null))
    setupToggle({ supported: true, enabled: true, pending: false }, { setFastMode })
    const sw = screen.getByRole('switch')
    expect(sw.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(sw)
    await waitFor(() => {
      expect(setFastMode).toHaveBeenCalledWith(false)
    })
    cleanup()

    setupToggle({ supported: true, enabled: false, pending: true })
    const pendingSw = screen.getByRole('switch')
    expect((pendingSw as HTMLButtonElement).disabled).toBe(true)
    expect(pendingSw.getAttribute('aria-checked')).toBe('true')
    cleanup()

    setupToggle({ supported: true, enabled: false, pending: false }, { locked: true })
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
  })

  it('reports command failures and rejected promises through reportFailure', async () => {
    const reportFailure = vi.fn()
    const setFastMode = vi.fn()
      .mockResolvedValueOnce('model unsupported')
      .mockRejectedValueOnce(new Error('rpc disconnected'))
    setupToggle({ supported: true, enabled: false, pending: false }, { setFastMode, reportFailure })

    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => {
      expect(reportFailure).toHaveBeenCalledWith('切换 Fast 模式失败：model unsupported')
    })

    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => {
      expect(reportFailure).toHaveBeenCalledWith('切换 Fast 模式失败：rpc disconnected')
    })
  })
})

describe('FastModeModelLabel', () => {
  it('renders plain model name when Fast is off, unsupported, or not in trigger placement', () => {
    const off = setupLabel({ supported: true, enabled: false, pending: false }, 'trigger')
    expect(off.view.container.textContent).toBe('Composer 2.5')
    cleanup()

    const unsupported = setupLabel({ supported: false, enabled: true, pending: false }, 'trigger')
    expect(unsupported.view.container.textContent).toBe('Composer 2.5')
    cleanup()

    const option = setupLabel({ supported: true, enabled: true, pending: false }, 'option')
    expect(option.view.container.textContent).toBe('Composer 2.5')
  })

  it('appends the Fast badge on trigger placement when Fast is active', () => {
    setupLabel({ supported: true, enabled: true, pending: false }, 'trigger')
    expect(screen.getByText('Composer 2.5')).toBeTruthy()
    expect(screen.getByText('Fast')).toBeTruthy()
  })
})
