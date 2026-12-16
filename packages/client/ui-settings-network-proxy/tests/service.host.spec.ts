import { createSign, generateKeyPairSync } from 'node:crypto'
import * as http from 'node:http'
import * as http2 from 'node:http2'
import net, { type AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { describeActiveProxy } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import NetworkProxyService from '../src/index.ts'
import type { NetworkProxyMode } from '../src/types.ts'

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
  const algId = derSequence([derOid('1.2.840.10045.4.3.2')])
  const now = new Date()
  const tbs = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))),
    derInteger(Buffer.from([0x01])),
    algId,
    derName(commonName),
    derSequence([
      derGeneralizedTime(new Date(now.getTime() - 60_000)),
      derGeneralizedTime(new Date(now.getTime() + 86_400_000)),
    ]),
    derName(commonName),
    spki,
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

let proxyServer: http.Server
let proxyUrl: string
let secureServer: http2.Http2SecureServer
let securePort: number
let seenConnects: string[] = []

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
  const { cert, key } = generateSelfSignedCert('probe.cursor.test')
  secureServer = http2.createSecureServer({ key, cert, allowHTTP1: true }, (_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  securePort = (await listenServer(secureServer)).port

  proxyServer = http.createServer((req, res) => {
    res.writeHead(200)
    res.end(`proxied:${req.url ?? ''}`)
  })
  proxyServer.on('connect', (req, clientSocket, head) => {
    seenConnects.push(req.url ?? '')
    const upstream = net.connect(securePort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => { clientSocket.destroy() })
    clientSocket.on('error', () => { upstream.destroy() })
  })
  const addr = await listenServer(proxyServer)
  proxyUrl = `http://127.0.0.1:${String(addr.port)}`
})

afterAll(async () => {
  await Promise.all([closeServer(proxyServer), closeServer(secureServer)])
})

afterEach(() => {
  seenConnects = []
})

function makeLaunchEnv(values: Record<string, string>) {
  return {
    get(name: string) {
      return name in values ? { value: values[name] as string, source: 'process' as const } : undefined
    },
    keys: () => Object.keys(values),
  }
}

describe('NetworkProxyService (Host)', () => {
  it('installs custom proxy, redacts credentials in status, and restores on disposal', async () => {
    const ctx = new Context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, makeLaunchEnv({}) as never)
    const credentialedProxy = proxyUrl.replace('http://', 'http://alice:topsecret@')

    await ctx.plugin(NetworkProxyService, {
      mode: 'custom' as NetworkProxyMode,
      proxyUrl: credentialedProxy,
      noProxy: 'internal.local',
      probeUrl: 'https://api2.cursor.sh',
      probeTimeoutMs: 5000,
    })

    try {
      const status = ctx.networkProxy.status()
      expect(status.mode).toBe('custom')
      expect(status.activeSource).toBe('config')
      expect(status.effectiveHttpsProxy).toBe(proxyUrl)
      expect(status.effectiveHttpsProxy).not.toContain('topsecret')
      expect(status.effectiveNoProxy).toContain('internal.local')
      expect(status.effectiveNoProxy).toContain('localhost')
      expect(status.probeUrl).toBe('https://api2.cursor.sh')

      const res = await fetch('http://external.test/hello')
      expect(await res.text()).toBe('proxied:http://external.test/hello')
    } finally {
      await ctx.fiber.dispose()
    }

    expect(describeActiveProxy()).toEqual({ source: 'none', noProxy: '' })
  })

  it('rejects SOCKS proxy URLs in test() without mutating active routing', async () => {
    const ctx = new Context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, makeLaunchEnv({}) as never)
    await ctx.plugin(NetworkProxyService, {
      mode: 'env' as NetworkProxyMode,
      proxyUrl: '',
      noProxy: '',
      probeUrl: 'https://api2.cursor.sh',
      probeTimeoutMs: 5000,
    })
    try {
      const result = await ctx.networkProxy.test({
        mode: 'custom',
        proxyUrl: 'socks5://127.0.0.1:7897',
      })
      expect(result.ok).toBe(false)
      expect(result.errorCode).toBe('UNSUPPORTED_SOCKS_PROXY')
      expect(describeActiveProxy().source).toBe('none')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hot-switches between custom and direct on loader/volatile-update', async () => {
    const ctx = new Context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, makeLaunchEnv({}) as never)
    let modeValue: NetworkProxyMode = 'custom'
    let urlValue = proxyUrl
    const noProxyValue = ''
    class HarnessProxyService extends NetworkProxyService {
      static override Config = undefined as never
      emitVolatileUpdate(paths: readonly (readonly string[])[]): void {
        this.ctx.emit('loader/volatile-update', paths)
      }
    }
    await ctx.plugin(HarnessProxyService, {
      mode: { get: () => modeValue },
      proxyUrl: { get: () => urlValue },
      noProxy: { get: () => noProxyValue },
      probeUrl: 'https://api2.cursor.sh',
      probeTimeoutMs: 5000,
    })
    try {
      expect(describeActiveProxy().source).toBe('config')
      const harness = ctx.networkProxy as HarnessProxyService

      modeValue = 'direct'
      harness.emitVolatileUpdate([['mode']])
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(describeActiveProxy().source).toBe('none')

      modeValue = 'custom'
      urlValue = proxyUrl
      harness.emitVolatileUpdate([['mode'], ['proxyUrl']])
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(describeActiveProxy().source).toBe('config')
      expect(describeActiveProxy().httpsProxy).toBe(proxyUrl)
    } finally {
      await ctx.fiber.dispose()
    }
    expect(describeActiveProxy().source).toBe('none')
  })
})
