import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { SessionNotificationController } from '../src/client/controller.ts'

const sid = (value: string): SessionId => value as SessionId

function status(over: Partial<SessionStatus> = {}): SessionStatus {
  return {
    running: false,
    pendingInteraction: undefined,
    completionUnread: false,
    completionFailed: false,
    ...over,
  }
}

function table(entries: Record<string, SessionStatus>): SessionStatusSnapshot {
  return new Map(Object.entries(entries).map(([id, value]) => [sid(id), value]))
}

describe('SessionNotificationController', () => {
  it('does not notify from the first snapshot', () => {
    const controller = new SessionNotificationController()
    expect(controller.observe(table({ a: status({ running: true }) }), undefined, true)).toEqual([])
  })

  it('notifies when a background Session stops running', () => {
    const controller = new SessionNotificationController()
    controller.observe(table({ a: status({ running: true }) }), undefined, true)
    expect(controller.observe(table({ a: status({ running: false }) }), undefined, true)).toEqual([
      { sessionId: sid('a'), kind: 'completed' },
    ])
  })

  it('uses the failed kind when the completed turn failed', () => {
    const controller = new SessionNotificationController()
    controller.observe(table({ a: status({ running: true }) }), undefined, true)
    expect(controller.observe(table({
      a: status({ running: false, completionFailed: true, completionUnread: true }),
    }), undefined, true)).toEqual([
      { sessionId: sid('a'), kind: 'failed' },
    ])
  })

  it('does not notify the Session the focused main view is showing', () => {
    const controller = new SessionNotificationController()
    controller.observe(table({ a: status({ running: true }) }), sid('a'), true)
    expect(controller.observe(table({ a: status({ running: false }) }), sid('a'), true)).toEqual([])
  })

  it('does not notify while the preference is off, and does not replay after it turns on', () => {
    const controller = new SessionNotificationController()
    controller.observe(table({ a: status({ running: true }) }), undefined, false)
    expect(controller.observe(table({ a: status({ running: false }) }), undefined, false)).toEqual([])
    expect(controller.observe(table({ a: status({ running: false }) }), undefined, true)).toEqual([])
  })

  it('notifies when a background Session starts waiting for the user', () => {
    const controller = new SessionNotificationController()
    const pending = { key: 'plan:1', kind: 'plan-review', sessionId: sid('a') } as SessionPendingInteraction
    controller.observe(table({ a: status({ running: true }) }), undefined, true)
    expect(controller.observe(table({
      a: status({ running: true, pendingInteraction: pending }),
    }), undefined, true)).toEqual([
      { sessionId: sid('a'), kind: 'plan-review' },
    ])
  })

  it('still notifies a background Session while another Session is in the focused main view', () => {
    const controller = new SessionNotificationController()
    controller.observe(table({
      a: status({ running: true }),
      b: status({ running: true }),
    }), sid('b'), true)
    expect(controller.observe(table({
      a: status({ running: false }),
      b: status({ running: true }),
    }), sid('b'), true)).toEqual([
      { sessionId: sid('a'), kind: 'completed' },
    ])
  })

  it('maps question and approval pending kinds', () => {
    const controller = new SessionNotificationController()
    const question = { key: 'q:1', kind: 'question', sessionId: sid('a') } as SessionPendingInteraction
    const approval = { key: 'ap:1', kind: 'approval', sessionId: sid('a') } as SessionPendingInteraction
    controller.observe(table({ a: status({ running: true }) }), undefined, true)
    expect(controller.observe(table({
      a: status({ running: true, pendingInteraction: question }),
    }), undefined, true)).toEqual([
      { sessionId: sid('a'), kind: 'question' },
    ])
    expect(controller.observe(table({
      a: status({ running: true, pendingInteraction: approval }),
    }), undefined, true)).toEqual([
      { sessionId: sid('a'), kind: 'approval' },
    ])
  })
})
