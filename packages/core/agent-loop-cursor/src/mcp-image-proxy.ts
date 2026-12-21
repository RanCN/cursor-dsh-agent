/**
 * Stdio MCP server wrapping for image compression: resolves the proxy worker
 * entry across source and built planes and rewrites local stdio `McpServerConfig`
 * entries so image blocks are compressed and budget-checked before reaching
 * `@cursor/sdk`.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/mcp-image-proxy
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServerConfig } from '@cursor/sdk'
import type { McpImageCompressionPolicy } from './mcp-image-compress.ts'

/** Environment variable used to pass serialized server and policy config to the proxy worker. */
export const MCP_IMAGE_PROXY_CONFIG_ENV = 'DSH_MCP_IMAGE_PROXY_CONFIG'

/**
 * Resolve the executable worker script matching the current runtime plane
 * (source `.ts` under Node 24 / tsx, or compiled `lib/types/*.js` under built
 * `lib/index.js`).
 *
 * @param moduleUrl - `import.meta.url` of the calling module.
 * @returns absolute filesystem path to the proxy worker script.
 */
export function resolveProxyWorkerEntry(moduleUrl: string = import.meta.url): string {
  const selfPath = fileURLToPath(moduleUrl)
  const dir = dirname(selfPath)
  const candidates = selfPath.endsWith('.ts')
    ? [
      join(dir, 'mcp-image-proxy-worker.ts'),
      join(dir, '..', 'lib', 'types', 'mcp-image-proxy-worker.js'),
    ]
    : [
      join(dir, 'types', 'mcp-image-proxy-worker.js'),
      join(dir, 'mcp-image-proxy-worker.js'),
      join(dir, '..', 'src', 'mcp-image-proxy-worker.ts'),
    ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] as string
}

/** Narrow a server config to the local `stdio` transport variant. */
function isStdioMcpServer(server: McpServerConfig): server is Extract<McpServerConfig, { command: string }> {
  return 'command' in server
}

/**
 * Wrap one local `stdio` MCP server config with the image-compressing stdio
 * proxy when enabled and not excluded. Non-stdio (`http`/`sse`) servers and
 * already wrapped entries pass through unchanged.
 *
 * @param serverName - server key in the MCP server map.
 * @param server - validated `@cursor/sdk` MCP server config.
 * @param policy - resolved compression and inline-budget policy.
 * @param workerEntry - optional override for the worker script path.
 * @returns wrapped stdio config or the original entry unchanged.
 */
export function wrapStdioMcpServerForImageCompression(
  serverName: string,
  server: McpServerConfig,
  policy: McpImageCompressionPolicy,
  workerEntry?: string,
): McpServerConfig {
  if (!policy.enabled) return server
  if (policy.excludeServers.includes(serverName)) return server
  if (!isStdioMcpServer(server)) return server
  if (server.env?.[MCP_IMAGE_PROXY_CONFIG_ENV] !== undefined) return server

  const entryPath = workerEntry ?? resolveProxyWorkerEntry()
  const payload = JSON.stringify({
    serverName,
    command: server.command,
    args: server.args ?? [],
    ...server.cwd === undefined ? {} : { cwd: server.cwd },
    ...server.env === undefined ? {} : { env: server.env },
    policy,
  })

  return {
    type: 'stdio',
    command: process.execPath,
    args: [entryPath],
    ...server.cwd === undefined ? {} : { cwd: server.cwd },
    ...server.skills === undefined ? {} : { skills: server.skills },
    env: {
      [MCP_IMAGE_PROXY_CONFIG_ENV]: payload,
    },
  }
}

/**
 * Apply {@link wrapStdioMcpServerForImageCompression} across a resolved MCP
 * server map, preserving remote servers and excluded servers verbatim.
 *
 * @param servers - merged MCP server definitions keyed by server name.
 * @param policy - resolved compression and inline-budget policy.
 * @param workerEntry - optional override for the worker script path.
 * @returns a new server map with eligible stdio servers wrapped.
 */
export function wrapMcpServersForImageCompression(
  servers: Readonly<Record<string, McpServerConfig>>,
  policy: McpImageCompressionPolicy,
  workerEntry?: string,
): Record<string, McpServerConfig> {
  if (!policy.enabled) return { ...servers }
  const entryPath = workerEntry ?? resolveProxyWorkerEntry()
  const wrapped: Record<string, McpServerConfig> = {}
  for (const [name, server] of Object.entries(servers)) {
    wrapped[name] = wrapStdioMcpServerForImageCompression(name, server, policy, entryPath)
  }
  return wrapped
}
