/**
 * Standalone stdio JSON-RPC 2.0 proxy worker for local MCP servers.
 * Intercepts `tools/call` image blocks, compresses them with `sharp`, and
 * refuses over-budget images with model-actionable guidance before they reach
 * `@cursor/sdk`.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/mcp-image-proxy-worker
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  McpImageWindowLedger,
  transformMcpToolCallResult,
  type McpImageCompressionPolicy,
} from './mcp-image-compress.ts'

/** Environment variable carrying the JSON-encoded {@link ProxyWorkerConfig}. */
const CONFIG_ENV = 'DSH_MCP_IMAGE_PROXY_CONFIG'
/** Upper bound on tracked in-flight `tools/call` request ids to prevent unbounded growth. */
const MAX_TRACKED_CALLS = 1_024
/** Graceful child shutdown window before escalating to SIGKILL. */
const CHILD_KILL_GRACE_MS = 2_000

/** Serialized worker startup configuration passed through {@link CONFIG_ENV}. */
export interface ProxyWorkerConfig {
  /** Logical MCP server name for diagnostics. */
  readonly serverName: string
  /** Underlying stdio MCP executable. */
  readonly command: string
  /** Arguments forwarded to the underlying MCP server. */
  readonly args: readonly string[]
  /** Optional working directory for the child MCP process. */
  readonly cwd?: string
  /** Optional explicit environment overrides for the child MCP process. */
  readonly env?: Readonly<Record<string, string>>
  /** Active image compression and inline-budget policy. */
  readonly policy: McpImageCompressionPolicy
}

/** Narrow a value to a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate one untrusted policy record parsed from the worker bootstrap env. */
function parsePolicy(raw: unknown): McpImageCompressionPolicy | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.enabled !== 'boolean') return undefined
  if (typeof raw.maxDimension !== 'number' || typeof raw.targetBytes !== 'number' || typeof raw.maxBytes !== 'number') {
    return undefined
  }
  if (typeof raw.maxWindowBytes !== 'number' || typeof raw.maxWindowImages !== 'number' || typeof raw.windowMs !== 'number') {
    return undefined
  }
  if (!Array.isArray(raw.qualities) || !raw.qualities.every(item => typeof item === 'number')) return undefined
  if (!Array.isArray(raw.excludeServers) || !raw.excludeServers.every(item => typeof item === 'string')) return undefined
  return {
    enabled: raw.enabled,
    maxDimension: raw.maxDimension,
    targetBytes: raw.targetBytes,
    maxBytes: raw.maxBytes,
    maxWindowBytes: raw.maxWindowBytes,
    maxWindowImages: raw.maxWindowImages,
    windowMs: raw.windowMs,
    qualities: raw.qualities,
    excludeServers: raw.excludeServers,
  }
}

/** Validate and parse the serialized worker configuration from the environment. */
function parseWorkerConfig(raw: string | undefined): ProxyWorkerConfig | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_invalidJson: unknown) {
    // Malformed bootstrap config prevents safe startup; caller exits non-zero.
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (typeof parsed.serverName !== 'string' || typeof parsed.command !== 'string') return undefined
  if (!Array.isArray(parsed.args) || !parsed.args.every(item => typeof item === 'string')) return undefined
  const policy = parsePolicy(parsed.policy)
  if (policy === undefined) return undefined
  const cwd = typeof parsed.cwd === 'string' ? parsed.cwd : undefined
  let env: Record<string, string> | undefined
  if (isRecord(parsed.env)) {
    const entries = Object.entries(parsed.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    if (entries.length > 0) env = Object.fromEntries(entries)
  }
  return {
    serverName: parsed.serverName,
    command: parsed.command,
    args: parsed.args,
    ...cwd === undefined ? {} : { cwd },
    ...env === undefined ? {} : { env },
    policy,
  }
}

/** Extract a JSON-RPC request key when the frame is a `tools/call` invocation. */
function extractToolsCallTracking(line: string): { readonly key: string; readonly toolName: string } | undefined {
  if (!line.includes('tools/call')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (_nonJsonFrame: unknown) {
    // Pass unparseable client lines straight to the upstream server without tracking.
    return undefined
  }
  if (!isRecord(parsed) || parsed.method !== 'tools/call') return undefined
  const id = parsed.id
  if (typeof id !== 'string' && typeof id !== 'number') return undefined
  const params = isRecord(parsed.params) ? parsed.params : undefined
  const toolName = typeof params?.name === 'string' && params.name.length > 0 ? params.name : 'unknown'
  return { key: `${typeof id}:${String(id)}`, toolName }
}

/** Transform one stdout JSON-RPC line from the child MCP server when it carries tool images. */
async function processChildStdoutLine(
  line: string,
  serverName: string,
  policy: McpImageCompressionPolicy,
  ledger: McpImageWindowLedger,
  pendingCalls: Map<string, string>,
): Promise<string> {
  if (!line.includes('"image"') && !line.includes('"id"')) return line
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (_nonJsonOutput: unknown) {
    // Preserve non-JSON lines verbatim so upstream protocol diagnostics are never lost.
    return line
  }
  if (!isRecord(parsed)) return line
  const id = parsed.id
  const key = typeof id === 'string' || typeof id === 'number' ? `${typeof id}:${String(id)}` : undefined
  const toolName = key === undefined ? undefined : pendingCalls.get(key)
  if (key !== undefined && toolName !== undefined) {
    pendingCalls.delete(key)
  }
  if (!line.includes('"image"') || parsed.result === undefined) return line
  const transformed = await transformMcpToolCallResult(
    parsed.result,
    { serverName, toolName: toolName ?? 'mcp-tool' },
    policy,
    ledger,
  )
  if (!transformed.changed) return line
  return JSON.stringify({ ...parsed, result: transformed.result })
}

/** Launch the stdio proxy loop bridging `process.stdin`/`stdout` with the configured child MCP server. */
function runWorker(): void {
  const config = parseWorkerConfig(process.env[CONFIG_ENV])
  if (config === undefined) {
    process.stderr.write(`mcp-image-proxy-worker: missing or invalid ${CONFIG_ENV}\n`)
    process.exit(1)
    return
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...config.env }
  Reflect.deleteProperty(childEnv, CONFIG_ENV)

  const child = spawn(config.command, [...config.args], {
    cwd: config.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  const ledger = new McpImageWindowLedger()
  const pendingCalls = new Map<string, string>()
  let stdoutChain: Promise<void> = Promise.resolve()
  let terminating = false

  const terminateChild = (signal: NodeJS.Signals): void => {
    if (terminating) return
    terminating = true
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill(signal)
    } catch (_alreadyExited: unknown) {
      // Child exited concurrently before signal delivery.
      return
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch (_forceKillExited: unknown) {
          // Child exited while the grace timer elapsed.
        }
      }
    }, CHILD_KILL_GRACE_MS)
    timer.unref()
  }

  process.on('SIGINT', () => { terminateChild('SIGINT') })
  process.on('SIGTERM', () => { terminateChild('SIGTERM') })

  child.on('error', (error: Error) => {
    process.stderr.write(`mcp-image-proxy-worker: failed to spawn "${config.command}": ${error.message}\n`)
    process.exit(1)
  })

  const stdinReader = createInterface({ input: process.stdin, crlfDelay: Infinity })
  stdinReader.on('line', (line: string) => {
    const tracked = extractToolsCallTracking(line)
    if (tracked !== undefined) {
      if (pendingCalls.size >= MAX_TRACKED_CALLS) {
        const oldestKey = pendingCalls.keys().next().value
        if (oldestKey !== undefined) pendingCalls.delete(oldestKey)
      }
      pendingCalls.set(tracked.key, tracked.toolName)
    }
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${line}\n`)
    }
  })
  let stdinClosed = false
  stdinReader.on('close', () => {
    stdinClosed = true
    if (!child.stdin.destroyed) child.stdin.end()
    const eofTimer = setTimeout(() => { terminateChild('SIGTERM') }, 500)
    eofTimer.unref()
  })

  const stdoutReader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  stdoutReader.on('line', (line: string) => {
    stdoutChain = stdoutChain.then(async () => {
      const output = await processChildStdoutLine(
        line,
        config.serverName,
        config.policy,
        ledger,
        pendingCalls,
      )
      process.stdout.write(`${output}\n`)
    }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`mcp-image-proxy-worker: response transform error: ${message}\n`)
      process.stdout.write(`${line}\n`)
    })
  })

  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    void stdoutChain.finally(() => {
      if (stdinClosed) {
        process.exit(0)
      } else if (signal !== null) {
        process.exit(1)
      } else {
        process.exit(code ?? 0)
      }
    })
  })
}

runWorker()
