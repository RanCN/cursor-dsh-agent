/**
 * Circular quota gauge ring icon echoing Codex's sidebar footer indicator.
 * Renders a track ring, a remaining-quota arc, and a centered diamond glyph.
 *
 * @module @deepseek-ai/dsh-client-ui-codex-quota/client/QuotaGaugeIcon
 */

import type { QuotaTone } from './format.ts'

/** Props for {@link QuotaGaugeIcon}. */
export interface QuotaGaugeIconProps {
  /** Remaining quota percentage (`0..100`), or undefined while loading. */
  readonly leftPercent: number | undefined
  /** Severity tone controlling arc ink color. */
  readonly tone: QuotaTone
  /** Outer SVG pixel size (default `20`). */
  readonly size?: number
}

const RADIUS = 7.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * Circular progress ring indicator with centered diamond mark.
 * @param props - remaining percentage, severity tone, and pixel size.
 * @returns inline SVG element.
 */
export function QuotaGaugeIcon({ leftPercent, tone, size = 20 }: QuotaGaugeIconProps) {
  const ratio = leftPercent === undefined ? 0.75 : Math.max(0, Math.min(100, leftPercent)) / 100
  const dashOffset = CIRCUMFERENCE * (1 - ratio)
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      data-quota-tone={tone}
    >
      <circle
        cx="10"
        cy="10"
        r={RADIUS}
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.6"
      />
      <circle
        cx="10"
        cy="10"
        r={RADIUS}
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray={CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 10 10)"
      />
      <rect
        x="8.2"
        y="8.2"
        width="3.6"
        height="3.6"
        rx="0.6"
        transform="rotate(45 10 10)"
        fill="currentColor"
        fillOpacity="0.58"
      />
    </svg>
  )
}
