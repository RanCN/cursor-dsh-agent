/** Read-only Markdown viewer for logged plans and temporary review documents. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { FileTypeIcon, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-plan-mode/client'
import type {} from './plan-resource.ts'
import { parsePlanAddress } from './plan.ts'
import { isReviewPreviewAddress } from './review-preview.ts'
import { planFailureLine } from './failure-line.ts'
import { canExecutePlan } from './execute.ts'
import type { PlanApproveInjected } from './PlanCard.tsx'
import css from './PlanPreview.module.css'

type PlanPreviewProps = PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<PlanApproveInjected> & PropsLocale<'plan'>

/**
 * Render the submitted plan with its complete Markdown.
 * @param props - Framework-bound tab identity, resource, approval action, and copy.
 * @returns the plan document or a localized loading/failure state.
 */
export function PlanPreview({ useTabInfo, useResource, useProjection, approvePlan, t }: PlanPreviewProps) {
  const tab = useTabInfo()
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const temporary = isReviewPreviewAddress(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = temporary ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  const projection = useProjection('plan')
  const address = parsePlanAddress(tab.tab.navigation.address)
  const executable = canExecutePlan(projection, address?.callId, temporary)
  const labels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied'), toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') } },
    footnotes: t('markdown.footnotes'),
  }), [t])
  if (plan === undefined) return (
    <div className={css.message} role="status">
      {temporary ? t('preview.expired') : resource.status === 'none' ? t('preview.unavailable')
        : resource.status === 'failed' ? t('preview.failed') : t('preview.loading')}
      {!temporary && resource.failure !== undefined && <p>{planFailureLine(t, resource.failure)}</p>}
    </div>
  )
  return (
    <section className={css.preview} data-plan-preview={'callId' in plan ? plan.callId : tab.tab.navigation.address} aria-label={plan.title}>
      {executable && <PlanPreviewExecute title={plan.title} approvePlan={approvePlan} t={t} />}
      <div className={css.document}><MarkdownText text={plan.markdown} labels={labels} /></div>
    </section>
  )
}

function PlanPreviewExecute({
  title, approvePlan, t,
}: {
  title: string
  approvePlan: () => Promise<string | null>
  t: PlanPreviewProps['t']
}) {
  const [executing, setExecuting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  return (
    <div className={css.previewActions}>
      <button type="button" className={css.cardExecute} disabled={executing}
        aria-label={t('preview.executeNamed', { title })}
        onClick={() => {
          setExecuting(true)
          setError(null)
          void approvePlan().then((failure) => {
            if (!aliveRef.current) return
            setExecuting(false)
            setError(failure)
          }, (reason: unknown) => {
            if (!aliveRef.current) return
            setExecuting(false)
            setError(reason instanceof Error ? reason.message : String(reason))
          })
        }}>{t('preview.execute')}</button>
      {error !== null && <span className={css.cardError} role="status" title={error}>{t('preview.executeFailed')}</span>}
    </div>
  )
}

/**
 * Display a plain file icon and the heading in its tab after resource recovery.
 * @param props - Framework-bound tab identity and resource reader.
 * @returns a decorative file icon followed by the recovered title or initial localized label.
 */
export function PlanTitle({ useTabInfo, useResource }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  const tab = useTabInfo()
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = isReviewPreviewAddress(tab.tab.navigation.address)
    ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  return <><FileTypeIcon kind="other" size={16} className={css.titleIcon} />{plan?.title ?? tab.tab.title}</>
}
