import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import {
  McpImageWindowLedger,
  compressMcpImageBlock,
  sharpMcpImageEncoder,
  transformMcpToolCallResult,
  type McpImageCompressionPolicy,
  type McpImageEncoder,
  type McpImageSpillWriter,
} from '../src/mcp-image-compress.ts'
import {
  MCP_IMAGE_PROXY_CONFIG_ENV,
  resolveProxyWorkerEntry,
  wrapMcpServersForImageCompression,
} from '../src/mcp-image-proxy.ts'
import { resolveSdkMcpServers } from '../src/cursor-client.ts'

function basePolicy(overrides: Partial<McpImageCompressionPolicy> = {}): McpImageCompressionPolicy {
  return {
    enabled: true,
    maxDimension: 1024,
    targetBytes: 100_000,
    maxBytes: 150_000,
    maxWindowBytes: 400_000,
    maxWindowImages: 6,
    windowMs: 600_000,
    qualities: [80, 65, 50],
    excludeServers: [],
    ...overrides,
  }
}

/** Synthesize a deterministic high-detail PNG larger than 150 KB to mirror a complex browser screenshot. */
async function makeComplexPng(width: number, height: number, withTransparency = false): Promise<Buffer> {
  const channels = withTransparency ? 4 : 3
  const raw = Buffer.alloc(width * height * channels)
  let seed = 0x12345678
  for (let i = 0; i < raw.length; i += channels) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    raw[i] = (seed >>> 24) & 0xff
    raw[i + 1] = ((seed >>> 16) + (i & 0xff)) & 0xff
    raw[i + 2] = (seed >>> 8) & 0xff
    if (withTransparency) {
      raw[i + 3] = ((i / channels) % 17 === 0) ? 128 : 255
    }
  }
  return sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 0 }).toBuffer()
}

describe('MCP image compression and dual inline-budget guards', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-img-test-'))
    tempDirs.push(dir)
    return dir
  }

  it('compresses a large opaque PNG screenshot into a bounded JPEG within maxDimension and targetBytes', async () => {
    const png = await makeComplexPng(1200, 1400, false)
    expect(png.byteLength).toBeGreaterThan(200_000)

    const ledger = new McpImageWindowLedger()
    const policy = basePolicy({ maxDimension: 1024, targetBytes: 120_000, maxBytes: 180_000 })
    const result = await compressMcpImageBlock(
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      { serverName: 'chrome-devtools', toolName: 'take_screenshot' },
      policy,
      ledger,
      { encoder: sharpMcpImageEncoder },
    )

    expect(result.action).toBe('compressed')
    if (result.action !== 'compressed') return
    expect(result.block.mimeType).toBe('image/jpeg')
    expect(result.finalBytes).toBeLessThan(result.originalBytes)
    expect(result.finalBytes).toBeLessThanOrEqual(policy.maxBytes)

    const meta = await sharp(Buffer.from(result.block.data, 'base64')).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1024)
  })

  it('preserves real alpha transparency by encoding as WebP', async () => {
    const png = await makeComplexPng(320, 320, true)
    const ledger = new McpImageWindowLedger()
    const result = await compressMcpImageBlock(
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      { serverName: 'chrome-devtools', toolName: 'take_screenshot' },
      basePolicy(),
      ledger,
      { encoder: sharpMcpImageEncoder },
    )
    expect(result.action).toBe('compressed')
    if (result.action !== 'compressed') return
    expect(result.block.mimeType).toBe('image/webp')
  })

  it('spills and rejects an image that still exceeds maxBytes after compression, marking the MCP result as isError', async () => {
    const spillDir = makeTempDir()
    const spillWriter: McpImageSpillWriter = {
      async write(data, mimeType) {
        const out = join(spillDir, mimeType === 'image/jpeg' ? 'oversize.jpg' : 'oversize.png')
        writeFileSync(out, data)
        return out
      },
    }
    const stubEncoder: McpImageEncoder = {
      async compress() {
        return { data: new Uint8Array(210_000), mimeType: 'image/jpeg' }
      },
    }
    const ledger = new McpImageWindowLedger()
    const transformed = await transformMcpToolCallResult(
      {
        content: [
          { type: 'text', text: 'Took a screenshot of the current page.' },
          { type: 'image', data: Buffer.alloc(300_000, 1).toString('base64'), mimeType: 'image/png' },
        ],
      },
      { serverName: 'chrome-devtools', toolName: 'take_screenshot' },
      basePolicy({ maxBytes: 150_000 }),
      ledger,
      { encoder: stubEncoder, spillWriter },
    )

    expect(transformed.changed).toBe(true)
    expect(transformed.rejectedCount).toBe(1)
    const res = transformed.result as { isError?: boolean; content: Array<{ type: string; text?: string }> }
    expect(res.isError).toBe(true)
    expect(res.content).toHaveLength(2)
    expect(res.content[1]?.type).toBe('text')
    expect(res.content[1]?.text).toContain('MCP image rejected')
    expect(res.content[1]?.text).toContain('NOT feasible')
    expect(res.content[1]?.text).toContain(join(spillDir, 'oversize.jpg'))
    expect(existsSync(join(spillDir, 'oversize.jpg'))).toBe(true)
    expect(readFileSync(join(spillDir, 'oversize.jpg')).byteLength).toBe(210_000)
  })

  it('enforces the sliding-window cumulative byte and image count ceiling and resets after windowMs', async () => {
    let clock = 1_000
    const ledger = new McpImageWindowLedger()
    const policy = basePolicy({
      targetBytes: 80_000,
      maxBytes: 100_000,
      maxWindowBytes: 150_000,
      maxWindowImages: 2,
      windowMs: 10_000,
    })
    const stubEncoder: McpImageEncoder = {
      async compress() {
        return { data: new Uint8Array(60_000), mimeType: 'image/jpeg' }
      },
    }
    const spillWriter: McpImageSpillWriter = {
      async write() { return '/tmp/spilled.jpg' },
    }
    const block = { type: 'image' as const, data: Buffer.alloc(90_000, 7).toString('base64'), mimeType: 'image/png' }
    const ctx = { serverName: 'chrome-devtools', toolName: 'take_screenshot' }

    const first = await compressMcpImageBlock(block, ctx, policy, ledger, { encoder: stubEncoder, spillWriter, now: () => clock })
    const second = await compressMcpImageBlock(block, ctx, policy, ledger, { encoder: stubEncoder, spillWriter, now: () => clock })
    const third = await compressMcpImageBlock(block, ctx, policy, ledger, { encoder: stubEncoder, spillWriter, now: () => clock })

    expect(first.action).toBe('compressed')
    expect(second.action).toBe('compressed')
    expect(third.action).toBe('rejected')
    if (third.action === 'rejected') {
      expect(third.reason).toBe('window-budget-limit')
    }

    // Advance beyond the sliding window and confirm capacity is restored.
    clock += 11_000
    const fourth = await compressMcpImageBlock(block, ctx, policy, ledger, { encoder: stubEncoder, spillWriter, now: () => clock })
    expect(fourth.action).toBe('compressed')
  })

  it('wraps eligible local stdio MCP servers from user, project, and explicit configs while preserving remote and excluded entries', async () => {
    const home = makeTempDir()
    const project = makeTempDir()
    mkdirSync(join(home, '.cursor'), { recursive: true })
    mkdirSync(join(project, '.cursor'), { recursive: true })
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
        skipped: { command: 'node', args: ['skip.js'] },
      },
    }), 'utf8')
    writeFileSync(join(project, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        localTool: { command: 'node', args: ['proj.js'] },
      },
    }), 'utf8')

    const servers = await resolveSdkMcpServers(
      {
        runtime: 'local',
        settingSources: ['project', 'user'],
        cwd: project,
        mcpServers: {
          remoteDocs: { url: 'https://mcp.example.com/http' },
        },
        mcpImageCompression: basePolicy({ excludeServers: ['skipped'] }),
      },
      project,
      {},
      home,
    )

    expect(servers).toBeDefined()
    expect(servers?.remoteDocs).toEqual({ type: 'http', url: 'https://mcp.example.com/http' })
    expect(servers?.skipped).toMatchObject({ type: 'stdio', command: 'node', args: ['skip.js'] })

    const chrome = servers?.['chrome-devtools']
    expect(chrome).toBeDefined()
    expect(chrome && 'command' in chrome ? chrome.command : undefined).toBe(process.execPath)
    const chromeEnv = chrome && 'env' in chrome ? chrome.env?.[MCP_IMAGE_PROXY_CONFIG_ENV] : undefined
    expect(chromeEnv).toBeDefined()
    expect(JSON.parse(chromeEnv ?? '{}')).toMatchObject({
      serverName: 'chrome-devtools',
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest'],
    })

    const localTool = servers?.localTool
    expect(localTool && 'command' in localTool ? localTool.command : undefined).toBe(process.execPath)
  })

  it('proxies real stdio JSON-RPC frames, compressing PNG images and leaving text calls untouched', async () => {
    const workDir = makeTempDir()
    const png = await makeComplexPng(900, 900, false)
    const pngPath = join(workDir, 'sample.png')
    writeFileSync(pngPath, png)

    const mockServerScript = join(workDir, 'mock-mcp.mjs')
    writeFileSync(mockServerScript, `
      import { readFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const pngBase64 = readFileSync(${JSON.stringify(pngPath)}).toString('base64');
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.method === 'tools/call' && req.params?.name === 'take_screenshot') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [
                { type: 'text', text: 'Took a screenshot.' },
                { type: 'image', data: pngBase64, mimeType: 'image/png' },
              ],
            },
          }) + '\\n');
          return;
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: 'plain-ok' }] },
        }) + '\\n');
      });
    `, 'utf8')

    const wrapped = wrapMcpServersForImageCompression(
      { mock: { type: 'stdio', command: process.execPath, args: [mockServerScript] } },
      basePolicy({ maxDimension: 640, targetBytes: 80_000, maxBytes: 120_000 }),
      resolveProxyWorkerEntry(),
    ).mock
    expect(wrapped && 'command' in wrapped).toBe(true)
    if (!wrapped || !('command' in wrapped)) return

    const child = spawn(wrapped.command, wrapped.args ?? [], {
      env: { ...process.env, ...wrapped.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    try {
      const responses: Array<Record<string, unknown>> = []
      const done = Promise.withResolvers<undefined>()
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on('line', (line) => {
        responses.push(JSON.parse(line) as Record<string, unknown>)
        if (responses.length === 2) done.resolve(undefined)
      })

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping' } })}\n`)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'take_screenshot' } })}\n`)
      await done.promise

      expect(responses[0]).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'plain-ok' }] },
      })
      const imgResult = responses[1]?.result as { content: Array<{ type: string; mimeType?: string; data?: string }> }
      expect(imgResult.content[1]?.type).toBe('image')
      expect(imgResult.content[1]?.mimeType).toBe('image/jpeg')
      const outBytes = Buffer.from(imgResult.content[1]?.data ?? '', 'base64').byteLength
      expect(outBytes).toBeLessThan(png.byteLength)
      expect(outBytes).toBeLessThanOrEqual(120_000)

      const exited = new Promise<number | null>((resolve) => { child.once('close', resolve) })
      child.stdin.end()
      await expect(exited).resolves.toBe(0)
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM')
    }
  })
})
