/** Detect new Session completion and attention transitions that should notify. */
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Why a Session should raise a background notification. */
export type SessionNoticeKind = 'completed' | 'failed' | 'plan-review' | 'question' | 'approval'

/** One notification the delivery layer should show. */
export interface SessionNotice {
  readonly sessionId: SessionId
  readonly kind: SessionNoticeKind
}

interface ObservedStatus {
  readonly running: boolean | undefined
  readonly pendingKey: string | undefined
}

/**
 * Compare successive status-table snapshots and emit notices for new background transitions.
 * The first snapshot only primes the observer so a reload does not replay history.
 */
export class SessionNotificationController {
  private primed = false
  private readonly previous = new Map<SessionId, ObservedStatus>()

  /**
   * Collect notices for status transitions that should notify.
   * @param snapshot - current Session status table.
   * @param viewing - Session retained by the visible, focused main view, if any.
   * @param enabled - whether the user preference currently allows notifications.
   * @returns notices for this snapshot; empty while disabled or before the baseline.
   */
  observe(
    snapshot: SessionStatusSnapshot,
    viewing: SessionId | undefined,
    enabled: boolean,
  ): readonly SessionNotice[] {
    const notices: SessionNotice[] = []
    const seen = new Set<SessionId>()
    for (const [sessionId, status] of snapshot) {
      seen.add(sessionId)
      const pendingKey = status.pendingInteraction?.key
      const previous = this.previous.get(sessionId)
      this.previous.set(sessionId, { running: status.running, pendingKey })
      if (!this.primed || !enabled || sessionId === viewing) continue
      if (previous?.running === true && status.running === false) {
        notices.push({ sessionId, kind: status.completionFailed ? 'failed' : 'completed' })
        continue
      }
      if (pendingKey !== undefined && pendingKey !== previous?.pendingKey) {
        notices.push({ sessionId, kind: pendingKind(status.pendingInteraction) })
      }
    }
    for (const sessionId of this.previous.keys()) {
      if (!seen.has(sessionId)) this.previous.delete(sessionId)
    }
    this.primed = true
    return notices
  }
}

function pendingKind(pending: SessionPendingInteraction | undefined): SessionNoticeKind {
  if (pending?.kind === 'plan-review') return 'plan-review'
  if (pending?.kind === 'approval') return 'approval'
  // SessionPendingInteraction.kind is merge-extensible; unknown kinds use the question copy.
  return 'question'
}
