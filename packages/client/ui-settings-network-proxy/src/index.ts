/**
 * Host service for runtime outbound network proxy configuration.
 *
 * Exposes `.volatile()` configuration fields edited through `dsh-settings` and applies
 * them process-wide through `@deepseek-ai/dsh-http-proxy` (covering `fetch`, Node
 * `http`/`https`/`http2`, and spawned child environments) without restarting the process.
 * @module @deepseek-ai/dsh-client-ui-settings-network-proxy
 */

import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import {
  describeActiveProxy,
  installProxyPolicy,
  proxyForUrl,
  redactProxyUrl,
  resolveProxyPolicy,
  resolveProxyPolicyFromConfig,
  testProxyConnection,
  type ProxyDiagnostic,
} from '@deepseek-ai/dsh-http-proxy'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import type {
  NetworkProxyMode,
  NetworkProxyStatus,
  NetworkProxyTestRequest,
  NetworkProxyTestResponse,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Runtime outbound network proxy configuration and connectivity probe service. */
    networkProxy: NetworkProxyService
  }
}

/** Validated configuration of {@link NetworkProxyService}. */
export interface Config {
  /** Whether to follow launch environment variables, apply a custom proxy URL, or connect directly. */
  readonly mode: Volatile<NetworkProxyMode>
  /** Custom `http://` or `https://` proxy URL used when `mode` is `'custom'`. */
  readonly proxyUrl: Volatile<string>
  /** Comma- or whitespace-separated hosts/suffixes bypassed when `mode` is `'custom'`. */
  readonly noProxy: Volatile<string>
  /** Target `https://` URL probed by the connection test button. */
  readonly probeUrl: string
  /** Maximum duration in milliseconds for one connectivity probe. */
  readonly probeTimeoutMs: number
}

/** Runtime outbound proxy configuration service and `networkProxy` Typert Remote namespace. */
export class NetworkProxyService extends TypertRemoteService {
  /** Schemastery schema exposing volatile user-editable proxy settings. */
  static Config = z.object({
    mode: z.union(['env', 'custom', 'direct']).default('env').volatile()
      .description('Outbound proxy mode: env follows launch variables, custom uses proxyUrl, direct forces direct connections.'),
    proxyUrl: z.string().default('').volatile()
      .description('Custom http:// or https:// outbound proxy URL used when mode is custom.'),
    noProxy: z.string().default('').volatile()
      .description('Comma-separated hostnames or domain suffixes that bypass the custom proxy.'),
    probeUrl: z.string().min(1).default('https://example.com')
      .description('HTTPS endpoint used by the settings page connection test.'),
    probeTimeoutMs: z.number().min(1_000).max(60_000).default(10_000)
      .description('Timeout in milliseconds for the proxy connection test.'),
  })

  private disposeOverlay: (() => Promise<void>) | undefined
  private diagnostics: readonly ProxyDiagnostic[] = []
  private reconcileQueue: Promise<void> = Promise.resolve()
  private disposed = false

  /**
   * @param ctx - plugin context.
   * @param config - validated runtime proxy settings.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'networkProxy')
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.inject(['settings'], (scope) => {
      scope.effect(
        () => scope.settings.configure({ auto: false }, this.ctx.fiber),
        'networkProxy.settingsConfigure()',
      )
    })
    this.ctx.effect(() => () => this.teardown(), 'networkProxy.overlay()')
    this.ctx.on('loader/volatile-update', () => {
      void this.scheduleReconcile()
    })
    await this.scheduleReconcile()
  }

  /** Serialize every policy transition so concurrent volatile updates never leak a disposer. */
  private scheduleReconcile(): Promise<void> {
    const next = this.reconcileQueue.then(() => this.applyCurrentConfig(), () => this.applyCurrentConfig())
    this.reconcileQueue = next
    return next
  }

  /** Resolve current volatile fields and replace any previous overlay cleanly. */
  private async applyCurrentConfig(): Promise<void> {
    if (this.disposed) return
    const previousDispose = this.disposeOverlay
    this.disposeOverlay = undefined
    if (previousDispose !== undefined) {
      await previousDispose()
    }
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- teardown() can set disposed while awaiting previousDispose.
    if (this.disposed) return
    const mode = this.config.mode.get()
    const envLookup = launchEnvironmentOf(this.ctx)
    if (mode === 'env') {
      const { diagnostics } = resolveProxyPolicy(envLookup)
      this.diagnostics = diagnostics
      this.emitStatusChanged()
      return
    }
    const { policy, diagnostics } = resolveProxyPolicyFromConfig(
      {
        mode,
        proxyUrl: this.config.proxyUrl.get(),
        noProxy: this.config.noProxy.get(),
      },
      envLookup,
    )
    this.diagnostics = diagnostics
    for (const diagnostic of diagnostics) {
      this.ctx.logger.warn(`network-proxy: ${diagnostic.message}`)
    }
    const disposer = await installProxyPolicy(policy)
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- teardown() can set disposed while awaiting installProxyPolicy.
    if (this.disposed) {
      await disposer()
      return
    }
    this.disposeOverlay = disposer
    this.emitStatusChanged()
  }

  /** Wait for pending transitions and restore the pre-plugin proxy policy. */
  private async teardown(): Promise<void> {
    this.disposed = true
    await this.reconcileQueue.catch((_error: unknown) => {
      // Teardown still releases any mounted overlay after a failed reconcile.
    })
    const disposer = this.disposeOverlay
    this.disposeOverlay = undefined
    if (disposer !== undefined) {
      await disposer()
    }
  }

  /** Broadcast status updates to browser clients while isolating listener failures. */
  private emitStatusChanged(): void {
    for (const listener of this.ctx.events.dispatch('emit', ['networkProxy/status-changed'])) {
      try {
        const returned: unknown = listener()
        void Promise.resolve(returned).catch((error: unknown) => {
          this.ctx.logger.warn('network-proxy: status-changed listener failed')
          this.ctx.logger.warn(error)
        })
      } catch (error: unknown) {
        this.ctx.logger.warn('network-proxy: status-changed listener failed')
        this.ctx.logger.warn(error)
      }
    }
  }

  /**
   * Read the redacted active outbound proxy status and launch-environment baseline.
   * @returns current mode, active proxy routing, and non-fatal diagnostics.
   */
  @Remote
  status(): NetworkProxyStatus {
    const active = describeActiveProxy()
    const envLookup = launchEnvironmentOf(this.ctx)
    const envPolicy = resolveProxyPolicy(envLookup).policy
    const rawLaunchProxy = envPolicy.httpsProxy ?? envPolicy.httpProxy
    const launchEnvProxy = rawLaunchProxy === undefined ? undefined : redactProxyUrl(rawLaunchProxy)
    return {
      mode: this.config.mode.get(),
      activeSource: active.source,
      ...active.httpProxy === undefined ? {} : { effectiveHttpProxy: active.httpProxy },
      ...active.httpsProxy === undefined ? {} : { effectiveHttpsProxy: active.httpsProxy },
      effectiveNoProxy: active.noProxy,
      ...launchEnvProxy === undefined ? {} : { launchEnvProxy },
      probeUrl: this.config.probeUrl,
      diagnostics: this.diagnostics.map(item => item.message),
    }
  }

  /**
   * Test outbound connectivity to the configured probe endpoint using draft proxy settings
   * without mutating the active process-wide proxy policy.
   * @param request - draft mode, proxy URL, and bypass list to evaluate.
   * @returns handshake latency, negotiated ALPN protocol, or a redacted failure summary.
   */
  @Remote
  async test(request: NetworkProxyTestRequest): Promise<NetworkProxyTestResponse> {
    const envLookup = launchEnvironmentOf(this.ctx)
    const resolution = resolveProxyPolicyFromConfig(request, envLookup)
    if (request.mode === 'custom' && resolution.policy.source === 'none') {
      const first = resolution.diagnostics[0]
      return {
        ok: false,
        latencyMs: 0,
        targetHost: this.config.probeUrl,
        errorCode: first?.kind === 'socks' ? 'UNSUPPORTED_SOCKS_PROXY' : 'INVALID_PROXY_URL',
        errorMessage: first?.message ?? 'Enter a valid http:// or https:// proxy URL',
      }
    }
    const targetUrl = URL.parse(this.config.probeUrl)
    const proxyUrl = targetUrl === null ? undefined : proxyForUrl(resolution.policy, targetUrl)
    const outcome = await testProxyConnection({
      targetUrl: this.config.probeUrl,
      ...proxyUrl === undefined ? {} : { proxyUrl },
      timeoutMs: this.config.probeTimeoutMs,
    })
    return {
      ...outcome,
      ...proxyUrl === undefined ? {} : { viaProxy: redactProxyUrl(proxyUrl) },
    }
  }
}

export default NetworkProxyService
