/**
 * Shared Host/Client types for outbound network proxy settings and connectivity probes.
 * @module @deepseek-ai/dsh-client-ui-settings-network-proxy/types
 */

/** Outbound proxy routing mode configured in Settings. */
export type NetworkProxyMode = 'env' | 'custom' | 'direct'

/** Redacted snapshot of the Host's active outbound proxy policy. */
export interface NetworkProxyStatus {
  /** Currently configured mode. */
  readonly mode: NetworkProxyMode
  /** Which layer supplied the active process-wide proxy (`env`, `config`, or `none`). */
  readonly activeSource: 'env' | 'config' | 'none'
  /** Redacted active HTTP proxy URL, when proxying `http:` traffic. */
  readonly effectiveHttpProxy?: string
  /** Redacted active HTTPS proxy URL, when proxying `https:` traffic. */
  readonly effectiveHttpsProxy?: string
  /** Effective bypass list (includes loopback entries when active). */
  readonly effectiveNoProxy: string
  /** Redacted proxy URL resolved from the launch environment, when present. */
  readonly launchEnvProxy?: string
  /** Target URL probed by the connection test action. */
  readonly probeUrl: string
  /** Non-fatal resolution warnings (never containing credentials). */
  readonly diagnostics: readonly string[]
}

/** Draft proxy configuration submitted to test outbound connectivity without saving. */
export interface NetworkProxyTestRequest {
  /** Draft mode to evaluate. */
  readonly mode: NetworkProxyMode
  /** Draft proxy URL when `mode` is `'custom'`. */
  readonly proxyUrl?: string
  /** Draft bypass list when `mode` is `'custom'`. */
  readonly noProxy?: string
}

/** Result of one Host-side proxy connectivity probe. */
export interface NetworkProxyTestResponse {
  /** Whether the TLS handshake to the probe target succeeded. */
  readonly ok: boolean
  /** Elapsed wall-clock latency in milliseconds. */
  readonly latencyMs: number
  /** Probed target `host:port`. */
  readonly targetHost: string
  /** Redacted proxy URL used for the probe, or omitted when tested directly. */
  readonly viaProxy?: string
  /** Negotiated TLS ALPN protocol (`h2` or `http/1.1`), when available. */
  readonly alpnProtocol?: string
  /** Short machine-readable failure code when `ok` is `false`. */
  readonly errorCode?: string
  /** Redacted diagnostic failure message when `ok` is `false`. */
  readonly errorMessage?: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Emitted after the network proxy plugin applies or updates the process-wide proxy policy.
     * @mode emit
     */
    'networkProxy/status-changed'(): void
  }
}
