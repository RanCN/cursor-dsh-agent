/**
 * Outbound proxy routing for Node's built-in `http`, `https`, and `http2` modules.
 *
 * Node's `fetch` uses undici's global dispatcher, while SDK transports such as
 * `@connectrpc/connect-node` dial `node:http2.connect` and `node:https.request` directly.
 * This module bridges those built-ins onto the same {@link proxyForUrl} matcher through
 * HTTP `CONNECT` tunnels (preserving native TLS + ALPN `h2` for HTTP/2) and exposes a
 * bounded connectivity probe.
 * @module @deepseek-ai/dsh-http-proxy/node-transport
 */

import type * as Http from 'node:http'
import https from 'node:https'
import type * as Http2 from 'node:http2'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import net, { type Socket } from 'node:net'
import { Duplex } from 'node:stream'
import tls from 'node:tls'
import { proxyForUrl, redactProxyUrl, type ProxyPolicy } from './policy.ts'

const MAX_CONNECT_HEADER_BYTES = 16 * 1024
const DEFAULT_TUNNEL_TIMEOUT_MS = 30_000
const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const HEADER_TERMINATOR = Buffer.from('\r\n\r\n')

/** Structured failure raised when opening an HTTP `CONNECT` tunnel fails. */
export class ProxyConnectError extends Error {
  /** Machine-readable failure code (such as `ECONNREFUSED`, `ETIMEDOUT`, or `PROXY_CONNECT_REJECTED`). */
  readonly code: string
  /** HTTP status code returned by the proxy when it rejected `CONNECT`, if any. */
  readonly statusCode?: number

  constructor(message: string, code: string, options?: { statusCode?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ProxyConnectError'
    this.code = code
    if (options?.statusCode !== undefined) this.statusCode = options.statusCode
  }
}

/** Options for probing outbound connectivity through an optional proxy. */
export interface ProxyTestOptions {
  /** Target `https://` URL to handshake with (for example `https://api2.cursor.sh`). */
  readonly targetUrl: string
  /** Proxy URL to tunnel through, or `undefined` to test a direct TLS handshake. */
  readonly proxyUrl?: string
  /** Maximum handshake duration in milliseconds. Defaults to 10,000 ms. */
  readonly timeoutMs?: number
  /** Optional TLS verification override (for loopback test fixtures only). */
  readonly rejectUnauthorized?: boolean
}

/** Outcome of one outbound proxy or direct TLS connectivity probe. */
export interface ProxyTestResult {
  /** Whether the TLS handshake completed within the timeout. */
  readonly ok: boolean
  /** Elapsed wall-clock time in milliseconds. */
  readonly latencyMs: number
  /** Target host and port that was probed. */
  readonly targetHost: string
  /** Negotiated ALPN protocol (such as `h2` or `http/1.1`), when reported by TLS. */
  readonly alpnProtocol?: string
  /** Short machine-readable error code when `ok` is `false`. */
  readonly errorCode?: string
  /** Safe, redacted error summary when `ok` is `false`. */
  readonly errorMessage?: string
}

/** Lifecycle controller for the installed Node built-in transport proxy hooks. */
export interface NodeTransportHandle {
  /** Gracefully close tracked proxied HTTP/2 sessions and pooled HTTPS proxy sockets. */
  drainProxiedSessions(): void
  /** Restore original `http`/`https`/`http2` functions and close proxied connections. */
  dispose(): void
}

/** Parsed proxy endpoint details for dialing and optional Basic auth. */
interface ParsedProxyEndpoint {
  readonly protocol: 'http:' | 'https:'
  readonly host: string
  readonly port: number
  readonly authHeader?: string
  readonly redacted: string
}

/** Extract host, port, and optional Basic `Proxy-Authorization` header from a validated proxy URL. */
function parseProxyEndpoint(proxyUrl: string): ParsedProxyEndpoint {
  const parsed = new URL(proxyUrl)
  const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:'
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const defaultPort = protocol === 'https:' ? 443 : 80
  const port = parsed.port !== '' ? Number(parsed.port) : defaultPort
  let authHeader: string | undefined
  if (parsed.username !== '' || parsed.password !== '') {
    const credentials = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
    authHeader = `Basic ${Buffer.from(credentials).toString('base64')}`
  }
  return {
    protocol,
    host,
    port,
    ...authHeader === undefined ? {} : { authHeader },
    redacted: redactProxyUrl(proxyUrl),
  }
}

/** Format a target `host:port` authority, bracketing IPv6 literals. */
function formatAuthority(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, '')
  return bare.includes(':') ? `[${bare}]:${String(port)}` : `${bare}:${String(port)}`
}

/**
 * Establish an HTTP `CONNECT` tunnel to `targetHost:targetPort` through `proxyUrl`.
 *
 * @param proxyUrl - validated `http://` or `https://` proxy URL.
 * @param targetHost - destination hostname or IP literal.
 * @param targetPort - destination TCP port.
 * @param timeoutMs - maximum tunnel negotiation timeout in milliseconds.
 * @returns the connected socket plus any bytes buffered after the proxy response header.
 */
export function openConnectTunnel(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number = DEFAULT_TUNNEL_TIMEOUT_MS,
): Promise<{ readonly socket: Socket; readonly head: Buffer }> {
  const endpoint = parseProxyEndpoint(proxyUrl)
  const authority = formatAuthority(targetHost, targetPort)

  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let totalBytes = 0

    const socket: Socket = endpoint.protocol === 'https:'
      ? tls.connect({
        host: endpoint.host,
        port: endpoint.port,
        servername: net.isIP(endpoint.host) !== 0 ? undefined : endpoint.host,
      })
      : net.connect({ host: endpoint.host, port: endpoint.port })

    const timer = setTimeout(() => {
      fail(new ProxyConnectError(
        `Proxy tunnel to ${endpoint.redacted} timed out after ${String(timeoutMs)} ms`,
        'ETIMEDOUT',
      ))
    }, timeoutMs)
    timer.unref()

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('secureConnect', onConnect)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('end', onEnd)
      socket.off('close', onClose)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }

    const onConnect = (): void => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...endpoint.authHeader === undefined ? [] : [`Proxy-Authorization: ${endpoint.authHeader}`],
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    }

    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      totalBytes += chunk.length
      const combined = chunks.length === 1 ? chunks[0] as Buffer : Buffer.concat(chunks, totalBytes)
      const headerEnd = combined.indexOf(HEADER_TERMINATOR)
      if (headerEnd === -1) {
        if (totalBytes > MAX_CONNECT_HEADER_BYTES) {
          fail(new ProxyConnectError(
            `Proxy ${endpoint.redacted} returned an oversized CONNECT response header`,
            'PROXY_HEADER_OVERFLOW',
          ))
        }
        return
      }
      const headerText = combined.subarray(0, headerEnd).toString('latin1')
      const statusLine = headerText.split('\r\n', 1)[0] ?? ''
      const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine)
      if (match === null) {
        fail(new ProxyConnectError(
          `Proxy ${endpoint.redacted} returned an invalid CONNECT status line`,
          'PROXY_INVALID_RESPONSE',
        ))
        return
      }
      const statusCode = Number(match[1])
      if (statusCode !== 200) {
        const reason = (match[2] ?? '').trim()
        const detail = reason === '' ? String(statusCode) : `${String(statusCode)} ${reason}`
        fail(new ProxyConnectError(
          `Proxy ${endpoint.redacted} rejected CONNECT to ${authority} (${detail})`,
          'PROXY_CONNECT_REJECTED',
          { statusCode },
        ))
        return
      }
      settled = true
      cleanup()
      const head = combined.subarray(headerEnd + HEADER_TERMINATOR.length)
      resolve({ socket, head })
    }

    const onError = (error: NodeJS.ErrnoException): void => {
      const code = error.code ?? 'PROXY_SOCKET_ERROR'
      fail(new ProxyConnectError(
        `Could not connect to proxy ${endpoint.redacted}: ${error.message}`,
        code,
        { cause: error },
      ))
    }

    const onEnd = (): void => {
      fail(new ProxyConnectError(
        `Proxy ${endpoint.redacted} closed the connection before completing CONNECT`,
        'PROXY_CONNECT_CLOSED',
      ))
    }

    const onClose = (): void => {
      fail(new ProxyConnectError(
        `Proxy ${endpoint.redacted} closed the socket before completing CONNECT`,
        'PROXY_CONNECT_CLOSED',
      ))
    }

    socket.on(endpoint.protocol === 'https:' ? 'secureConnect' : 'connect', onConnect)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('end', onEnd)
    socket.on('close', onClose)
  })
}

interface PendingWrite {
  readonly chunk: Buffer
  readonly encoding: BufferEncoding
  readonly callback: (error?: Error | null) => void
}

/**
 * Synchronous `Duplex` adapter for `tls.connect({ socket })` while an asynchronous HTTP
 * `CONNECT` tunnel is being negotiated. Buffers early TLS ClientHello bytes until the
 * proxy replies `200`, then switches to direct bidirectional forwarding.
 */
class PendingConnectDuplex extends Duplex {
  private underlying: Socket | undefined
  private pendingWrites: PendingWrite[] = []
  private pendingFinal: ((error?: Error | null) => void) | undefined

  constructor(connectPromise: Promise<{ readonly socket: Socket; readonly head: Buffer }>) {
    super()
    connectPromise.then(
      ({ socket, head }) => { this.attach(socket, head) },
      (error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error))
        this.failPending(failure)
        this.destroy(failure)
      },
    )
  }

  private attach(socket: Socket, head: Buffer): void {
    if (this.destroyed) {
      socket.destroy()
      return
    }
    this.underlying = socket
    socket.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) socket.pause()
    })
    socket.on('end', () => {
      this.push(null)
    })
    socket.on('error', (error: Error) => {
      this.destroy(error)
    })
    socket.on('close', () => {
      if (!this.destroyed) this.destroy()
    })
    if (head.length > 0 && !this.push(head)) {
      socket.pause()
    }
    const queued = this.pendingWrites
    this.pendingWrites = []
    for (const entry of queued) {
      socket.write(entry.chunk, entry.encoding, entry.callback)
    }
    if (this.pendingFinal !== undefined) {
      const done = this.pendingFinal
      this.pendingFinal = undefined
      socket.end(() => { done() })
    }
  }

  private failPending(error: Error): void {
    const queued = this.pendingWrites
    this.pendingWrites = []
    for (const entry of queued) entry.callback(error)
    if (this.pendingFinal !== undefined) {
      const done = this.pendingFinal
      this.pendingFinal = undefined
      done(error)
    }
  }

  override _read(): void {
    this.underlying?.resume()
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk
    if (this.underlying !== undefined) {
      this.underlying.write(buffer, callback)
      return
    }
    this.pendingWrites.push({ chunk: buffer, encoding, callback })
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.underlying !== undefined) {
      this.underlying.end(() => { callback() })
      return
    }
    this.pendingFinal = callback
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (error !== null) this.failPending(error)
    this.underlying?.destroy()
    this.underlying = undefined
    callback(error)
  }
}

/**
 * `https.Agent` that establishes each upstream TLS socket through an HTTP `CONNECT` tunnel.
 * One agent instance is cached per proxy URL and destroyed when the active proxy policy changes.
 */
class ProxyHttpsAgent extends https.Agent {
  constructor(private readonly proxyUrl: string) {
    super({ keepAlive: true })
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex {
    const targetHost = (options.hostname ?? options.host ?? '').replace(/^\[|\]$/g, '')
    const parsedPort = typeof options.port === 'number' ? options.port : Number(options.port ?? 443)
    const targetPort = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 443
    const explicitServername = 'servername' in options && typeof options.servername === 'string'
      ? options.servername
      : undefined
    const servername = explicitServername ?? (net.isIP(targetHost) !== 0 ? undefined : targetHost)
    const tunnel = new PendingConnectDuplex(openConnectTunnel(this.proxyUrl, targetHost, targetPort))
    const tlsOptions: tls.ConnectionOptions = {
      socket: tunnel,
      ...servername === undefined ? {} : { servername },
      ...options.ca === undefined ? {} : { ca: options.ca },
      ...options.cert === undefined ? {} : { cert: options.cert },
      ...options.key === undefined ? {} : { key: options.key },
      ...options.pfx === undefined ? {} : { pfx: options.pfx },
      ...options.passphrase === undefined ? {} : { passphrase: options.passphrase },
      ...options.ciphers === undefined ? {} : { ciphers: options.ciphers },
      ...options.minVersion === undefined ? {} : { minVersion: options.minVersion },
      ...options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion },
      ...options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized },
    }
    const tlsSocket = tls.connect(tlsOptions)
    if (callback !== undefined) {
      callback(null, tlsSocket)
    }
    return tlsSocket
  }
}

/** Normalized fields parsed from Node's overloaded `http(s).request` arguments. */
interface NormalizedRequestArgs {
  readonly url?: URL
  readonly options: Http.RequestOptions & https.RequestOptions
  readonly callback?: (res: Http.IncomingMessage) => void
}

/** Parse `(url, options?, cb?)` and `(options, cb?)` overloads for `http.request` / `https.request`. */
function normalizeRequestArgs(
  defaultProtocol: 'http:' | 'https:',
  args: readonly unknown[],
): NormalizedRequestArgs | undefined {
  let rawUrl: string | URL | undefined
  let rawOptions: (Http.RequestOptions & https.RequestOptions) | undefined
  let callback: ((res: Http.IncomingMessage) => void) | undefined

  const [first, second, third] = args
  if (typeof first === 'string' || first instanceof URL) {
    rawUrl = first
    if (typeof second === 'function') {
      callback = second as (res: Http.IncomingMessage) => void
    } else if (typeof second === 'object' && second !== null) {
      rawOptions = second
      if (typeof third === 'function') callback = third as (res: Http.IncomingMessage) => void
    }
  } else if (typeof first === 'object' && first !== null) {
    rawOptions = first
    if (typeof second === 'function') callback = second as (res: Http.IncomingMessage) => void
  } else {
    return undefined
  }

  const options: Http.RequestOptions & https.RequestOptions = rawOptions === undefined ? {} : { ...rawOptions }
  if (rawUrl !== undefined) {
    const parsed = rawUrl instanceof URL ? rawUrl : URL.parse(rawUrl)
    if (parsed === null) return undefined
    return { url: parsed, options, ...callback === undefined ? {} : { callback } }
  }

  const protocol = options.protocol ?? defaultProtocol
  const rawHost = options.hostname ?? options.host
  if (typeof rawHost !== 'string' || rawHost === '') return undefined
  const hostHasPort = rawHost.includes(':') && !rawHost.startsWith('[') && rawHost.indexOf(':') === rawHost.lastIndexOf(':')
  let host = rawHost
  if (!hostHasPort && rawHost.includes(':') && !rawHost.startsWith('[')) {
    host = `[${rawHost}]`
  }
  const portSuffix = !hostHasPort && options.port !== undefined && String(options.port) !== '' ? `:${String(options.port)}` : ''
  const path = typeof options.path === 'string' && options.path !== '' ? options.path : '/'
  const parsed = URL.parse(`${protocol}//${host}${portSuffix}${path.startsWith('/') ? path : `/${path}`}`)
  if (parsed === null) return undefined
  return { url: parsed, options, ...callback === undefined ? {} : { callback } }
}

/** Whether caller options explicitly claim transport ownership or target a local Unix socket. */
function isCallerOwnedTransport(options: Http.RequestOptions & https.RequestOptions): boolean {
  return options.socketPath !== undefined
    || options.agent !== undefined
    || options.createConnection !== undefined
}

/** Merge proxy headers while preserving the caller's header object shape. */
function withProxyHeaders(
  original: Http.OutgoingHttpHeaders | readonly string[] | undefined,
  targetHostHeader: string,
  authHeader: string | undefined,
): Http.OutgoingHttpHeaders {
  const headers: Http.OutgoingHttpHeaders = {}
  if (original !== undefined && !Array.isArray(original)) {
    Object.assign(headers, original)
  }
  const hasHost = Object.keys(headers).some(key => key.toLowerCase() === 'host')
  if (!hasHost) headers.host = targetHostHeader
  if (authHeader !== undefined) {
    const hasAuth = Object.keys(headers).some(key => key.toLowerCase() === 'proxy-authorization')
    if (!hasAuth) headers['proxy-authorization'] = authHeader
  }
  return headers
}

/**
 * Intercept `node:http2.connect`, `node:https.request`/`get`, and `node:http.request`/`get`
 * so SDKs that bypass `globalThis.fetch` (such as `@connectrpc/connect-node`) obey the active
 * {@link ProxyPolicy}. Synchronizes CJS mutations to ESM module namespaces via
 * `syncBuiltinESMExports()`.
 *
 * @param getPolicy - callback reading the currently active {@link ProxyPolicy}.
 * @returns handle for draining proxied connections on policy changes and restoring built-ins on dispose.
 */
export function installNodeTransportProxy(getPolicy: () => ProxyPolicy | undefined): NodeTransportHandle {
  const req = createRequire(import.meta.url)
  const cjsHttp = req('node:http') as typeof Http
  const cjsHttps = req('node:https') as typeof https
  const cjsHttp2 = req('node:http2') as typeof Http2

  const origHttpRequest = cjsHttp.request.bind(cjsHttp)
  const origHttpGet = cjsHttp.get.bind(cjsHttp)
  const origHttpsRequest = cjsHttps.request.bind(cjsHttps)
  const origHttpsGet = cjsHttps.get.bind(cjsHttps)
  const origHttp2Connect = cjsHttp2.connect.bind(cjsHttp2)

  const proxiedHttp2Sessions = new Set<Http2.ClientHttp2Session>()
  const httpsAgents = new Map<string, ProxyHttpsAgent>()

  const getHttpsProxyAgent = (proxyUrl: string): ProxyHttpsAgent => {
    let agent = httpsAgents.get(proxyUrl)
    if (agent === undefined) {
      agent = new ProxyHttpsAgent(proxyUrl)
      httpsAgents.set(proxyUrl, agent)
    }
    return agent
  }

  const wrappedHttp2Connect = function (
    authority: string | URL,
    optionsOrListener?:
      | Http2.ClientSessionOptions
      | Http2.SecureClientSessionOptions
      | ((session: Http2.ClientHttp2Session, socket: net.Socket | tls.TLSSocket) => void),
    listener?: (session: Http2.ClientHttp2Session, socket: net.Socket | tls.TLSSocket) => void,
  ): Http2.ClientHttp2Session {
    const policy = getPolicy()
    if (policy === undefined || policy.source === 'none') {
      return origHttp2Connect(authority, optionsOrListener as Http2.ClientSessionOptions, listener)
    }
    const targetUrl = authority instanceof URL ? authority : URL.parse(authority)
    if (targetUrl === null || targetUrl.protocol !== 'https:') {
      return origHttp2Connect(authority, optionsOrListener as Http2.ClientSessionOptions, listener)
    }
    const isListenerFirst = typeof optionsOrListener === 'function'
    const options: Http2.SecureClientSessionOptions = isListenerFirst ? {} : { ...optionsOrListener }
    const effectiveListener = isListenerFirst ? optionsOrListener : listener
    if (options.createConnection !== undefined) {
      return origHttp2Connect(authority, options, effectiveListener)
    }
    const proxyUrl = proxyForUrl(policy, targetUrl)
    if (proxyUrl === undefined) {
      return origHttp2Connect(authority, options, effectiveListener)
    }
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
    const targetPort = targetUrl.port !== '' ? Number(targetUrl.port) : 443
    const servername = options.servername ?? (net.isIP(targetHost) !== 0 ? undefined : targetHost)
    const createConnection: NonNullable<Http2.SecureClientSessionOptions['createConnection']> = (_url, sessionOptions) => {
      const tunnel = new PendingConnectDuplex(openConnectTunnel(proxyUrl, targetHost, targetPort))
      const tlsOpts: tls.ConnectionOptions = {
        ...sessionOptions,
        socket: tunnel,
        ...servername === undefined ? {} : { servername },
        ALPNProtocols: options.ALPNProtocols ?? ['h2'],
      }
      delete tlsOpts.host
      delete tlsOpts.port
      delete tlsOpts.path
      return tls.connect(tlsOpts)
    }
    const session = origHttp2Connect(authority, { ...options, createConnection }, effectiveListener)
    proxiedHttp2Sessions.add(session)
    session.once('close', () => { proxiedHttp2Sessions.delete(session) })
    return session
  } as typeof Http2.connect

  const wrappedHttpsRequest = function (...args: unknown[]): Http.ClientRequest {
    const policy = getPolicy()
    if (policy === undefined || policy.source === 'none') {
      return (origHttpsRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const normalized = normalizeRequestArgs('https:', args)
    if (normalized?.url === undefined || isCallerOwnedTransport(normalized.options)) {
      return (origHttpsRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const proxyUrl = proxyForUrl(policy, normalized.url)
    if (proxyUrl === undefined) {
      return (origHttpsRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const nextOptions: https.RequestOptions = {
      ...normalized.options,
      agent: getHttpsProxyAgent(proxyUrl),
    }
    return normalized.callback === undefined
      ? origHttpsRequest(normalized.url, nextOptions)
      : origHttpsRequest(normalized.url, nextOptions, normalized.callback)
  } as typeof https.request

  const wrappedHttpsGet = function (...args: unknown[]): Http.ClientRequest {
    const request = (wrappedHttpsRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    request.end()
    return request
  } as typeof https.get

  const wrappedHttpRequest = function (...args: unknown[]): Http.ClientRequest {
    const policy = getPolicy()
    if (policy === undefined || policy.source === 'none') {
      return (origHttpRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const normalized = normalizeRequestArgs('http:', args)
    if (normalized?.url === undefined || isCallerOwnedTransport(normalized.options)) {
      return (origHttpRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    if (normalized.options.method?.toUpperCase() === 'CONNECT') {
      return (origHttpRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const proxyUrl = proxyForUrl(policy, normalized.url)
    if (proxyUrl === undefined) {
      return (origHttpRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    }
    const endpoint = parseProxyEndpoint(proxyUrl)
    const nextOptions: Http.RequestOptions & https.RequestOptions = {
      ...normalized.options,
      protocol: endpoint.protocol,
      hostname: endpoint.host,
      host: undefined,
      port: endpoint.port,
      path: normalized.url.href,
      headers: withProxyHeaders(normalized.options.headers, normalized.url.host, endpoint.authHeader),
    }
    const dial = endpoint.protocol === 'https:' ? origHttpsRequest : origHttpRequest
    return normalized.callback === undefined
      ? dial(nextOptions)
      : dial(nextOptions, normalized.callback)
  } as typeof Http.request

  const wrappedHttpGet = function (...args: unknown[]): Http.ClientRequest {
    const request = (wrappedHttpRequest as (...a: unknown[]) => Http.ClientRequest)(...args)
    request.end()
    return request
  } as typeof Http.get

  cjsHttp2.connect = wrappedHttp2Connect
  cjsHttps.request = wrappedHttpsRequest
  cjsHttps.get = wrappedHttpsGet
  cjsHttp.request = wrappedHttpRequest
  cjsHttp.get = wrappedHttpGet
  syncBuiltinESMExports()

  const drainProxiedSessions = (): void => {
    for (const session of [...proxiedHttp2Sessions]) {
      if (!session.closed && !session.destroyed) {
        session.close()
      }
    }
    proxiedHttp2Sessions.clear()
    for (const agent of httpsAgents.values()) {
      agent.destroy()
    }
    httpsAgents.clear()
  }

  let disposed = false
  return {
    drainProxiedSessions,
    dispose(): void {
      if (disposed) return
      disposed = true
      drainProxiedSessions()
      cjsHttp2.connect = origHttp2Connect
      cjsHttps.request = origHttpsRequest
      cjsHttps.get = origHttpsGet
      cjsHttp.request = origHttpRequest
      cjsHttp.get = origHttpGet
      syncBuiltinESMExports()
    },
  }
}

/**
 * Probe outbound TLS connectivity to `options.targetUrl` directly or through `options.proxyUrl`.
 * Advertises ALPN `h2` and `http/1.1` so callers can confirm HTTP/2 compatibility over an HTTP
 * `CONNECT` proxy before saving settings.
 *
 * @param options - target URL, optional proxy URL, and timeout.
 * @returns latency, negotiated ALPN protocol, or a redacted structured failure.
 */
export async function testProxyConnection(options: ProxyTestOptions): Promise<ProxyTestResult> {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const parsedTarget = URL.parse(options.targetUrl)
  if (parsedTarget === null || parsedTarget.protocol !== 'https:') {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      targetHost: options.targetUrl,
      errorCode: 'INVALID_TARGET_URL',
      errorMessage: 'Probe target must be a valid https:// URL',
    }
  }
  const targetHost = parsedTarget.hostname.replace(/^\[|\]$/g, '')
  const targetPort = parsedTarget.port !== '' ? Number(parsedTarget.port) : 443
  const targetLabel = formatAuthority(targetHost, targetPort)

  try {
    let tunnel: { readonly socket: Socket; readonly head: Buffer } | undefined
    if (options.proxyUrl !== undefined) {
      tunnel = await openConnectTunnel(options.proxyUrl, targetHost, targetPort, timeoutMs)
    }
    const remainingMs = Math.max(500, timeoutMs - (Date.now() - startedAt))
    const alpnProtocol = await new Promise<string | undefined>((resolve, reject) => {
      let settled = false
      const servername = net.isIP(targetHost) !== 0 ? undefined : targetHost
      const tlsSocket = tunnel === undefined
        ? tls.connect({
          host: targetHost,
          port: targetPort,
          ...servername === undefined ? {} : { servername },
          ALPNProtocols: ['h2', 'http/1.1'],
          ...options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized },
        })
        : tls.connect({
          socket: tunnel.socket,
          ...servername === undefined ? {} : { servername },
          ALPNProtocols: ['h2', 'http/1.1'],
          ...options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized },
        })

      if (tunnel !== undefined && tunnel.head.length > 0) {
        tunnel.socket.unshift(tunnel.head)
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        tlsSocket.destroy()
        reject(new ProxyConnectError(
          `TLS handshake to ${targetLabel} timed out after ${String(timeoutMs)} ms`,
          'ETIMEDOUT',
        ))
      }, remainingMs)
      timer.unref()

      const done = (): void => {
        clearTimeout(timer)
        tlsSocket.off('secureConnect', onSecureConnect)
        tlsSocket.off('error', onError)
        tlsSocket.off('close', onClose)
      }

      const onSecureConnect = (): void => {
        if (settled) return
        settled = true
        done()
        const protocol = typeof tlsSocket.alpnProtocol === 'string' && tlsSocket.alpnProtocol !== ''
          ? tlsSocket.alpnProtocol
          : undefined
        tlsSocket.end()
        tlsSocket.destroy()
        resolve(protocol)
      }

      const onError = (error: NodeJS.ErrnoException): void => {
        if (settled) return
        settled = true
        done()
        tlsSocket.destroy()
        reject(error)
      }

      const onClose = (): void => {
        if (settled) return
        settled = true
        done()
        reject(new ProxyConnectError(
          `TLS connection to ${targetLabel} closed before handshake completed`,
          'TLS_CLOSED',
        ))
      }

      tlsSocket.on('secureConnect', onSecureConnect)
      tlsSocket.on('error', onError)
      tlsSocket.on('close', onClose)
    })

    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      targetHost: targetLabel,
      ...alpnProtocol === undefined ? {} : { alpnProtocol },
    }
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error))
    let code = 'PROXY_TEST_FAILED'
    if (error instanceof ProxyConnectError) {
      code = error.code
    } else if (typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string') {
      code = (error as NodeJS.ErrnoException).code as string
    }
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      targetHost: targetLabel,
      errorCode: code,
      errorMessage: err.message,
    }
  }
}
