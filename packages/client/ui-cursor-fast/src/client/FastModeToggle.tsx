/** Session-owned Cursor Fast mode switch inside the composer model menu and trigger badge. */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-agent-loop-cursor/fast-types'
import type { NS } from './locales.ts'
import css from './FastModeToggle.module.css'

/** Host command callback supplied to the Fast mode switch. */
export interface FastModeToggleInjected {
  /** Toggle Fast mode via `/fast on` or `/fast off`; null means success, otherwise an error message. */
  setFastMode: (enabled: boolean) => Promise<string | null>
}

/** Full props of the model-menu Fast mode switch row. */
export type FastModeToggleProps =
  PropsRuntime<'conversation.input.model.options'> & InjectFace<FastModeToggleInjected> & PropsLocale<typeof NS>

/** Full props of the inline model label badge. */
export type FastModeLabelProps =
  PropsRuntime<'conversation.input.model.label'> & PropsLocale<typeof NS>

/**
 * Render an accessible `role="switch"` row inside `conversation.input.model.options`
 * whenever the current Cursor model supports `fast`.
 */
export function FastModeToggle(props: FastModeToggleProps) {
  const addressedChild = props.useSession(snapshot => snapshot.subagent !== null)
  const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
  if (addressedChild || listedChild) return null
  return <RootFastModeToggle {...props} />
}

function RootFastModeToggle({
  useProjection,
  locked,
  reportFailure,
  setFastMode,
  t,
}: FastModeToggleProps) {
  const fast = useProjection('cursorFast')
  const [saving, setSaving] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const effectiveEnabled = fast === undefined ? false : (fast.pending ? !fast.enabled : fast.enabled)

  const toggle = useCallback((): void => {
    const next = !effectiveEnabled
    setSaving(true)
    void setFastMode(next).then((failure) => {
      if (!aliveRef.current) return
      if (failure !== null) reportFailure(t('toggle.failed', { message: failure }))
    }, (error: unknown) => {
      if (!aliveRef.current) return
      reportFailure(t('toggle.failed', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => {
      if (aliveRef.current) setSaving(false)
    })
  }, [effectiveEnabled, reportFailure, setFastMode, t])

  if (fast === undefined || !fast.supported) return null

  return (
    <button
      type="button"
      role="switch"
      aria-checked={effectiveEnabled}
      className={css.row}
      title={t('toggle.title')}
      disabled={locked || saving || fast.pending}
      onClick={toggle}
    >
      <span className={css.label}>{t('toggle.label')}</span>
      <span
        className={effectiveEnabled ? `${css.track} ${css.trackChecked}` : css.track}
        aria-hidden="true"
      >
        <span className={effectiveEnabled ? `${css.thumb} ${css.thumbChecked}` : css.thumb} />
      </span>
    </button>
  )
}

/**
 * Render the model name inside `conversation.input.model.label`, appending a
 * compact `Fast` badge on the composer trigger when Fast mode is active.
 */
export function FastModeModelLabel({ model, placement, useProjection, t }: FastModeLabelProps) {
  const fast = useProjection('cursorFast')
  const effectiveEnabled = fast !== undefined && fast.supported && (fast.pending ? !fast.enabled : fast.enabled)
  if (placement !== 'trigger' || !effectiveEnabled) {
    return <>{model.name}</>
  }
  return (
    <span className={css.triggerWrap}>
      <span className={css.triggerName}>{model.name}</span>
      <span className={css.badge}>{t('badge.label')}</span>
    </span>
  )
}
