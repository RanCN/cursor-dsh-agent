/** Staged settings form and connectivity-test controller for the Network proxy section. */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel,
  settingsTextField,
  type SettingsFieldSpec,
  type SettingsFieldState,
  type SettingsFormActions,
  type SettingsFormScope,
  type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NetworkProxyMode,
  NetworkProxyStatus,
  NetworkProxyTestRequest,
  NetworkProxyTestResponse,
} from '../types.ts'

/** Cordis entry id serving the network proxy settings namespace. */
export const NETWORK_PROXY_NS = 'network-proxy'

/** Supported mode options in menu display order. */
export const NETWORK_PROXY_MODES: readonly NetworkProxyMode[] = ['env', 'custom', 'direct']

/** Settings fields persisted in the `network-proxy` Host namespace. */
export interface NetworkProxySettings {
  readonly mode?: NetworkProxyMode
  readonly proxyUrl?: string
  readonly noProxy?: string
}

/** Validation failure kind for the custom proxy URL input. */
export type ProxyUrlValidationError = 'empty' | 'socks' | 'invalid'

/** Status-read lifecycle state for the active routing summary card. */
export type ProxyStatusLoadState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly value: NetworkProxyStatus }
  | { readonly phase: 'error' }

/** Connectivity probe lifecycle state for the test action row. */
export type ProxyTestState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'testing' }
  | { readonly phase: 'done'; readonly result: NetworkProxyTestResponse }

/** Snapshot projected to {@link NetworkProxySection}. */
export interface NetworkProxySectionState extends SettingsFormShell {
  readonly mode: NetworkProxyMode
  readonly proxyUrl: SettingsFieldState
  readonly proxyUrlError?: ProxyUrlValidationError
  readonly noProxy: SettingsFieldState
  readonly status: ProxyStatusLoadState
  readonly test: ProxyTestState
}

/** Slot face injected into {@link NetworkProxySection}. */
export interface NetworkProxySectionFace extends SettingsFormActions {
  readonly hooks: {
    readonly networkProxy: SnapshotStore<NetworkProxySectionState>
  }
  readonly selectMode: (mode: NetworkProxyMode) => void
  readonly refreshStatus: () => void
  readonly runTest: () => void
}

/** Narrow remote adapter consumed by the controller (real Typert remote or test stub). */
export interface NetworkProxyRemoteClient {
  readonly status: () => Promise<RemoteResult<NetworkProxyStatus>>
  readonly test: (request: NetworkProxyTestRequest) => Promise<RemoteResult<NetworkProxyTestResponse>>
}

const SOCKS_SCHEMES = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])
const HTTP_SCHEMES = new Set(['http:', 'https:'])

/**
 * Classify a draft proxy URL string when custom mode is active.
 * @param text - raw user input from the proxy URL field.
 * @returns validation error kind (`empty`, `socks`, or `invalid`), or `undefined` when valid.
 */
export function validateProxyUrlDraft(text: string): ProxyUrlValidationError | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return 'empty'
  const parsed = URL.parse(trimmed)
  if (parsed === null) return 'invalid'
  if (SOCKS_SCHEMES.has(parsed.protocol)) return 'socks'
  if (!HTTP_SCHEMES.has(parsed.protocol)) return 'invalid'
  return undefined
}

function isNetworkProxyMode(value: unknown): value is NetworkProxyMode {
  return value === 'env' || value === 'custom' || value === 'direct'
}

const modeFieldSpec: SettingsFieldSpec = {
  field: 'mode',
  format: value => isNetworkProxyMode(value) ? value : 'env',
  parse: (text) => {
    const trimmed = text.trim()
    return isNetworkProxyMode(trimmed) ? { kind: 'set', value: trimmed } : undefined
  },
}

const proxyUrlFieldSpec: SettingsFieldSpec = {
  field: 'proxyUrl',
  format: value => typeof value === 'string' ? value : '',
  parse: (text) => {
    const trimmed = text.trim()
    if (trimmed === '') return { kind: 'clear' }
    return validateProxyUrlDraft(trimmed) === undefined ? { kind: 'set', value: trimmed } : undefined
  },
}

/** Bridges `configForms.get('network-proxy')` and the `networkProxy` Remote onto one snapshot store. */
export class NetworkProxyController {
  private readonly form: SettingsFormModel<NetworkProxySettings>
  private readonly formStore: SnapshotStore<SettingsFormShell>
  private readonly store: SnapshotStore<NetworkProxySectionState>
  private readonly unsubscribeForm: () => void
  private statusState: ProxyStatusLoadState = { phase: 'loading' }
  private testState: ProxyTestState = { phase: 'idle' }
  private statusSeq = 0
  private testSeq = 0
  private disposed = false

  constructor(
    scope: SettingsFormScope<NetworkProxySettings>,
    private readonly remote: NetworkProxyRemoteClient,
  ) {
    this.form = new SettingsFormModel(scope, [
      modeFieldSpec,
      proxyUrlFieldSpec,
      settingsTextField('noProxy'),
    ])
    this.formStore = this.form.bind(() => this.form.shell())
    this.store = createSnapshotStore(this.buildSnapshot())
    this.unsubscribeForm = this.formStore.subscribe(() => {
      this.publish()
    })
  }

  private currentMode(): NetworkProxyMode {
    const raw = this.form.field('mode').text
    return isNetworkProxyMode(raw) ? raw : 'env'
  }

  private buildSnapshot(): NetworkProxySectionState {
    const shell = this.form.shell()
    const mode = this.currentMode()
    const rawProxyUrl = this.form.field('proxyUrl')
    const proxyUrlError = mode === 'custom' ? validateProxyUrlDraft(rawProxyUrl.text) : undefined
    const proxyUrl: SettingsFieldState = {
      ...rawProxyUrl,
      invalid: rawProxyUrl.invalid || proxyUrlError !== undefined,
    }
    const invalid = shell.invalid || proxyUrl.invalid
    return {
      ...shell,
      invalid,
      mode,
      proxyUrl,
      ...proxyUrlError === undefined ? {} : { proxyUrlError },
      noProxy: this.form.field('noProxy'),
      status: this.statusState,
      test: this.testState,
    }
  }

  private publish(): void {
    if (this.disposed) return
    this.store.set(this.buildSnapshot())
  }

  /** Fetch the latest redacted Host proxy status. */
  async loadStatus(): Promise<void> {
    if (this.disposed) return
    const seq = ++this.statusSeq
    const response = await this.remote.status()
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- dispose() can run while awaiting remote.status().
    if (this.disposed || seq !== this.statusSeq) return
    if (response.ok) {
      this.statusState = { phase: 'ready', value: response.value }
    } else {
      this.statusState = { phase: 'error' }
    }
    this.publish()
  }

  /** Probe connectivity using the current draft values without persisting them. */
  async runTest(): Promise<void> {
    if (this.disposed) return
    const snapshot = this.buildSnapshot()
    if (snapshot.mode === 'custom' && snapshot.proxyUrlError !== undefined) {
      return
    }
    const seq = ++this.testSeq
    this.testState = { phase: 'testing' }
    this.publish()
    const trimmedUrl = snapshot.proxyUrl.text.trim()
    const trimmedNoProxy = snapshot.noProxy.text.trim()
    const response = await this.remote.test({
      mode: snapshot.mode,
      ...trimmedUrl === '' ? {} : { proxyUrl: trimmedUrl },
      ...trimmedNoProxy === '' ? {} : { noProxy: trimmedNoProxy },
    })
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- dispose() can run while awaiting remote.test().
    if (this.disposed || seq !== this.testSeq) return
    if (response.ok) {
      this.testState = { phase: 'done', result: response.value }
    } else {
      this.testState = {
        phase: 'done',
        result: {
          ok: false,
          latencyMs: 0,
          targetHost: '',
          errorCode: response.error.code,
          errorMessage: response.error.message,
        },
      }
    }
    this.publish()
  }

  /**
   * Build the slot face injected into {@link NetworkProxySection}.
   * @returns snapshot store hook and form/status/test actions.
   */
  inject(): NetworkProxySectionFace {
    const baseActions = this.form.actions()
    return {
      hooks: { networkProxy: this.store },
      edit: (field, text) => {
        if (this.testState.phase === 'done') {
          this.testState = { phase: 'idle' }
        }
        baseActions.edit(field, text)
      },
      resetField: (field) => {
        if (this.testState.phase === 'done') {
          this.testState = { phase: 'idle' }
        }
        baseActions.resetField(field)
      },
      save: () => {
        if (this.buildSnapshot().invalid) return
        baseActions.save()
      },
      discard: () => {
        this.testState = { phase: 'idle' }
        baseActions.discard()
        this.publish()
      },
      selectMode: (mode) => {
        if (this.testState.phase === 'done') {
          this.testState = { phase: 'idle' }
        }
        baseActions.edit('mode', mode)
        this.publish()
      },
      refreshStatus: () => {
        this.statusState = { phase: 'loading' }
        this.publish()
        void this.loadStatus()
      },
      runTest: () => {
        void this.runTest()
      },
    }
  }

  /** Release form subscriptions and suppress late asynchronous responses. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeForm()
    this.form.dispose()
  }
}
