import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { parseMcpServers, resolveCursorApiKey } from '../src/cursor-client.ts'
import { cursorLoopConfigSchema, resolveCursorConfig, type Config } from '../src/config.ts'

const ENV = 'TEST_CURSOR_API_KEY'

/** A complete loop configuration before per-test overrides. */
function baseConfig(): Config {
  return {
    provider: 'cursor-sdk',
    apiKeyEnv: ENV,
    defaultModel: 'composer-2.5',
    runtime: 'local',
    autoReview: false,
    settingSources: ['project', 'user'],
    cloudRepos: [],
    cloudAutoCreatePR: false,
    stallTimeoutMs: 0,
    modelSwitchPolicy: 'recreate',
    bootstrapHistoryMaxChars: 1_000,
  }
}

afterEach(() => { Reflect.deleteProperty(process.env, ENV) })

describe('Cursor API key resolution', () => {
  it('CC-01 prefers the mounted credentials service over the process environment', async () => {
    process.env[ENV] = 'from-env'
    const ctx = new Context()
    ctx.provide('credentials', {
      resolve: async (ref: unknown) => ref === credentialRef(ENV) ? { value: 'from-credentials' } : undefined,
    } as never)
    await expect(resolveCursorApiKey(ctx, ENV)).resolves.toBe('from-credentials')
  })

  it('CC-02 falls back to the process environment without a credentials service', async () => {
    process.env[ENV] = '  from-env  '
    await expect(resolveCursorApiKey(new Context(), ENV)).resolves.toBe('from-env')
  })

  it('CC-03 rejects a missing key with an actionable AUTH error', async () => {
    await expect(resolveCursorApiKey(new Context(), ENV)).rejects.toMatchObject({ code: 'AUTH' })
    await expect(resolveCursorApiKey(new Context(), ENV)).rejects.toThrow(ENV)
  })

  it('CC-03b rejects characters a Cursor key cannot contain', async () => {
    process.env[ENV] = 'bad key'
    await expect(resolveCursorApiKey(new Context(), ENV)).rejects.toMatchObject({ code: 'AUTH' })
  })
})

describe('Cursor configuration', () => {
  it('CC-04 accepts a no-repo cloud runtime matching @cursor/sdk', () => {
    const config = cursorLoopConfigSchema({ ...baseConfig(), runtime: 'cloud', cloudRepos: [] })
    expect(resolveCursorConfig(config).cloudRepos).toEqual([])
  })

  it('accepts a cloud runtime with a repository', () => {
    const config = cursorLoopConfigSchema({ ...baseConfig(), runtime: 'cloud', cloudRepos: [{ url: 'git@example.com:a/b.git' }] })
    expect(resolveCursorConfig(config).cloudRepos).toHaveLength(1)
  })

  it('rejects an invalid credential reference name', () => {
    const config = cursorLoopConfigSchema({ ...baseConfig(), apiKeyEnv: 'not a ref' })
    expect(() => resolveCursorConfig(config)).toThrow(/credential reference/)
  })

  it('materializes defaults', () => {
    const resolved = resolveCursorConfig(cursorLoopConfigSchema({ apiKeyEnv: ENV } as never))
    expect(resolved.provider).toBe('cursor-sdk')
    expect(resolved.defaultModel).toBe('composer-2.5')
    expect(resolved.runtime).toBe('local')
    expect(resolved.stallTimeoutMs).toBe(120_000)
  })
})

describe('parseMcpServers', () => {
  it('preserves explicit sse type, headers, auth, and skills on remote servers', () => {
    const parsed = parseMcpServers({
      docs: {
        type: 'sse',
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer token' },
        auth: { CLIENT_ID: 'cid', CLIENT_SECRET: 'csec', scopes: ['read'] },
        skills: 'auto',
      },
      api: {
        url: 'https://mcp.example.com/http',
      },
      localTool: {
        command: 'node',
        args: ['server.js'],
        env: { FOO: 'bar' },
        cwd: '/tmp',
        skills: 'approve',
      },
    })
    expect(parsed.docs).toEqual({
      type: 'sse',
      url: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer token' },
      auth: { CLIENT_ID: 'cid', CLIENT_SECRET: 'csec', scopes: ['read'] },
      skills: 'auto',
    })
    expect(parsed.api).toEqual({ type: 'http', url: 'https://mcp.example.com/http' })
    expect(parsed.localTool).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { FOO: 'bar' },
      cwd: '/tmp',
      skills: 'approve',
    })
  })

  it('rejects malformed server entries', () => {
    expect(() => parseMcpServers({ bad: 'not-an-object' })).toThrow(/must be an object/)
    expect(() => parseMcpServers({ empty: {} })).toThrow(/must declare a command or a url/)
  })
})
