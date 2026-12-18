/**
 * Client-safe Cursor login Remote payloads. The minted API key never appears here.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/auth-types
 */

/** Client-safe login status. The minted API key is never included. */
export interface CursorAuthStatus {
  /** Whether an unexpired login grant is stored. */
  loggedIn: boolean
  /** Account email when the grant recorded one. */
  email?: string
  /** Epoch milliseconds at which the minted key expires. */
  expiresAt?: number
  /** Whether a login attempt is running. */
  inFlight: boolean
}

/** One event on the Cursor login stream. */
export type CursorLoginEvent =
  | {
    /** Discriminant. */
    readonly type: 'notice'
    /** What the human must do next. */
    readonly message: string
    /** Page the human must open. */
    readonly url?: string
    /** Short code the human must enter, when the SDK supplies one. */
    readonly code?: string
  }
  | {
    /** Discriminant. */
    readonly type: 'settled'
    /** How the attempt ended. */
    readonly status: 'authorized' | 'cancelled'
  }
