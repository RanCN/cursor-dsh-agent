/**
 * Per-session Cursor Fast mode state and `/fast` command.
 *
 * Persists solely through standard V4 `command/run` + `command/done` events so
 * no custom Session event type is needed and every log stays 100% compatible
 * with `restoreReleasedV4Artifact`. Defaults to disabled (`enabled: false`).
 *
 * @module @deepseek-ai/dsh-agent-loop-cursor/fast-mode
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinitionId, CommandId } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z, type ZodType } from 'zod'
import type { CursorFastProjection } from './fast-types.ts'

export type { CursorFastProjection } from './fast-types.ts'

/** Host projection state folded from `/fast` command events and model selections. */
export interface CursorFastUnitState {
  /** Committed per-session Fast preference (defaults to `false`). */
  readonly enabled: boolean
  /** In-flight `/fast` command awaiting its paired `command/done`. */
  readonly running: { readonly commandId: CommandId; readonly wanted: boolean } | null
  /** Latest selected model id on this Session, or `null` before any selection/request. */
  readonly model: string | null
}

const cursorFastUnitStateSchema: ZodType<CursorFastUnitState> = z.object({
  enabled: z.boolean(),
  running: z.object({
    commandId: z.string() as unknown as ZodType<CommandId>,
    wanted: z.boolean(),
  }).strict().nullable(),
  model: z.string().nullable(),
}).strict()

const cursorFastProjectionSchema: ZodType<CursorFastProjection> = z.object({
  enabled: z.boolean(),
  pending: z.boolean(),
  supported: z.boolean(),
})

/** Parse `/fast` argument text into an explicit target boolean, or `null` when invalid. */
export function parseFastToggleArg(rawArgs: string | undefined, currentEnabled: boolean): boolean | null {
  const normalized = (rawArgs ?? '').trim().toLowerCase()
  if (normalized === '') return !currentEnabled
  if (normalized === 'on' || normalized === 'true' || normalized === '1') return true
  if (normalized === 'off' || normalized === 'false' || normalized === '0') return false
  return null
}

/** Collaborators for deriving per-session Fast support in the wire view. */
export interface CursorFastProjectionOptions {
  /** Fallback model id used before a Session records its own selection. */
  readonly defaultModel: string
  /** Check whether one Cursor model id supports the `fast` parameter. */
  readonly supportsFast: (modelId: string) => boolean
}

/** Build the `cursorFast` projection definition folded from standard V4 events. */
export function createCursorFastProjectionDefinition(
  options: CursorFastProjectionOptions,
): ProjectionDefinition<'cursorFast', CursorFastUnitState> & {
  readonly wire: NonNullable<ProjectionDefinition<'cursorFast', CursorFastUnitState>['wire']>
} {
  return {
    key: 'cursorFast',
    stateVersion: 1,
    stateSchema: cursorFastUnitStateSchema,
    init: (): CursorFastUnitState => ({ enabled: false, running: null, model: null }),
    apply: (state, event): CursorFastUnitState => {
      if (event.type === 'model/selection') {
        const model = event.data.model
        return state.model === model ? state : { ...state, model }
      }
      if (event.type === 'request/header') {
        const model = event.data.header.config.model
        return state.model === model ? state : { ...state, model }
      }
      if (event.type === 'command/run' && event.data.name === 'fast') {
        const wanted = parseFastToggleArg(event.data.args, state.enabled)
        if (wanted === null) return state
        return { ...state, running: { commandId: event.data.commandId, wanted } }
      }
      if (event.type === 'command/done' && state.running !== null && event.data.commandId === state.running.commandId) {
        return event.data.kind === 'success'
          ? { ...state, enabled: state.running.wanted, running: null }
          : { ...state, running: null }
      }
      return state
    },
    wire: {
      viewSchema: cursorFastProjectionSchema,
      view: (state): CursorFastProjection => {
        const modelId = state.model ?? options.defaultModel
        const supported = options.supportsFast(modelId)
        const pending = state.running !== null && state.running.wanted !== state.enabled
        return {
          enabled: state.enabled,
          pending,
          supported,
        }
      },
    },
  }
}

/** Collaborators for registering the `/fast` slash command when `ctx.commands` is composed. */
export interface RegisterFastCommandOptions {
  readonly defaultModel: string
  readonly supportsFast: (modelId: string) => boolean
  readonly readState: (session: import('@deepseek-ai/dsh-session').Session) => CursorFastUnitState
}

/** Register `/fast [on|off]` when the commands service is available. */
export function registerFastCommand(ctx: Context, options: RegisterFastCommandOptions): void {
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-agent-loop-cursor/fast'),
      name: 'fast',
      description: 'Toggle Cursor Fast mode for models that support it (off by default)',
      input: { hint: '[on|off]' },
      handler: ({ agent, rawInput }) => {
        const state = options.readState(agent.session)
        const wanted = parseFastToggleArg(rawInput, state.enabled)
        if (wanted === null) {
          return { kind: 'error', text: 'Usage: /fast [on|off]' }
        }
        const selectedModel = agent.model.current()?.model ?? state.model ?? options.defaultModel
        if (wanted && !options.supportsFast(selectedModel)) {
          return {
            kind: 'error',
            text: `Model "${selectedModel}" does not support Fast mode.`,
          }
        }
        return {
          kind: 'success',
          text: wanted ? 'Fast mode on.' : 'Fast mode off.',
        }
      },
    })
  })
}
