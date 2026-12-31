/**
 * Sidebar footer Codex launcher: account chip, circular quota gauge ring,
 * settings gear button, and a portaled floating usage popover card matching
 * Codex's compact quota surface.
 *
 * @module @deepseek-ai/dsh-client-ui-codex-quota/client/CodexQuotaLauncher
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  CodexQuotaSnapshot,
  CodexRateLimitBucket,
  CodexRateLimitWindow,
} from '@deepseek-ai/dsh-agent-loop-codex/quota-types'
import {
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CodexQuotaKey } from './locales.ts'
import {
  accountDisplayLabel,
  accountMonogram,
  buildSevenDayBars,
  classifyWindowDuration,
  formatCompactTokens,
  formatPlanLabel,
  formatResetClock,
  quotaTone,
  remainingPercent,
  splitResetCountdown,
} from './format.ts'
import { QuotaGaugeIcon } from './QuotaGaugeIcon.tsx'
import css from './CodexQuotaLauncher.module.css'

const MANAGE_USAGE_URL = 'https://chatgpt.com/codex/settings/usage'
const POPOVER_WIDTH = 272
const VIEWPORT_MARGIN = 12
const POPOVER_GAP = 8

/** Host-backed quota operations injected by the client plugin entry. */
export interface CodexQuotaInjected {
  /** Read the latest Codex quota snapshot from `ctx.remote.codex.snapshot()`. */
  readonly loadSnapshot: () => Promise<CodexQuotaSnapshot>
  /** Subscribe to server-pushed snapshot updates (`ctx.remote.codex.watch()`). */
  readonly subscribe: (listener: (snapshot: CodexQuotaSnapshot) => void) => () => void
  /** Read active BCP 47 locale tag for clock formatting. */
  readonly activeLocale: () => string
}

/** Full props received by {@link CodexQuotaLauncher} from `settings.launcher`. */
export type CodexQuotaLauncherProps =
  Pick<
    PropsRuntime<'settings.launcher'>,
    'wide' | 'settingsOpen' | 'settingsShortcut' | 'openSettings' | 'openOnboarding'
  >
  & PropsLocale<'codex.quota'>
  & InjectFace<CodexQuotaInjected>

interface PopoverPosition {
  readonly left: number
  readonly bottom: number
}

function windowLabel(
  window: CodexRateLimitWindow,
  t: (key: CodexQuotaKey, vars?: Record<string, string | number>) => string,
): string {
  const classified = classifyWindowDuration(window)
  switch (classified.kind) {
    case 'weekly': return t('weeklyLimit')
    case 'five-hour': return t('fiveHourLimit')
    case 'daily': return t('dailyLimit')
    case 'days': return t('windowLimitDays', { days: classified.count })
    case 'hours': return t('windowLimitHours', { hours: classified.count })
  }
}

function resetSubtitle(
  resetsAt: number | undefined,
  locale: string,
  t: (key: CodexQuotaKey, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (resetsAt === undefined) return undefined
  const nowMs = Date.now()
  const time = formatResetClock(resetsAt, locale)
  const parts = splitResetCountdown(resetsAt, nowMs)
  if (parts === undefined) return t('resetsSoon')
  let duration: string
  if (parts.days > 0) {
    duration = t('durationDaysHours', { days: parts.days, hours: parts.hours })
  } else if (parts.hours > 0) {
    duration = t('durationHoursMinutes', { hours: parts.hours, minutes: parts.minutes })
  } else {
    duration = t('durationMinutes', { minutes: parts.minutes })
  }
  return t('resetsIn', { duration, time })
}

function bucketWindows(bucket: CodexRateLimitBucket): readonly CodexRateLimitWindow[] {
  const list: CodexRateLimitWindow[] = []
  if (bucket.primary !== undefined) list.push(bucket.primary)
  if (bucket.secondary !== undefined) list.push(bucket.secondary)
  return list
}

function computePosition(anchor: HTMLElement | null): PopoverPosition {
  if (anchor === null) return { left: VIEWPORT_MARGIN, bottom: 56 }
  const rect = anchor.getBoundingClientRect()
  const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN)
  const preferredLeft = rect.left - POPOVER_WIDTH / 2 + rect.width / 2
  const left = Math.max(VIEWPORT_MARGIN, Math.min(maxLeft, preferredLeft))
  const bottom = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + POPOVER_GAP)
  return { left, bottom }
}

/**
 * Sidebar footer Codex launcher and floating quota popover card.
 * @param props - sidebar layout state, settings action, quota RPCs, and locale seat.
 * @returns sidebar footer bar and optional portaled quota card.
 */
export function CodexQuotaLauncher({
  wide,
  settingsOpen,
  settingsShortcut,
  openSettings,
  loadSnapshot,
  subscribe,
  activeLocale,
  t,
}: CodexQuotaLauncherProps) {
  const [open, setOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<CodexQuotaSnapshot | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [position, setPosition] = useState<PopoverPosition>({ left: VIEWPORT_MARGIN, bottom: 56 })
  const gaugeRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(false)
    try {
      const next = await loadSnapshot()
      if (mountedRef.current) setSnapshot(next)
    } catch (_loadFailed: unknown) {
      // Failed refresh retains the last loaded snapshot while surfacing an inline retry notice.
      if (mountedRef.current) setError(true)
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [loadSnapshot])

  useEffect(() => {
    void refresh()
    return subscribe((next) => {
      if (mountedRef.current) {
        setSnapshot(next)
        setError(false)
      }
    })
  }, [refresh, subscribe])

  useLayoutEffect(() => {
    if (!open) return
    const update = (): void => { setPosition(computePosition(gaugeRef.current)) }
    update()
    window.addEventListener('resize', update)
    return () => { window.removeEventListener('resize', update) }
  }, [open, wide])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (popoverRef.current?.contains(target) === true) return
      if (gaugeRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpen(false)
      gaugeRef.current?.focus()
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const togglePopover = useCallback((): void => {
    setOpen((previous) => {
      const next = !previous
      if (next) void refresh()
      return next
    })
  }, [refresh])

  const primaryWindow = snapshot?.primaryBucket?.primary ?? snapshot?.buckets[0]?.primary
  const primaryLeft = primaryWindow === undefined ? undefined : remainingPercent(primaryWindow.usedPercent)
  const tone = primaryLeft === undefined ? 'normal' : quotaTone(primaryLeft)
  const label = accountDisplayLabel(snapshot?.account, t('accountFallback'))
  const monogram = accountMonogram(label)
  const planLabel = formatPlanLabel(snapshot?.account?.planType ?? snapshot?.primaryBucket?.planType)
  const sourceTitle = planLabel === undefined
    ? t('usageSourceDefault')
    : t('usageSourcePlan', { plan: planLabel })
  const gaugeTooltip = primaryLeft === undefined
    ? t('quotaTriggerLabel')
    : t('quotaTriggerWithPercent', { percent: primaryLeft })

  const locale = activeLocale()
  const buckets = snapshot?.buckets ?? []
  const credits = snapshot?.primaryBucket?.credits ?? buckets[0]?.credits
  let creditsValue: string | undefined
  if (credits !== undefined) {
    creditsValue = credits.unlimited
      ? t('creditsUnlimited')
      : t('creditsCount', { count: credits.balance ?? '0' })
  }

  const sevenDay = snapshot?.usage === undefined
    ? undefined
    : buildSevenDayBars(snapshot.usage.dailyBuckets, snapshot.fetchedAt)

  const popover = open ? createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('quotaTriggerLabel')}
      className={css.popover}
      style={{ left: `${String(position.left)}px`, bottom: `${String(position.bottom)}px` }}
    >
      <div className={css.headerSection}>
        <span className={css.sourceText} title={snapshot?.account?.email ?? sourceTitle}>
          {sourceTitle}
        </span>
        <Tooltip label={t('refreshLabel')}>
          <button
            type="button"
            className={css.refreshButton}
            aria-label={t('refreshLabel')}
            data-loading={loading}
            disabled={loading}
            onClick={() => { void refresh() }}
          >
            <IconRefreshOutlineRegular size={13} />
          </button>
        </Tooltip>
      </div>

      <hr className={css.divider} />

      <div className={css.section}>
        <div className={css.limitsList}>
          {error && (
            <div className={css.errorBox} role="alert">
              <span>{t('loadError')}</span>
              <button type="button" className={css.retryButton} onClick={() => { void refresh() }}>
                {t('retry')}
              </button>
            </div>
          )}

          {snapshot === undefined && !error && (
            <span className={css.loadingText}>{t('loading')}</span>
          )}

          {snapshot !== undefined && !snapshot.ordinaryUsageAllowed && (
            <div className={css.warningBanner}>{t('limitReachedWarning')}</div>
          )}

          {snapshot?.primaryBucket?.spendControlReached === true && (
            <div className={css.warningBanner}>{t('spendControlWarning')}</div>
          )}

          {buckets.map((bucket) => {
            const windows = bucketWindows(bucket)
            return windows.map((win, idx) => {
              const left = remainingPercent(win.usedPercent)
              const winTone = quotaTone(left)
              const baseLabel = windowLabel(win, t)
              const rowTitle = bucket.limitName !== undefined && bucket.limitId !== 'codex'
                ? `${bucket.limitName} · ${baseLabel}`
                : baseLabel
              const resetText = resetSubtitle(win.resetsAt, locale, t)
              return (
                <div key={`${bucket.limitId}-${String(idx)}`} className={css.limitBlock}>
                  <div className={css.row}>
                    <span className={css.rowLabel}>{rowTitle}</span>
                    <span className={css.rowValue} data-tone={winTone}>
                      {t('percentLeft', { percent: left })}
                    </span>
                  </div>
                  <div className={css.progressTrack} aria-hidden="true">
                    <div
                      className={css.progressFill}
                      data-tone={winTone}
                      style={{ width: `${String(left)}%` }}
                    />
                  </div>
                  {resetText !== undefined && (
                    <span className={css.subMeta}>{resetText}</span>
                  )}
                </div>
              )
            })
          })}

          {creditsValue !== undefined && (
            <div className={css.row}>
              <span className={css.rowLabel}>{t('credits')}</span>
              <span className={css.rowValue}>{creditsValue}</span>
            </div>
          )}

          {snapshot !== undefined && snapshot.resetCreditsAvailable > 0 && (
            <span className={css.subMeta}>
              {t('resetCreditsAvailable', { count: snapshot.resetCreditsAvailable })}
            </span>
          )}
        </div>
      </div>

      {sevenDay !== undefined && (
        <>
          <hr className={css.divider} />
          <div className={css.section}>
            <div className={css.usageHeader}>
              <span className={css.rowLabel}>{t('todayUsage')}</span>
              <span className={css.usageRight}>
                <span>{t('tokensShort', { value: formatCompactTokens(sevenDay.todayTokens) })}</span>
                {snapshot?.usage?.currentStreakDays !== undefined && snapshot.usage.currentStreakDays > 0 && (
                  <span className={css.streakBadge}>
                    {t('streakDays', { days: snapshot.usage.currentStreakDays })}
                  </span>
                )}
              </span>
            </div>
            <div className={css.bars} role="img" aria-label={t('lastSevenDaysLabel')}>
              {sevenDay.bars.map(bar => (
                <div
                  key={bar.date}
                  className={css.barColumn}
                  title={t('dayBarTooltip', { date: bar.date, value: formatCompactTokens(bar.tokens) })}
                >
                  <div
                    className={css.bar}
                    data-today={bar.isToday}
                    style={{ height: `${String(Math.max(12, Math.round(bar.ratio * 100)))}%` }}
                  />
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      <hr className={css.divider} />

      <a
        className={css.footerAction}
        href={MANAGE_USAGE_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => { setOpen(false) }}
      >
        {t('manageUsage')}
      </a>
    </div>,
    document.body,
  ) : null

  return (
    <div className={css.root} data-collapsed={!wide}>
      {wide && (
        <button
          type="button"
          className={css.accountButton}
          aria-label={gaugeTooltip}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={togglePopover}
        >
          <span className={css.avatar} aria-hidden="true">{monogram}</span>
          <span className={css.accountLabel}>{label}</span>
        </button>
      )}

      <Tooltip disabled={open} label={gaugeTooltip}>
        <button
          ref={gaugeRef}
          type="button"
          className={css.iconButton}
          aria-label={gaugeTooltip}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-open={open}
          data-tone={tone}
          onClick={togglePopover}
        >
          <QuotaGaugeIcon leftPercent={primaryLeft} tone={tone} size={20} />
        </button>
      </Tooltip>

      <Tooltip disabled={settingsOpen} label={t('settingsLabel')} shortcutKeys={settingsShortcut?.keys}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('settingsLabel')}
          aria-keyshortcuts={settingsShortcut?.aria}
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          onClick={() => {
            setOpen(false)
            openSettings()
          }}
        >
          <IconSettingsOutlineRegular size={16} />
        </button>
      </Tooltip>

      {popover}
    </div>
  )
}
