/** Execute visibility for the latest unapproved plan. */

import { describe, expect, it } from 'vitest'
import { canExecutePlan, planModeTarget } from '../src/client/execute.ts'

describe('plan execute eligibility', () => {
  it('hides Execute when plan mode is absent or inactive', () => {
    expect(planModeTarget(undefined)).toBe(false)
    expect(canExecutePlan(undefined, 'call:1')).toBe(false)
    expect(canExecutePlan({ active: false, pending: false, latestCallId: 'call:1' }, 'call:1')).toBe(false)
  })

  it('shows Execute for a pending entry, the latest call, or a temporary review', () => {
    expect(planModeTarget({ active: false, pending: true, latestCallId: 'call:1' })).toBe(true)
    expect(canExecutePlan({ active: true, pending: false, latestCallId: 'call:1' }, 'call:1')).toBe(true)
    expect(canExecutePlan({ active: true, pending: false, latestCallId: 'call:1' }, 'call:0')).toBe(false)
    expect(canExecutePlan({ active: true, pending: false, latestCallId: 'call:1' }, undefined, true)).toBe(true)
  })
})
