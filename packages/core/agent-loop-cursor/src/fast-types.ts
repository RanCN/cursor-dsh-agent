/**
 * Client-safe types for the Cursor Fast Mode session projection.
 * Free of Node and host Cordis imports so browser UI plugins can import this
 * subpath directly.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/fast-types
 */

import type {} from '@deepseek-ai/dsh-session-projection/types'

/** Wire payload of the `cursorFast` session projection. */
export interface CursorFastProjection {
  /** Whether Fast mode is currently enabled for this Session (defaults to `false`). */
  readonly enabled: boolean
  /** Whether a `/fast` toggle command is in flight and targets a different state. */
  readonly pending: boolean
  /** Whether the Session's currently selected model supports Cursor's `fast` parameter. */
  readonly supported: boolean
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Per-session Cursor Fast mode state and current-model support flag. */
    cursorFast: CursorFastProjection
  }
}
