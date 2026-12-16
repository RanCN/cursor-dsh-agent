import { createSign, generateKeyPairSync } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import * as http2 from 'node:http2'
import net, { type AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  DIRECT_POLICY,
  describeActiveProxy,
  installProxyPolicy,
  onProxyPolicyChange,
  redactProxyUrl,
  resolveProxyPolicyFromConfig,
  testProxyConnection,
  type ProxyPolicy,
} from '../src/index.ts'

/** Minimal DER encoder helpers for generating an ephemeral self-signed P-256 X.509 cert in tests. */
function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derInteger(bytes: Buffer): Buffer {
  const needsPad = bytes.length > 0 && (bytes[0] as number) >= 0x80
  return derTag(0x02, needsPad ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes)
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out: number[] = [(parts[0] as number) * 40 + (parts[1] as number)]
  for (const part of parts.slice(2)) {
    const encoded: number[] = [part & 0x7f]
    let n = part >> 7
    while (n > 0) {
      encoded.unshift((n & 0x7f) | 0x80)
      n >>= 7
    }
    out.push(...encoded)
  }
  return derTag(0x06, Buffer.from(out))
}

function derGeneralizedTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const text = `${String(date.getUTCFullYear())}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTag(0x18, Buffer.from(text, 'ascii'))
}

function derName(commonName: string): Buffer {
  const attr = derSequence([derOid('2.5.4.3'), derTag(0x0c, Buffer.from(commonName, 'utf8'))])
  return derSequence([derTag(0x31, attr)])
}

function generateSelfSignedCert(commonName: string): { readonly cert: string; readonly key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const algId = derSequence([derOid('1.2.840.10045.4.3.2')]) // ecdsa-with-SHA256
  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + 86_400_000)
  const san = derSequence([derTag(0x82, Buffer.from(commonName, 'ascii'))])
  const extensions = derTag(0xa3, derSequence([
    derSequence([derOid('2.5.29.17'), derTag(0x04, san)]),
  ]))
  const tbs = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(Buffer.from([0x01])),
    algId,
    derName(commonName),
    derSequence([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]),
    derName(commonName),
    spki,
    extensions,
  ])
  const signer = createSign('sha256')
  signer.update(tbs)
  const sig = signer.sign(privateKey)
  const certDer = derSequence([tbs, algId, derBitString(sig)])
  const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n')
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

interface RecordedConnect {
  readonly authority: string
  readonly proxyAuth?: string
}

let proxyServer: http.Server
let proxyPort: number
let proxyUrl: string
let secureH2Server: http2.Http2SecureServer
let secureH2Port: number
let plainOriginServer: http.Server
let plainOriginPort: number
let certPem: string
let connectLog: RecordedConnect[] = []
let httpForwardLog: { readonly url: string; readonly proxyAuth?: string }[] = []
let rejectNextConnectStatus: number | undefined

function listenServer(
  server: { listen(port: number, host: string, cb: () => void): unknown; address(): AddressInfo | string | null },
): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
}

function closeServer(server: { close(cb: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => { server.close(() => { resolve() }) })
}

beforeAll(async () => {
  const { cert, key } = generateSelfSignedCert('api.cursor.test')
  certPem = cert

  secureH2Server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`H${req.httpVersion}:${req.url ?? ''}`)
  })
  const h2Addr = await listenServer(secureH2Server)
  secureH2Port = h2Addr.port

  plainOriginServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`DIRECT-ORIGIN:${req.url ?? ''}`)
  })
  const originAddr = await listenServer(plainOriginServer)
  plainOriginPort = originAddr.port

  proxyServer = http.createServer((req, res) => {
    const auth = typeof req.headers['proxy-authorization'] === 'string'
      ? req.headers['proxy-authorization']
      : undefined
    httpForwardLog.push({ url: req.url ?? '', ...auth === undefined ? {} : { proxyAuth: auth } })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`HTTP-PROXIED:${req.url ?? ''}`)
  })

  proxyServer.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? ''
    const auth = typeof req.headers['proxy-authorization'] === 'string'
      ? req.headers['proxy-authorization']
      : undefined
    connectLog.push({ authority, ...auth === undefined ? {} : { proxyAuth: auth } })
    if (rejectNextConnectStatus !== undefined) {
      const status = rejectNextConnectStatus
      rejectNextConnectStatus = undefined
      clientSocket.end(`HTTP/1.1 ${String(status)} Proxy Rejected\r\n\r\n`)
      return
    }
    // Route any test CONNECT tunnel to our local secure HTTP/2 + HTTP/1.1 fixture server.
    const upstream = net.connect(secureH2Port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => { clientSocket.destroy() })
    clientSocket.on('error', () => { upstream.destroy() })
  })

  const proxyAddr = await listenServer(proxyServer)
  proxyPort = proxyAddr.port
  proxyUrl = `http://127.0.0.1:${String(proxyPort)}`
})

afterAll(async () => {
  await Promise.all([
    closeServer(proxyServer),
    closeServer(secureH2Server),
    closeServer(plainOriginServer),
  ])
})

afterEach(() => {
  connectLog = []
  httpForwardLog = []
  rejectNextConnectStatus = undefined
})

function configPolicy(url: string, noProxy = ''): ProxyPolicy {
  const { policy } = resolveProxyPolicyFromConfig(
    { mode: 'custom', proxyUrl: url, noProxy },
    { get: () => undefined },
  )
  return policy
}

function h2Get(authority: string, path: string, ca: string): Promise<{ status: number; body: string; session: http2.ClientHttp2Session }> {
  return new Promise((resolve, reject) => {
    const session = http2.connect(authority, { ca })
    session.on('error', reject)
    const req = session.request({ ':path': path })
    req.on('error', reject)
    let status = 0
    req.on('response', (headers) => {
      status = headers[':status'] ?? 0
    })
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    req.on('end', () => {
      resolve({ status, body: Buffer.concat(chunks).toString('utf8'), session })
    })
    req.end()
  })
}

function httpsGetText(url: string, ca: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ca }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    })
    req.on('error', reject)
  })
}

function httpGetText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    })
    req.on('error', reject)
  })
}

describe('Node built-in transport proxying (http2 / https / http)', () => {
  it('tunnels node:http2.connect over HTTP CONNECT with native ALPN h2', async () => {
    const dispose = await installProxyPolicy(configPolicy(`http://alice:s3cret@127.0.0.1:${String(proxyPort)}`))
    try {
      const result = await h2Get('https://api.cursor.test:443', '/agent.v1/Run', certPem)
      try {
        expect(result.status).toBe(200)
        expect(result.body).toBe('H2.0:/agent.v1/Run')
        expect(connectLog).toHaveLength(1)
        expect(connectLog[0]?.authority).toBe('api.cursor.test:443')
        expect(connectLog[0]?.proxyAuth).toBe(`Basic ${Buffer.from('alice:s3cret').toString('base64')}`)
      } finally {
        result.session.close()
      }
    } finally {
      await dispose()
    }
  })

  it('tunnels node:https.get over HTTP CONNECT', async () => {
    const dispose = await installProxyPolicy(configPolicy(proxyUrl))
    try {
      const body = await httpsGetText('https://api.cursor.test/v1/config', certPem)
      expect(body).toBe('H1.1:/v1/config')
      expect(connectLog).toEqual([{ authority: 'api.cursor.test:443' }])
    } finally {
      await dispose()
    }
  })

  it('forwards node:http.get through the proxy using absolute-form URI', async () => {
    const dispose = await installProxyPolicy(configPolicy(proxyUrl))
    try {
      const body = await httpGetText('http://external.cursor.test/ping')
      expect(body).toBe('HTTP-PROXIED:http://external.cursor.test/ping')
      expect(httpForwardLog).toEqual([{ url: 'http://external.cursor.test/ping' }])
    } finally {
      await dispose()
    }
  })

  it('always bypasses loopback hosts for http and http2', async () => {
    const dispose = await installProxyPolicy(configPolicy(proxyUrl))
    try {
      const body = await httpGetText(`http://127.0.0.1:${String(plainOriginPort)}/local`)
      expect(body).toBe('DIRECT-ORIGIN:/local')
      expect(httpForwardLog).toEqual([])
      expect(connectLog).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('respects NO_PROXY and drains proxied HTTP/2 sessions on live switch to direct', async () => {
    const events: (ProxyPolicy | undefined)[] = []
    const unsub = onProxyPolicyChange((policy) => { events.push(policy) })
    const disposeOuter = await installProxyPolicy(configPolicy(proxyUrl, 'bypass.cursor.test'))
    try {
      expect(describeActiveProxy()).toEqual({
        source: 'config',
        httpProxy: proxyUrl,
        httpsProxy: proxyUrl,
        noProxy: 'bypass.cursor.test,localhost,127.0.0.1,::1,[::1]',
      })

      const result = await h2Get('https://api.cursor.test', '/stream', certPem)
      const closed = new Promise<void>((resolve) => { result.session.once('close', resolve) })
      expect(result.body).toBe('H2.0:/stream')

      const disposeDirect = await installProxyPolicy(DIRECT_POLICY)
      try {
        await closed
        expect(describeActiveProxy()).toEqual({ source: 'none', noProxy: '' })
      } finally {
        await disposeDirect()
      }
    } finally {
      await disposeOuter()
      unsub()
    }
    expect(events.length).toBeGreaterThanOrEqual(3)
  })
})

describe('resolveProxyPolicyFromConfig and redactProxyUrl', () => {
  it('redacts embedded credentials from proxy URLs', () => {
    expect(redactProxyUrl('http://user:pass@127.0.0.1:7897')).toBe('http://127.0.0.1:7897')
    expect(redactProxyUrl('http://127.0.0.1:7897/')).toBe('http://127.0.0.1:7897')
    expect(redactProxyUrl('not-a-url')).toBe('<invalid-url>')
  })

  it('rejects SOCKS and empty URLs in custom mode with diagnostics', () => {
    const socks = resolveProxyPolicyFromConfig(
      { mode: 'custom', proxyUrl: 'socks5://127.0.0.1:7897' },
      { get: () => undefined },
    )
    expect(socks.policy.source).toBe('none')
    expect(socks.diagnostics[0]?.kind).toBe('socks')

    const empty = resolveProxyPolicyFromConfig(
      { mode: 'custom', proxyUrl: '   ' },
      { get: () => undefined },
    )
    expect(empty.policy.source).toBe('none')
    expect(empty.diagnostics[0]?.kind).toBe('invalid')
  })
})

describe('testProxyConnection', () => {
  it('completes HTTP CONNECT + TLS ALPN h2 handshake through the proxy', async () => {
    const result = await testProxyConnection({
      targetUrl: 'https://api.cursor.test',
      proxyUrl,
      timeoutMs: 5000,
      rejectUnauthorized: false,
    })
    expect(result.ok).toBe(true)
    expect(result.alpnProtocol).toBe('h2')
    expect(result.targetHost).toBe('api.cursor.test:443')
    expect(connectLog).toEqual([{ authority: 'api.cursor.test:443' }])
  })

  it('reports proxy rejection status without leaking credentials', async () => {
    rejectNextConnectStatus = 407
    const result = await testProxyConnection({
      targetUrl: 'https://api.cursor.test',
      proxyUrl: `http://bob:secretpass@127.0.0.1:${String(proxyPort)}`,
      timeoutMs: 5000,
      rejectUnauthorized: false,
    })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('PROXY_CONNECT_REJECTED')
    expect(result.errorMessage).toContain('407')
    expect(result.errorMessage).not.toContain('secretpass')
  })

  it('reports connection refusal when proxy port is closed', async () => {
    const probeServer = net.createServer()
    const closedAddr = await listenServer(probeServer)
    const closedPort = closedAddr.port
    await closeServer(probeServer)

    const result = await testProxyConnection({
      targetUrl: 'https://api.cursor.test',
      proxyUrl: `http://127.0.0.1:${String(closedPort)}`,
      timeoutMs: 3000,
    })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('ECONNREFUSED')
  })
})
