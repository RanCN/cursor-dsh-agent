/** Dedicated Network proxy settings section: active routing status, proxy form, and connection test. */

import { useCallback, useId, useRef, useState } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconGlobeOutlineMedium,
  IconLoadingOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  SettingsForm,
  SettingsValueField,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NetworkProxyMode } from '../types.ts'
import { formLabels, type NetworkProxyLocaleKey } from './locales.ts'
import {
  NETWORK_PROXY_MODES,
  type NetworkProxySectionFace,
  type ProxyUrlValidationError,
} from './network-proxy-controller.ts'
import styles from './NetworkProxySection.module.css'

/** Props assembled by the Settings renderer for the Network proxy section. */
export type NetworkProxySectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'settings.networkProxy'>
  & InjectFace<NetworkProxySectionFace>

const MODE_COPY: Record<NetworkProxyMode, { readonly nameKey: NetworkProxyLocaleKey; readonly hintKey: NetworkProxyLocaleKey }> = {
  env: { nameKey: 'modeEnv', hintKey: 'modeEnvHint' },
  custom: { nameKey: 'modeCustom', hintKey: 'modeCustomHint' },
  direct: { nameKey: 'modeDirect', hintKey: 'modeDirectHint' },
}

function urlErrorKey(error: ProxyUrlValidationError | undefined): NetworkProxyLocaleKey {
  if (error === 'empty') return 'proxyUrlEmpty'
  if (error === 'socks') return 'proxyUrlSocks'
  return 'proxyUrlInvalid'
}

function formatTestFailure(
  t: NetworkProxySectionProps['t'],
  result: { readonly errorCode?: string; readonly errorMessage?: string },
): string {
  if (result.errorCode === 'ECONNREFUSED') return t('testFailedRefused')
  const detail = result.errorMessage ?? result.errorCode
  if (detail === undefined) return t('testFailedUnknown')
  return t('testFailed', { message: detail })
}

/** Navigation rail icon for the Network proxy settings section. */
export function NetworkProxySectionIcon(props: PropsRuntime<'settings.section.icon'>) {
  return <IconGlobeOutlineMedium size={props.size} />
}

/**
 * Render the Network proxy settings page: active status card, editable proxy form,
 * and on-demand TLS/HTTP2 connectivity test.
 * @param props - locale reader, state snapshot hook, and form/test actions.
 * @returns the settings section view.
 */
export function NetworkProxySection(props: NetworkProxySectionProps) {
  const { t, edit, resetField, selectMode, refreshStatus, runTest } = props
  const state = props.useNetworkProxy(snapshot => snapshot)
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const baseId = useId()

  const disabled = !state.writable || state.saving
  const shown = menuOpen && !disabled

  const closeMenu = useCallback(() => { setMenuOpen(false) }, [])
  const onSelectMode = useCallback((id: string) => {
    triggerRef.current?.focus({ preventScroll: true })
    setMenuOpen(false)
    if (id === 'env' || id === 'custom' || id === 'direct') {
      selectMode(id)
    }
  }, [selectMode])

  const editProxyUrl = useCallback((text: string) => { edit('proxyUrl', text) }, [edit])
  const resetProxyUrl = useCallback(() => { resetField('proxyUrl') }, [resetField])
  const editNoProxy = useCallback((text: string) => { edit('noProxy', text) }, [edit])
  const resetNoProxy = useCallback(() => { resetField('noProxy') }, [resetField])

  const modeItems = NETWORK_PROXY_MODES.map(mode => ({ id: mode, label: t(MODE_COPY[mode].nameKey) }))
  const modeLabelId = `${baseId}-mode-label`
  const modeValueId = `${baseId}-mode-value`
  const statusHeadingId = `${baseId}-status-heading`
  const configHeadingId = `${baseId}-config-heading`
  const testHeadingId = `${baseId}-test-heading`

  const proxyUrlInvalidLabel = t(urlErrorKey(state.proxyUrlError))

  const statusData = state.status.phase === 'ready' ? state.status.value : undefined
  const activeProxyText = statusData?.effectiveHttpsProxy ?? statusData?.effectiveHttpProxy
  const probeDisplayHost = (() => {
    if (statusData === undefined) return 'https'
    const parsed = URL.parse(statusData.probeUrl)
    return parsed === null ? statusData.probeUrl : parsed.host
  })()

  const testBlocked = state.test.phase === 'testing' || (state.mode === 'custom' && state.proxyUrlError !== undefined)

  const anchor = (
    <button
      ref={triggerRef}
      id={`${baseId}-mode`}
      type="button"
      className={styles.selector}
      aria-haspopup="menu"
      aria-expanded={shown}
      aria-labelledby={`${modeLabelId} ${modeValueId}`}
      disabled={disabled}
      onClick={() => { setMenuOpen(open => !open) }}
    >
      <span id={modeValueId} className={styles.selectorLabel}>{t(MODE_COPY[state.mode].nameKey)}</span>
      <IconChevronDownOutlineRegular className={styles.chevron} size={14} />
    </button>
  )

  return (
    <div className={styles.section}>
      <div className={styles.header}>
        <h2 className={styles.title}>{t('title')}</h2>
        <p className={styles.subtitle}>{t('subtitle')}</p>
      </div>

      <section className={styles.group} aria-labelledby={statusHeadingId}>
        <h3 id={statusHeadingId} className={styles.groupTitle}>{t('statusCardTitle')}</h3>
        <div className={styles.card}>
          {state.status.phase === 'loading' && (
            <p className={styles.statusMeta} role="status">{t('statusLoading')}</p>
          )}
          {state.status.phase === 'error' && (
            <div className={styles.statusRow} role="status">
              <span className={styles.resultError}>
                <IconWarningOutlineRegular size={14} />
                <span>{t('statusUnavailable')}</span>
              </span>
              <Button variant="outline" size="sm" onClick={refreshStatus}>{t('retry')}</Button>
            </div>
          )}
          {statusData !== undefined && (
            <>
              <div className={styles.statusRow}>
                <div className={styles.statusPrimary}>
                  <span className={styles.statusValue}>
                    {activeProxyText ?? t('statusDirect')}
                  </span>
                  {statusData.activeSource === 'config' && <Tag tone="info">{t('statusViaConfig')}</Tag>}
                  {statusData.activeSource === 'env' && <Tag tone="neutral">{t('statusViaEnv')}</Tag>}
                </div>
              </div>
              <p className={styles.statusMeta}>
                {statusData.launchEnvProxy === undefined
                  ? t('statusLaunchEnvNone')
                  : t('statusLaunchEnv', { url: statusData.launchEnvProxy })}
              </p>
              {statusData.diagnostics.length > 0 && (
                <ul className={styles.diagnostics}>
                  {statusData.diagnostics.map((message, index) => (
                    <li key={`${String(index)}-${message}`}>{message}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>

      <section className={styles.group} aria-labelledby={configHeadingId}>
        <h3 id={configHeadingId} className={styles.groupTitle}>{t('configCardTitle')}</h3>
        <div className={styles.card}>
          <SettingsForm labels={formLabels(t)} state={state} onSave={props.save} onDiscard={props.discard}>
            <div className={styles.field}>
              <span id={modeLabelId} className={styles.fieldLabel}>{t('modeLabel')}</span>
              <Menu
                open={shown}
                onClose={closeMenu}
                items={modeItems}
                selectedId={state.mode}
                onSelect={onSelectMode}
                portal
                autoFocus
                minWidthFromAnchor
                anchor={anchor}
              />
              <p className={styles.hint}>{t(MODE_COPY[state.mode].hintKey)}</p>
            </div>

            {state.mode === 'custom' && (
              <>
                <SettingsValueField
                  id={`${baseId}-proxy-url`}
                  label={t('proxyUrlLabel')}
                  placeholder={t('proxyUrlPlaceholder')}
                  hint={t('proxyUrlHint')}
                  overriddenLabel={t('overridden')}
                  resetLabel={t('reset')}
                  invalidLabel={proxyUrlInvalidLabel}
                  disabled={disabled}
                  {...state.proxyUrl}
                  onEdit={editProxyUrl}
                  onReset={resetProxyUrl}
                />
                <SettingsValueField
                  id={`${baseId}-no-proxy`}
                  label={t('noProxyLabel')}
                  placeholder={t('noProxyPlaceholder')}
                  hint={t('noProxyHint')}
                  overriddenLabel={t('overridden')}
                  resetLabel={t('reset')}
                  invalidLabel={t('proxyUrlInvalid')}
                  disabled={disabled}
                  {...state.noProxy}
                  onEdit={editNoProxy}
                  onReset={resetNoProxy}
                />
              </>
            )}
          </SettingsForm>
        </div>
      </section>

      <section className={styles.group} aria-labelledby={testHeadingId}>
        <h3 id={testHeadingId} className={styles.groupTitle}>{t('testCardTitle')}</h3>
        <div className={styles.card}>
          <p className={styles.hint}>{t('testDescription', { target: probeDisplayHost })}</p>
          <div className={styles.testRow}>
            <Button variant="outline" size="sm" disabled={testBlocked} onClick={runTest}>
              {state.test.phase === 'testing' && <IconLoadingOutlineRegular className={styles.spinner} size={14} />}
              <span>{state.test.phase === 'testing' ? t('testing') : t('testButton')}</span>
            </Button>

            {state.test.phase === 'done' && state.test.result.ok && (
              <p className={styles.resultSuccess} role="status">
                <IconCheckOutlineRegular size={14} />
                <span>
                  {state.test.result.alpnProtocol === undefined
                    ? t('testSuccess', {
                      target: state.test.result.targetHost,
                      latencyMs: String(state.test.result.latencyMs),
                    })
                    : t('testSuccessProtocol', {
                      target: state.test.result.targetHost,
                      protocol: state.test.result.alpnProtocol.toUpperCase(),
                      latencyMs: String(state.test.result.latencyMs),
                    })}
                  {' · '}
                  {state.test.result.viaProxy === undefined
                    ? t('testSuccessDirect')
                    : t('testSuccessProxy', { proxy: state.test.result.viaProxy })}
                </span>
              </p>
            )}

            {state.test.phase === 'done' && !state.test.result.ok && (
              <p className={styles.resultError} role="status">
                <IconWarningOutlineRegular size={14} />
                <span>{formatTestFailure(t, state.test.result)}</span>
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
