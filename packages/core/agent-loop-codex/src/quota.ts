/**
 * Codex quota Host plugin: registers the `ctx.remote.codex` Typert Remote so
 * browser surfaces can read account plan, rate-limit windows, credits, and
 * recent daily usage from the shared long-lived `codex app-server` process.
 *
 * @module @deepseek-ai/dsh-agent-loop-codex/quota
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import {
  CODEX_APP_SERVER_BACKEND_KEY,
  type CodexAppServerBackend,
} from './codex-client.ts'
import type { CodexQuotaSnapshot } from './quota-types.ts'
import type {} from './index.ts'

/** Configuration governing quota snapshot coalescing and rate-limit watch debouncing. */
export interface CodexQuotaConfig {
  /** Debounce window in milliseconds for server-pushed `account/rateLimits/updated` bursts. */
  watchDebounceMs: number
  /** Short TTL in milliseconds for coalescing back-to-back `snapshot()` RPC calls. */
  snapshotCoalesceMs: number
}

/** Schemastery schema for {@link CodexQuotaConfig}. */
export const codexQuotaConfigSchema: z<CodexQuotaConfig> = z.object({
  watchDebounceMs: z.number().min(0).default(2_500)
    .description('Debounce window in milliseconds before refreshing quota after rate-limit update bursts.'),
  snapshotCoalesceMs: z.number().min(0).default(1_000)
    .description('Short cache window in milliseconds for coalescing concurrent or rapid quota snapshot calls.'),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Codex account and rate-limit quota Host Remote. */
    codexQuota: CodexQuota
  }
}

/** Sleep for `delayMs` unless `signal` aborts first. */
function waitDebounce(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Host service backing `ctx.remote.codex`. Reads rate limits and usage from
 * the active `CodexAppServerBackend`, coalescing rapid calls and debouncing
 * server-pushed refreshes.
 */
export class CodexQuota extends TypertRemoteService {
  static inject = ['codexAgentLoop']

  /** Runtime configuration schema for the Codex quota service. */
  static Config: typeof codexQuotaConfigSchema = codexQuotaConfigSchema

  private readonly quotaConfig: CodexQuotaConfig
  private lastSnapshot: CodexQuotaSnapshot | undefined
  private inFlightSnapshot: Promise<CodexQuotaSnapshot> | undefined

  /**
   * @param ctx - Host context providing `codexAgentLoop`.
   * @param config - validated quota refresh settings.
   */
  constructor(ctx: Context, config?: Partial<CodexQuotaConfig>) {
    super(ctx, 'codexQuota', { namespace: 'codex' })
    this.quotaConfig = {
      watchDebounceMs: config?.watchDebounceMs ?? 2_500,
      snapshotCoalesceMs: config?.snapshotCoalesceMs ?? 1_000,
    }
  }

  private resolveBackend(): CodexAppServerBackend {
    return this.ctx.get(CODEX_APP_SERVER_BACKEND_KEY) ?? this.ctx.codexAgentLoop.backend
  }

  private async fetchSnapshot(forceRefresh: boolean, signal?: AbortSignal): Promise<CodexQuotaSnapshot> {
    const backend = this.resolveBackend()
    if (backend.readQuotaSnapshot === undefined) {
      throw new HarnessError('Codex backend does not support quota inspection.', 'UNSUPPORTED_OPTION')
    }
    const coalesceMs = this.quotaConfig.snapshotCoalesceMs
    if (
      !forceRefresh
      && coalesceMs > 0
      && this.lastSnapshot !== undefined
      && Date.now() - this.lastSnapshot.fetchedAt < coalesceMs
    ) {
      return this.lastSnapshot
    }
    if (this.inFlightSnapshot !== undefined) {
      return await this.inFlightSnapshot
    }
    const pending = backend.readQuotaSnapshot(signal).then((snapshot) => {
      this.lastSnapshot = snapshot
      return snapshot
    }).finally(() => {
      if (this.inFlightSnapshot === pending) this.inFlightSnapshot = undefined
    })
    this.inFlightSnapshot = pending
    return await pending
  }

  /**
   * Read the current Codex account, rate-limit windows, credits, and daily usage.
   * @returns normalized quota snapshot.
   */
  @Remote
  async snapshot(): Promise<CodexQuotaSnapshot> {
    return await this.fetchSnapshot(false)
  }

  /**
   * Stream debounced quota snapshots whenever Codex pushes `account/rateLimits/updated`.
   * @param signal - stream lifetime; aborting it detaches the subscription.
   * @returns async sequence of refreshed snapshots.
   */
  @Remote({ mode: 'stream' })
  async *watch(signal: AbortSignal): AsyncIterable<CodexQuotaSnapshot> {
    const backend = this.resolveBackend()
    if (backend.readQuotaSnapshot === undefined) return
    let dirty = false
    let wake: (() => void) | undefined
    const trigger = (): void => {
      dirty = true
      wake?.()
    }
    const detach = backend.onRateLimitsUpdated?.(trigger)
    const onAbort = (): void => { wake?.() }
    const isAborted = (): boolean => signal.aborted
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!isAborted()) {
        if (!dirty) {
          await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
        }
        if (isAborted()) break
        dirty = false
        await waitDebounce(this.quotaConfig.watchDebounceMs, signal)
        if (isAborted()) break
        dirty = false
        try {
          yield await this.fetchSnapshot(true, signal)
        } catch (_refreshError: unknown) {
          // Transient refresh failures on background notifications must not kill the watcher stream.
        }
      }
    } finally {
      wake = undefined
      signal.removeEventListener('abort', onAbort)
      detach?.()
    }
  }
}

export default CodexQuota
