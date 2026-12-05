/**
 * Structural shapes of the Host services the pipeline and its bridge consume.
 *
 * The Host ships these as untyped runtime objects, so the plugin describes only
 * the calls it actually makes. Every method is optional where a Host release may
 * not serve it, mirroring the JS's `typeof x === 'function'` guards.
 */

/** One model route: `provider/model` split apart. */
export interface ModelRoute {
  provider: string
  model: string
}

/** The reasoning capability slice of a model's info record. */
export interface ModelReasoningInfo {
  efforts?: ReadonlyArray<{ id?: string }>
}

/** What `llm.resolveModelInfo` exposes that this plugin reads. */
export interface ModelInfo {
  inputModalities?: readonly string[]
  reasoning?: ModelReasoningInfo
}

/** Options handed to `llm.stream` for one transcription call. */
export interface LlmStreamOptions {
  provider: string
  model: string
  messages: ReadonlyArray<{ role: 'user'; content: ReadonlyArray<Record<string, unknown>> }>
  maxTokens: number
  reasoningEffort?: string
  sessionId?: string
  system?: string
  signal?: AbortSignal
}

/** The `llm` Host service. */
export interface LlmService {
  stream(options: LlmStreamOptions): AsyncIterable<unknown>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<ModelInfo | null | undefined>
  listProviders?(): Promise<unknown[]>
  listModels?(providerId: string): Promise<unknown[]>
}

/** One image handed to the attachment store. */
export interface SaveImageInput {
  data: Uint8Array
  mediaType: string
  name?: string
}

/** The `attachments` Host service. */
export interface AttachmentsService {
  saveImage(input: SaveImageInput): Promise<unknown>
}

/** The host slice `runConversion` consumes. */
export interface HostPorts {
  llm: LlmService
  attachments: AttachmentsService
}
