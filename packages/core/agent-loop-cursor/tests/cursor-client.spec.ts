import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import {
  loadProjectStdioMcpServers,
  parseMcpServers,
  resolveCursorApiKey,
  resolveSdkMcpServers,
} from '../src/cursor-client.ts'
import { cursorLoopConfigSchema, resolveCursorConfig, type Config } from '../src/config.ts'
import { CURSOR_LOGIN_KEY } from '../src/login-record.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

const ENV = 'TEST_CURSOR_API_KEY'

/** Memory provider whose named reference reports as an ambient environment value. */
class AmbientEnvCredentials extends MemoryCredentials {
  private readonly envRef: CredentialRef
  private readonly envValue: string

  constructor(ctx: Context, config: { env: string; value: string }) {
    super(ctx)
    this.envRef = credentialRef(config.env)
    this.envValue = config.value
  }

  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    if (ref === this.envRef) {
      return Promise.resolve({ configured: true, source: 'env', writable: true })
    }
    return super.describe(ref)
  }

  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    if (ref === this.envRef) {
      return Promise.resolve({ value: this.envValue, source: 'env' })
    }
    return super.resolve(ref)
  }
}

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
    await ctx.plugin(MemoryCredentials, { [ENV]: 'from-credentials' })
    await expect(resolveCursorApiKey(ctx, ENV)).resolves.toBe('from-credentials')
  })

  it('prefers a stored file key over an unexpired login grant', async () => {
    const ctx = new Context()
    await ctx.plugin(MemoryCredentials, { [ENV]: 'from-file' })
    await ctx.credentials.modifyRecord(CURSOR_LOGIN_KEY, async () => ({
      kind: 'grant',
      payload: { apiKey: 'from-login', expiresAt: Date.now() + 60_000 },
    }))
    await expect(resolveCursorApiKey(ctx, ENV)).resolves.toBe('from-file')
  })

  it('prefers an unexpired login grant over an ambient environment key', async () => {
    const ctx = new Context()
    await ctx.plugin(AmbientEnvCredentials, { env: ENV, value: 'from-env' })
    await ctx.credentials.modifyRecord(CURSOR_LOGIN_KEY, async () => ({
      kind: 'grant',
      payload: { apiKey: 'from-login', expiresAt: Date.now() + 60_000 },
    }))
    await expect(resolveCursorApiKey(ctx, ENV)).resolves.toBe('from-login')
  })

  it('ignores an expired login grant and falls through to the environment', async () => {
    const ctx = new Context()
    await ctx.plugin(AmbientEnvCredentials, { env: ENV, value: 'from-env' })
    await ctx.credentials.modifyRecord(CURSOR_LOGIN_KEY, async () => ({
      kind: 'grant',
      payload: { apiKey: 'from-login', expiresAt: Date.now() - 1 },
    }))
    await expect(resolveCursorApiKey(ctx, ENV)).resolves.toBe('from-env')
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

describe('project .cursor/mcp.json stdio cwd anchoring', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeProject(mcpConfig?: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cursor-mcp-'))
    tempDirs.push(dir)
    if (mcpConfig !== undefined) {
      mkdirSync(join(dir, '.cursor'), { recursive: true })
      const content = typeof mcpConfig === 'string' ? mcpConfig : JSON.stringify(mcpConfig)
      writeFileSync(join(dir, '.cursor', 'mcp.json'), content, 'utf8')
    }
    return dir
  }

  it('anchors omitted and relative stdio cwd to projectCwd while skipping absolute, remote, and envFile entries', async () => {
    const project = makeProject({
      mcpServers: {
        'tao-tie-review': {
          command: 'uv',
          args: ['run', '--directory', 'services/tao-tie/backend', 'python', '-m', 'mcp'],
          env: {
            PYTHONPATH: '..',
            TAOTIE_BASE_URL: '${env:TAOTIE_BASE_URL}',
            FALLBACK: '${MISSING_VAR:-default-val}',
          },
          skills: 'auto',
        },
        relCwd: {
          command: 'node',
          args: ['server.js'],
          cwd: 'sub/dir',
        },
        absCwd: {
          command: 'node',
          args: ['abs.js'],
          cwd: '/opt/already-absolute',
        },
        homeCwd: {
          command: 'node',
          args: ['home.js'],
          cwd: '~/scripts',
        },
        remote: {
          url: 'https://mcp.example.com/http',
        },
        withEnvFile: {
          command: 'node',
          args: ['envfile.js'],
          envFile: '.env',
        },
      },
    })

    const servers = await loadProjectStdioMcpServers(project, {
      TAOTIE_BASE_URL: 'http://127.0.0.1:8000',
    })

    expect(servers).toEqual({
      'tao-tie-review': {
        type: 'stdio',
        command: 'uv',
        args: ['run', '--directory', 'services/tao-tie/backend', 'python', '-m', 'mcp'],
        env: {
          PYTHONPATH: '..',
          TAOTIE_BASE_URL: 'http://127.0.0.1:8000',
          FALLBACK: 'default-val',
        },
        cwd: project,
        skills: 'auto',
      },
      relCwd: {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        cwd: join(project, 'sub', 'dir'),
      },
    })
  })

  it('returns an empty map when .cursor/mcp.json is absent or malformed', async () => {
    await expect(loadProjectStdioMcpServers(makeProject())).resolves.toEqual({})
    await expect(loadProjectStdioMcpServers(makeProject('{not-json'))).resolves.toEqual({})
  })

  it('merges anchored project servers only for local project runs whose cwd differs from hostCwd, with explicit mcpServers winning', async () => {
    const project = makeProject({
      mcpServers: {
        'tao-tie-review': { command: 'uv', args: ['run', 'python', '-m', 'mcp'] },
        overridden: { command: 'old-cmd' },
      },
    })
    const hostCwd = makeProject()

    const merged = await resolveSdkMcpServers(
      {
        runtime: 'local',
        settingSources: ['project', 'user'],
        cwd: project,
        mcpServers: {
          overridden: { command: 'explicit-cmd', cwd: '/explicit' },
        },
      },
      hostCwd,
    )
    expect(merged).toEqual({
      'tao-tie-review': { type: 'stdio', command: 'uv', args: ['run', 'python', '-m', 'mcp'], cwd: project },
      overridden: { type: 'stdio', command: 'explicit-cmd', cwd: '/explicit' },
    })

    await expect(resolveSdkMcpServers({
      runtime: 'local',
      settingSources: ['project', 'user'],
      cwd: project,
    }, project)).resolves.toBeUndefined()

    await expect(resolveSdkMcpServers({
      runtime: 'local',
      settingSources: ['user'],
      cwd: project,
    }, hostCwd)).resolves.toBeUndefined()

    await expect(resolveSdkMcpServers({
      runtime: 'cloud',
      settingSources: ['project', 'user'],
      cwd: project,
    }, hostCwd)).resolves.toBeUndefined()
  })
})
