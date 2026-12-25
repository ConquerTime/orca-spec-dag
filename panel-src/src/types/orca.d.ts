// Ambient declarations for the Orca isolated HTML frame (`window.orca`) and the
// offline preview injection contract (`window.__SPEC_DAG_PREVIEW__`).
// Business request/event types are merged into these interfaces by
// `plugin/src/protocol.ts` via `declare module 'orca'`.

declare module 'orca' {
  export interface PluginRequests {}
  export interface PluginPanelEvents {}
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue }
  export type Disposable = { dispose(): void }
  export type PluginRequestInput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    input: infer I
  }
    ? I
    : undefined
  export type PluginRequestOutput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    output: infer O
  }
    ? O
    : null
  export type PluginRequestArgs<K extends keyof PluginRequests> = undefined extends PluginRequestInput<K>
    ? [input?: PluginRequestInput<K>]
    : [input: PluginRequestInput<K>]
  export type PluginBridgeApi = {
    request<K extends keyof PluginRequests>(
      name: K,
      ...args: PluginRequestArgs<K>
    ): Promise<PluginRequestOutput<K>>
    on<K extends keyof PluginPanelEvents>(
      event: K,
      handler: (payload: PluginPanelEvents[K]) => void
    ): Disposable
  }
  export type StorageApi = {
    get(key: string): Promise<JsonValue | null>
    set(key: string, value: JsonValue): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  export type EditorDocumentApi = {
    get(): Promise<unknown>
  }
  export type ShellApi = {
    openExternal(
      url: string
    ): Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>
  }
  export type OrcaFrameApi = {
    plugin?: PluginBridgeApi
    storage?: StorageApi
    document?: EditorDocumentApi
    shell?: ShellApi
  }
}

interface Window {
  orca?: import('orca').OrcaFrameApi
  __SPEC_DAG_PREVIEW__?: import('../bridge/orcaBridge').PreviewData | null
}
