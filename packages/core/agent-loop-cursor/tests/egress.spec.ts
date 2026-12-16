import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { DIRECT_POLICY, installProxyPolicy, resolveProxyPolicyFromConfig } from '@deepseek-ai/dsh-http-proxy'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as ModelCatalog from '../src/model-catalog.ts'

let proxy: Server
let proxyUrl: string
let observed: string[] = []

function listen(server: Server): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => { resolve() }) })
}

beforeAll(async () => {
  proxy = createServer((req, res) => {
    observed.push(`${req.method ?? 'GET'} ${req.url ?? ''}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  proxy.on('connect', (req, socket) => {
    observed.push(`CONNECT ${req.url ?? ''}`)
    socket.end()
  })
  const addr = await listen(proxy)
  proxyUrl = `http://127.0.0.1:${String(addr.port)}`
})

afterAll(async () => {
  await close(proxy)
})

afterEach(() => {
  observed = []
})

describe('agent-loop-cursor proxy egress integration', () => {
  it('invalidates the model catalog discovery cache when the outbound proxy policy changes', async () => {
    const previousKey = process.env.CURSOR_API_KEY
    process.env.CURSOR_API_KEY = 'key_test_proxy_refresh'
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      let callCount = 0
      const listModels = vi.fn(async () => {
        callCount += 1
        return callCount === 1
          ? [{ id: 'composer-2.5-before', displayName: 'Composer 2.5 Before' }]
          : [{ id: 'composer-2.5-after', displayName: 'Composer 2.5 After' }]
      })
      ctx.provide(ModelCatalog.CURSOR_MODEL_DISCOVERY_KEY, { listModels })
      await ctx.plugin(ModelCatalog, {
        provider: 'cursor-sdk',
        displayName: 'Cursor SDK',
        apiKeyEnv: 'CURSOR_API_KEY',
        dynamicDiscovery: true,
        discoveryCacheTtlMs: 300_000,
        models: [{ id: 'composer-2.5', name: 'Composer 2.5', contextWindow: 200_000 }],
      })

      const before = await ctx.llm.listModels('cursor-sdk')
      expect(before.map(model => model.id)).toEqual(['composer-2.5-before'])
      expect(listModels).toHaveBeenCalledTimes(1)

      const { policy } = resolveProxyPolicyFromConfig(
        { mode: 'custom', proxyUrl },
        { get: () => undefined },
      )
      const disposeProxy = await installProxyPolicy(policy)
      try {
        const after = await ctx.llm.listModels('cursor-sdk')
        expect(after.map(model => model.id)).toEqual(['composer-2.5-after'])
        expect(listModels).toHaveBeenCalledTimes(2)
      } finally {
        await disposeProxy()
      }
    } finally {
      await ctx.fiber.dispose()
      if (previousKey === undefined) delete process.env.CURSOR_API_KEY
      else process.env.CURSOR_API_KEY = previousKey
    }
  })

  it('routes Cursor outbound API endpoints through the active proxy and stops when direct is installed', async () => {
    const { policy } = resolveProxyPolicyFromConfig(
      { mode: 'custom', proxyUrl },
      { get: () => undefined },
    )
    const disposeProxy = await installProxyPolicy(policy)
    try {
      await expect(fetch('https://api2.cursor.sh/auth/exchange_user_api_key', {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
      })).rejects.toThrow()
      expect(observed).toContain('CONNECT api2.cursor.sh:443')

      observed = []
      const disposeDirect = await installProxyPolicy(DIRECT_POLICY)
      try {
        await expect(fetch('https://refused-cursor-direct.invalid/', {
          signal: AbortSignal.timeout(1500),
        })).rejects.toThrow()
        expect(observed).toEqual([])
      } finally {
        await disposeDirect()
      }
    } finally {
      await disposeProxy()
    }
  })
})
