/**
 * Pure MCP image compression, sliding-window byte budget tracking, and
 * over-budget refusal formatting. Uses only Node built-ins plus lazy `sharp`
 * loading so the stdio proxy worker runs under plain Node in both source and
 * built layouts.
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/mcp-image-compress
 */

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type sharp from 'sharp'
import type { Sharp } from 'sharp'

/** Policy governing MCP screenshot compression and dual inline-budget guards. */
export interface McpImageCompressionPolicy {
  /** Whether local stdio MCP image compression is active. */
  readonly enabled: boolean
  /** Maximum long-edge pixel dimension before downscaling. */
  readonly maxDimension: number
  /** Preferred encoded byte target; the quality ladder stops at the first fit. */
  readonly targetBytes: number
  /** Hard per-image byte ceiling; images still above this are spilled and rejected. */
  readonly maxBytes: number
  /** Hard cumulative inline image byte ceiling inside the sliding window. */
  readonly maxWindowBytes: number
  /** Hard cumulative inline image count inside the sliding window. */
  readonly maxWindowImages: number
  /** Sliding-window duration in milliseconds for cumulative inline image budgets. */
  readonly windowMs: number
  /** Ordered lossy quality ladder (highest to lowest, 1-100). */
  readonly qualities: readonly number[]
  /** Server names excluded from proxy wrapping. */
  readonly excludeServers: readonly string[]
}

/** One encoded image candidate produced by an image encoder. */
export interface EncodedMcpImage {
  /** Encoded raster bytes. */
  readonly data: Uint8Array
  /** Resulting MIME type (`image/jpeg` or `image/webp`). */
  readonly mimeType: 'image/jpeg' | 'image/webp'
  /** Encoded width in pixels, when known. */
  readonly width?: number
  /** Encoded height in pixels, when known. */
  readonly height?: number
}

/** Injectable encoder seam so compression tests run deterministically without real files. */
export interface McpImageEncoder {
  /**
   * Compress one decoded image buffer to fit the policy budget.
   * @param data - raw source image bytes.
   * @param mimeType - source MIME type declared by the MCP server.
   * @param policy - compression dimension, target, and quality ladder.
   * @returns the smallest acceptable encoded image, or the smallest attempt when over budget.
   */
  compress(
    data: Uint8Array,
    mimeType: string,
    policy: Pick<McpImageCompressionPolicy, 'maxDimension' | 'targetBytes' | 'maxBytes' | 'qualities'>,
  ): Promise<EncodedMcpImage>
}

/** Injectable spill writer seam for saving rejected over-budget images to disk. */
export interface McpImageSpillWriter {
  /**
   * Persist an over-budget image and return its file path.
   * @param data - image bytes to save.
   * @param mimeType - MIME type selecting the file extension.
   * @returns absolute path written to disk.
   */
  write(data: Uint8Array, mimeType: string): Promise<string>
}

/** Metadata identifying the MCP tool call whose result is being checked. */
export interface McpImageCallContext {
  /** Configured MCP server name. */
  readonly serverName: string
  /** MCP tool name invoked by the model. */
  readonly toolName: string
}

/** One MCP image content block from a `tools/call` response. */
export interface McpImageContentBlock {
  readonly type: 'image'
  readonly data: string
  readonly mimeType?: string
  readonly [key: string]: unknown
}

/** One MCP text content block. */
export interface McpTextContentBlock {
  readonly type: 'text'
  readonly text: string
}

/** Result of processing one MCP image content block. */
export type ProcessedMcpImageBlock =
  | {
    readonly action: 'passthrough' | 'compressed'
    readonly block: McpImageContentBlock
    readonly originalBytes: number
    readonly finalBytes: number
  }
  | {
    readonly action: 'rejected'
    readonly block: McpTextContentBlock
    readonly reason: 'single-image-limit' | 'window-budget-limit'
    readonly originalBytes: number
    readonly finalBytes: number
    readonly spillPath?: string
  }

/** Injectable clock and I/O collaborators for {@link compressMcpImageBlock}. */
export interface McpImageProcessDeps {
  /** Image encoder implementation; defaults to lazy `sharp`. */
  readonly encoder?: McpImageEncoder
  /** Disk spill writer; defaults to `os.tmpdir()/dsh-mcp-images`. */
  readonly spillWriter?: McpImageSpillWriter
  /** Current timestamp provider in epoch milliseconds. */
  readonly now?: () => number
}

const MIN_SECONDARY_DIMENSION = 512
const SECONDARY_SCALE_FACTOR = 0.75
const WEBP_EFFORT = 0

interface WindowEntry {
  readonly timestamp: number
  readonly bytes: number
}

/** Sliding-window ledger tracking recent inline image volume for one MCP server process. */
export class McpImageWindowLedger {
  private readonly entries: WindowEntry[] = []

  /**
   * Discard entries older than `windowMs`.
   * @param now - current epoch milliseconds.
   * @param windowMs - sliding-window span in milliseconds.
   */
  private prune(now: number, windowMs: number): void {
    const cutoff = now - windowMs
    while (this.entries.length > 0 && (this.entries[0]?.timestamp ?? 0) < cutoff) {
      this.entries.shift()
    }
  }

  /**
   * Current cumulative bytes inside the active window.
   * @param now - current epoch milliseconds.
   * @param windowMs - sliding-window span in milliseconds.
   * @returns total inline image bytes recorded in the window.
   */
  totalBytes(now: number, windowMs: number): number {
    this.prune(now, windowMs)
    let sum = 0
    for (const entry of this.entries) sum += entry.bytes
    return sum
  }

  /**
   * Current image count inside the active window.
   * @param now - current epoch milliseconds.
   * @param windowMs - sliding-window span in milliseconds.
   * @returns number of inline images recorded in the window.
   */
  count(now: number, windowMs: number): number {
    this.prune(now, windowMs)
    return this.entries.length
  }

  /**
   * Check whether admitting another inline image would exceed the window ceilings.
   * @param bytes - encoded byte length of the candidate image.
   * @param policy - window byte, count, and duration limits.
   * @param now - current epoch milliseconds.
   * @returns whether admitting the candidate would break either window ceiling.
   */
  wouldExceed(
    bytes: number,
    policy: Pick<McpImageCompressionPolicy, 'maxWindowBytes' | 'maxWindowImages' | 'windowMs'>,
    now: number,
  ): boolean {
    this.prune(now, policy.windowMs)
    if (policy.maxWindowImages > 0 && this.entries.length + 1 > policy.maxWindowImages) return true
    if (policy.maxWindowBytes > 0 && this.totalBytes(now, policy.windowMs) + bytes > policy.maxWindowBytes) return true
    return false
  }

  /**
   * Record one admitted inline image.
   * @param bytes - admitted byte length.
   * @param now - current epoch milliseconds.
   * @param windowMs - sliding-window span in milliseconds.
   */
  record(bytes: number, now: number, windowMs: number): void {
    this.prune(now, windowMs)
    this.entries.push({ timestamp: now, bytes })
  }
}

let cachedSharp: typeof sharp | undefined
let sharpLoadAttempted = false

/** Lazily load `sharp` from this module's resolution context. */
function loadSharp(): typeof sharp | undefined {
  if (sharpLoadAttempted) return cachedSharp
  sharpLoadAttempted = true
  try {
    const req = createRequire(import.meta.url)
    cachedSharp = req('sharp') as typeof sharp
  } catch (_sharpUnavailable: unknown) {
    // Environments without native sharp binaries fall back to byte-limit gating only.
    cachedSharp = undefined
  }
  return cachedSharp
}

/** Encode one resized `sharp` pipeline at the chosen codec and quality. */
async function encodeSharpVariant(
  pipeline: Sharp,
  mediaType: 'image/jpeg' | 'image/webp',
  quality: number,
): Promise<EncodedMcpImage> {
  const encoded = mediaType === 'image/webp'
    ? pipeline.webp({ quality, effort: WEBP_EFFORT })
    : pipeline.jpeg({ quality, mozjpeg: true })
  const { data, info } = await encoded.toBuffer({ resolveWithObject: true })
  return {
    data: new Uint8Array(data),
    mimeType: mediaType,
    width: info.width,
    height: info.height,
  }
}

/** Default `sharp`-backed encoder using JPEG for opaque images and WebP for transparent images. */
export const sharpMcpImageEncoder: McpImageEncoder = {
  async compress(data, _mimeType, policy) {
    const sharpFn = loadSharp()
    if (sharpFn === undefined) {
      return { data, mimeType: 'image/webp' }
    }
    const base = sharpFn(Buffer.from(data), { failOn: 'none' }).rotate()
    const metadata = await base.metadata()
    let useWebp = false
    if (metadata.hasAlpha) {
      try {
        const stats = await base.clone().stats()
        useWebp = !stats.isOpaque
      } catch (_statsUnavailable: unknown) {
        // When alpha opacity stats cannot be read, WebP safely preserves alpha.
        useWebp = true
      }
    }
    const mediaType: 'image/jpeg' | 'image/webp' = useWebp ? 'image/webp' : 'image/jpeg'
    const qualities = policy.qualities.length > 0 ? policy.qualities : [80, 65, 50]
    const lowestQuality = qualities.at(-1) ?? 50

    const runPass = async (maxDim: number, passQualities: readonly number[]): Promise<EncodedMcpImage> => {
      const sized = base.clone().resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      })
      let smallest: EncodedMcpImage | undefined
      for (const quality of passQualities) {
        const candidate = await encodeSharpVariant(sized.clone(), mediaType, quality)
        if (candidate.data.byteLength <= policy.targetBytes) return candidate
        if (smallest === undefined || candidate.data.byteLength < smallest.data.byteLength) {
          smallest = candidate
        }
      }
      // `passQualities` is guaranteed non-empty by the callers below.
      return smallest as EncodedMcpImage
    }

    let best = await runPass(policy.maxDimension, qualities)
    if (best.data.byteLength <= policy.maxBytes) return best

    // Secondary downscale steps when quality reduction alone still exceeds the hard ceiling.
    const secondaryDim = Math.max(MIN_SECONDARY_DIMENSION, Math.round(policy.maxDimension * SECONDARY_SCALE_FACTOR))
    if (secondaryDim < policy.maxDimension) {
      const scaled = await runPass(secondaryDim, [lowestQuality])
      if (scaled.data.byteLength < best.data.byteLength) best = scaled
      if (best.data.byteLength <= policy.maxBytes) return best
    }
    if (MIN_SECONDARY_DIMENSION < secondaryDim) {
      const compact = await runPass(MIN_SECONDARY_DIMENSION, [lowestQuality])
      if (compact.data.byteLength < best.data.byteLength) best = compact
    }
    return best
  },
}

/** Map an image MIME type to a safe filename extension for disk spills. */
function extensionForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
    default:
      return 'png'
  }
}

/** Default spill writer saving rejected over-budget images under the OS temp directory. */
export const tempDirMcpImageSpillWriter: McpImageSpillWriter = {
  async write(data, mimeType) {
    const dir = join(tmpdir(), 'dsh-mcp-images')
    await mkdir(dir, { recursive: true })
    const name = `mcp-img-${String(Date.now())}-${randomBytes(4).toString('hex')}.${extensionForMime(mimeType)}`
    const filePath = join(dir, name)
    await writeFile(filePath, data)
    return filePath
  },
}

/** Format bytes as a rounded kilobyte label for model-facing diagnostics. */
function kbLabel(bytes: number): string {
  return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
}

/** Build the model-facing refusal message when an inline image cannot fit the safety budget. */
function buildRejectionMessage(params: {
  readonly context: McpImageCallContext
  readonly reason: 'single-image-limit' | 'window-budget-limit'
  readonly originalBytes: number
  readonly finalBytes: number
  readonly policy: McpImageCompressionPolicy
  readonly windowBytes: number
  readonly windowImages: number
  readonly spillPath?: string
}): string {
  const { context, reason, originalBytes, finalBytes, policy, windowBytes, windowImages, spillPath } = params
  const location = spillPath === undefined
    ? 'Could not spill the image to disk.'
    : `Saved to ${spillPath}.`
  const detail = reason === 'single-image-limit'
    ? `image from "${context.serverName}/${context.toolName}" is still ${kbLabel(finalBytes)} after compression (original ${kbLabel(originalBytes)}; single-image inline limit is ${kbLabel(policy.maxBytes)})`
    : `admitting image from "${context.serverName}/${context.toolName}" (${kbLabel(finalBytes)}) would exceed the recent inline image budget (${kbLabel(windowBytes)} / ${String(windowImages)} images already sent in this window; limits are ${kbLabel(policy.maxWindowBytes)} and ${String(policy.maxWindowImages)} images)`
  return [
    `[MCP image rejected: ${detail}. ${location}`,
    'This inline screenshot is NOT feasible within the model context budget — do NOT retry the same inline screenshot.',
    'Instead: pass filePath to save to disk, capture a smaller element (uid/clip) or format="jpeg", or inspect page state with take_snapshot / evaluate_script.]',
  ].join(' ')
}

/** Whether a declared MIME type is already a lossy format suitable for small passthrough. */
function isLossyMime(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase()
  return normalized === 'image/jpeg' || normalized === 'image/jpg' || normalized === 'image/webp'
}

/**
 * Compress one MCP image content block and enforce both per-image and
 * sliding-window inline byte ceilings.
 *
 * @param block - raw MCP image content block carrying base64 data.
 * @param context - server and tool names for refusal diagnostics.
 * @param policy - compression parameters and hard inline ceilings.
 * @param ledger - per-process sliding-window inline byte ledger.
 * @param deps - optional encoder, spill writer, and clock overrides.
 * @returns either a passthrough/compressed image block or a refusal text block.
 */
export async function compressMcpImageBlock(
  block: McpImageContentBlock,
  context: McpImageCallContext,
  policy: McpImageCompressionPolicy,
  ledger: McpImageWindowLedger,
  deps: McpImageProcessDeps = {},
): Promise<ProcessedMcpImageBlock> {
  const rawBuffer = Buffer.from(block.data, 'base64')
  const originalBytes = rawBuffer.byteLength
  if (originalBytes === 0) {
    return { action: 'passthrough', block, originalBytes: 0, finalBytes: 0 }
  }
  const sourceMime = typeof block.mimeType === 'string' && block.mimeType.length > 0
    ? block.mimeType
    : 'image/png'
  const encoder = deps.encoder ?? sharpMcpImageEncoder
  const spillWriter = deps.spillWriter ?? tempDirMcpImageSpillWriter
  const now = (deps.now ?? Date.now)()

  let candidateBytes: Uint8Array = rawBuffer
  let candidateMime = sourceMime
  let compressed = false

  // Always compress non-lossy PNGs above a tiny threshold and any image over targetBytes.
  const shouldCompress = !isLossyMime(sourceMime) || originalBytes > policy.targetBytes
  if (shouldCompress) {
    try {
      const encoded = await encoder.compress(rawBuffer, sourceMime, policy)
      // Keep the compressed variant whenever it actually shrinks the payload or changes format within budget.
      if (encoded.data.byteLength < originalBytes || encoded.data.byteLength <= policy.maxBytes) {
        candidateBytes = encoded.data
        candidateMime = encoded.mimeType
        compressed = encoded.data.byteLength !== originalBytes || encoded.mimeType !== sourceMime
      }
    } catch (_encodeFailed: unknown) {
      // Fall back to enforcing hard byte budgets against the original bytes.
      candidateBytes = rawBuffer
      candidateMime = sourceMime
    }
  }

  const finalBytes = candidateBytes.byteLength
  const exceedsSingle = finalBytes > policy.maxBytes
  const exceedsWindow = !exceedsSingle && ledger.wouldExceed(finalBytes, policy, now)
  if (exceedsSingle || exceedsWindow) {
    const reason = exceedsSingle ? 'single-image-limit' : 'window-budget-limit'
    let spillPath: string | undefined
    try {
      spillPath = await spillWriter.write(candidateBytes, candidateMime)
    } catch (_spillFailed: unknown) {
      // Refusal still protects the model context even when temp storage is unwritable.
      spillPath = undefined
    }
    const text = buildRejectionMessage({
      context,
      reason,
      originalBytes,
      finalBytes,
      policy,
      windowBytes: ledger.totalBytes(now, policy.windowMs),
      windowImages: ledger.count(now, policy.windowMs),
      ...spillPath === undefined ? {} : { spillPath },
    })
    return {
      action: 'rejected',
      block: { type: 'text', text },
      reason,
      originalBytes,
      finalBytes,
      ...spillPath === undefined ? {} : { spillPath },
    }
  }

  ledger.record(finalBytes, now, policy.windowMs)
  if (!compressed) {
    return { action: 'passthrough', block, originalBytes, finalBytes }
  }
  return {
    action: 'compressed',
    block: {
      ...block,
      type: 'image',
      data: Buffer.from(candidateBytes).toString('base64'),
      mimeType: candidateMime,
    },
    originalBytes,
    finalBytes,
  }
}

/** Narrow one untrusted JSON value to a plain record. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrow one MCP content entry to an image block carrying base64 text. */
function isMcpImageBlock(value: unknown): value is McpImageContentBlock {
  return isPlainObject(value) && value.type === 'image' && typeof value.data === 'string'
}

/**
 * Transform an MCP `tools/call` result object in place-equivalent immutable form,
 * compressing image blocks and rejecting over-budget images with actionable
 * guidance so the model switches strategy instead of crashing the run.
 *
 * @param result - `result` field of a JSON-RPC `tools/call` response.
 * @param context - server and tool identifiers.
 * @param policy - active compression and inline-budget policy.
 * @param ledger - per-process sliding-window byte ledger.
 * @param deps - optional encoder, spill writer, and clock overrides.
 * @returns the transformed result and whether any block changed.
 */
export async function transformMcpToolCallResult(
  result: unknown,
  context: McpImageCallContext,
  policy: McpImageCompressionPolicy,
  ledger: McpImageWindowLedger,
  deps: McpImageProcessDeps = {},
): Promise<{ readonly result: unknown; readonly changed: boolean; readonly rejectedCount: number }> {
  if (!isPlainObject(result) || !Array.isArray(result.content)) {
    return { result, changed: false, rejectedCount: 0 }
  }
  let changed = false
  let rejectedCount = 0
  let admittedImageCount = 0
  const nextContent: unknown[] = []
  for (const item of result.content) {
    if (!isMcpImageBlock(item)) {
      nextContent.push(item)
      continue
    }
    const processed = await compressMcpImageBlock(item, context, policy, ledger, deps)
    nextContent.push(processed.block)
    if (processed.action === 'rejected') {
      changed = true
      rejectedCount += 1
    } else {
      admittedImageCount += 1
      if (processed.action === 'compressed') changed = true
    }
  }
  if (!changed) return { result, changed: false, rejectedCount: 0 }
  // When every returned image was rejected, surface `isError: true` so the model
  // recognizes the screenshot action as infeasible and picks an alternative.
  const markError = rejectedCount > 0 && admittedImageCount === 0 && result.isError !== true
  return {
    result: {
      ...result,
      content: nextContent,
      ...markError ? { isError: true } : {},
    },
    changed: true,
    rejectedCount,
  }
}
