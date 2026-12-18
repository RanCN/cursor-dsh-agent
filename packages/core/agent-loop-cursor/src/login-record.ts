/**
 * Cursor login grant stored as a credential record. The minted API key stays
 * on the Host; configuration surfaces read only email and expiry.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/login-record
 */

import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import { z } from 'zod'

/** Record address of the Cursor SDK login grant. */
export const CURSOR_LOGIN_KEY: CredentialKey = credentialKey('agent-loop-cursor', 'login')

/** Grant payload written by the Cursor login flow. */
export interface CursorLoginGrant {
  /** Minted Cursor user API key. */
  readonly apiKey: string
  /** Account email when the SDK identity lookup succeeded. */
  readonly email?: string
  /** Epoch milliseconds at which the minted key expires. */
  readonly expiresAt: number
}

const grantSchema = z.object({
  apiKey: z.string().min(1),
  email: z.string().min(1).optional(),
  expiresAt: z.number().finite(),
})

/**
 * Parse a stored login record into its grant payload.
 * @param record - credential record read from the store.
 * @returns the grant, or `undefined` when the record is absent or not a Cursor login grant.
 */
export function parseCursorLoginGrant(record: CredentialRecord | undefined): CursorLoginGrant | undefined {
  if (record === undefined || record.kind !== 'grant') return undefined
  const parsed = grantSchema.safeParse(record.payload)
  if (!parsed.success) return undefined
  const checked = normalizeApiKey(parsed.data.apiKey)
  if (!checked.ok) return undefined
  return {
    apiKey: checked.value,
    ...parsed.data.email === undefined ? {} : { email: parsed.data.email },
    expiresAt: parsed.data.expiresAt,
  }
}

/**
 * Read the unexpired Cursor login grant from the credential store.
 * @param credentials - mounted credential provider.
 * @param now - current epoch milliseconds.
 * @returns the grant when a stored, unexpired login exists.
 */
export async function readUnexpiredCursorLogin(
  credentials: CredentialProvider,
  now: number = Date.now(),
): Promise<CursorLoginGrant | undefined> {
  const grant = parseCursorLoginGrant(await credentials.readRecord(CURSOR_LOGIN_KEY))
  if (grant === undefined || grant.expiresAt <= now) return undefined
  return grant
}

/**
 * Project the login grant for configuration surfaces. The API key never leaves the Host.
 * @param grant - stored grant, or `undefined` when none is usable.
 * @returns whether a login is currently usable, plus email and expiry when present.
 */
export function cursorLoginStatusOf(grant: CursorLoginGrant | undefined): {
  loggedIn: boolean
  email?: string
  expiresAt?: number
} {
  if (grant === undefined) return { loggedIn: false }
  return {
    loggedIn: true,
    ...grant.email === undefined ? {} : { email: grant.email },
    expiresAt: grant.expiresAt,
  }
}
