// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CodexQuotaSnapshot } from '@deepseek-ai/dsh-agent-loop-codex/quota-types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '../src/client/index.ts'
import { CodexQuotaLauncher } from '../src/client/CodexQuotaLauncher.tsx'
import { en, type CodexQuotaKey } from '../src/client/locales.ts'
import {
  accountDisplayLabel,
  accountMonogram,
  buildSevenDayBars,
  formatCompactTokens,
  quotaTone,
  remainingPercent,
} from '../src/client/format.ts'

const translate: TranslateNS<'codex.quota'> = (key, vars) => {
  let text: string = key in en ? en[key as CodexQuotaKey] : String(key)
  if (vars !== undefined) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

const SAMPLE_SNAPSHOT: CodexQuotaSnapshot = {
  fetchedAt: new Date('2026-12-27T15:00:00Z').getTime(),
  account: { type: 'chatgpt', email: 'super.loong@example.com', planType: 'pro' },
  ordinaryUsageAllowed: true,
  primaryBucket: {
    limitId: 'codex',
    planType: 'pro',
    primary: {
      usedPercent: 3,
      windowDurationMins: 10080,
      resetsAt: Math.floor(new Date('2027-01-03T08:00:00Z').getTime() / 1000),
    },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    spendControlReached: false,
  },
  buckets: [{
    limitId: 'codex',
    planType: 'pro',
    primary: {
      usedPercent: 3,
      windowDurationMins: 10080,
      resetsAt: Math.floor(new Date('2027-01-03T08:00:00Z').getTime() / 1000),
    },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    spendControlReached: false,
  }],
  resetCreditsAvailable: 0,
  usage: {
    lifetimeTokens: 3_040_136_899,
    currentStreakDays: 15,
    dailyBuckets: [
      { startDate: '2026-12-26', tokens: 392_128_297 },
      { startDate: '2026-12-27', tokens: 100_609 },
    ],
  },
}

afterEach(() => { cleanup() })

describe('Codex quota formatting helpers', () => {
  it('computes remaining percent, tone, monogram, tokens, and 7-day bars', () => {
    expect(remainingPercent(3)).toBe(97)
    expect(quotaTone(97)).toBe('normal')
    expect(quotaTone(25)).toBe('warning')
    expect(quotaTone(5)).toBe('danger')
    expect(accountDisplayLabel(SAMPLE_SNAPSHOT.account, 'Fallback')).toBe('super.loong')
    expect(accountMonogram('super.loong')).toBe('SL')
    expect(formatCompactTokens(100_609)).toBe('100.6K')
    const seven = buildSevenDayBars(SAMPLE_SNAPSHOT.usage!.dailyBuckets, SAMPLE_SNAPSHOT.fetchedAt)
    expect(seven.bars).toHaveLength(7)
    expect(seven.todayTokens).toBe(100_609)
  })
})

describe('CodexQuotaLauncher', () => {
  it('renders sidebar footer controls and opens the floating quota card on click', async () => {
    const loadSnapshot = vi.fn(async () => SAMPLE_SNAPSHOT)
    const openSettings = vi.fn()
    render(
      <CodexQuotaLauncher
        wide={true}
        settingsOpen={false}
        openSettings={openSettings}
        openOnboarding={() => {}}
        loadSnapshot={loadSnapshot}
        subscribe={() => () => {}}
        activeLocale={() => 'en'}
        t={translate}
      />,
    )

    await waitFor(() => { expect(loadSnapshot).toHaveBeenCalledTimes(1) })
    const buttons = screen.getAllByRole('button', { name: 'Codex usage · 97% left' })
    expect(buttons.length).toBeGreaterThanOrEqual(1)

    fireEvent.click(buttons[0]!)
    await waitFor(() => { expect(screen.getByRole('dialog', { name: 'Codex usage and limits' })).toBeTruthy() })
    expect(screen.getByText('Usage source: Your Pro plan')).toBeTruthy()
    expect(screen.getByText('Weekly limit')).toBeTruthy()
    expect(screen.getByText('97% left')).toBeTruthy()
    expect(screen.getByText('Credits')).toBeTruthy()
    expect(screen.getByText('0 credits')).toBeTruthy()
    expect(screen.getByText('100.6K tokens')).toBeTruthy()
    expect(screen.getByText('15d streak')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Manage usage' }).getAttribute('href'))
      .toBe('https://chatgpt.com/codex/settings/usage')

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  it('shows inline error with retry when snapshot loading fails', async () => {
    const loadSnapshot = vi.fn<() => Promise<CodexQuotaSnapshot>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(SAMPLE_SNAPSHOT)
    render(
      <CodexQuotaLauncher
        wide={false}
        settingsOpen={false}
        openSettings={() => {}}
        openOnboarding={() => {}}
        loadSnapshot={loadSnapshot}
        subscribe={() => () => {}}
        activeLocale={() => 'en'}
        t={translate}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Codex usage and limits' })
    fireEvent.click(trigger)
    await waitFor(() => { expect(screen.getByText('Could not load Codex usage.')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => { expect(screen.getByText('97% left')).toBeTruthy() })
  })
})
