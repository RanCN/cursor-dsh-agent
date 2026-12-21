import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopSessionNotifications, parseSessionNotificationRequest } from '../src/session-notifications.ts'

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const notices: Notice[] = []
  class Notice extends EventEmitter {
    static isSupported = vi.fn(() => true)
    show = vi.fn()
    close = vi.fn()
    constructor(readonly options: unknown) { super(); notices.push(this) }
  }
  return { notices, Notice, dock: { bounce: vi.fn(() => 17), cancelBounce: vi.fn() } }
})
vi.mock('electron', () => ({ Notification: native.Notice, app: { dock: native.dock } }))

let reminders: DesktopSessionNotifications | undefined
afterEach(() => {
  reminders?.clear()
  native.notices.length = 0
  vi.clearAllMocks()
  native.Notice.isSupported.mockReturnValue(true)
})

function setup(platform: string) {
  const window = Object.assign(new EventEmitter(), {
    focused: false,
    isFocused() { return this.focused },
    isDestroyed: () => false,
    isMinimized: () => false,
    flashFrame: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
  })
  const opened: string[] = []
  reminders = new DesktopSessionNotifications(() => window, (id) => { opened.push(id) }, platform)
  return { window, opened }
}

it('rejects an incomplete renderer payload', () => {
  expect(() => parseSessionNotificationRequest({ sessionId: 'a', title: 'A' })).toThrow(/body/)
})

it.each(['win32', 'darwin'])('replaces the Session reminder and opens that Session on click: %s', (platform) => {
  const f = setup(platform)
  reminders!.show({ sessionId: 'session-1', title: 'Plan work', body: 'Task finished' })
  reminders!.show({ sessionId: 'session-1', title: 'Plan work', body: 'Task failed' })
  expect(native.notices).toHaveLength(2)
  expect(native.notices[0]!.close).toHaveBeenCalledOnce()
  expect(native.notices[1]!.options).toEqual({ title: 'Plan work', body: 'Task failed', silent: true })
  if (platform === 'win32') expect(f.window.flashFrame).toHaveBeenCalledWith(true)
  else expect(native.dock.bounce).toHaveBeenCalledWith('informational')
  native.notices[1]!.emit('click')
  expect(f.opened).toEqual(['session-1'])
  expect(f.window.show).toHaveBeenCalledOnce()
  expect(f.window.focus).toHaveBeenCalledOnce()
})

it('does not notify a focused window', () => {
  const f = setup('darwin')
  f.window.focused = true
  reminders!.show({ sessionId: 'session-1', title: 'Plan work', body: 'Task finished' })
  expect(native.notices).toHaveLength(0)
})
