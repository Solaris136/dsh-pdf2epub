/**
 * Thin seam over the Host services the pipeline needs. Everything that depends
 * on an uncertain Host contract lives here, so the pipeline itself stays pure
 * orchestration.
 */

import type { HostPorts, LlmStreamOptions, ModelRoute } from '../types/host.js'

/**
 * Tokens requested on top of the caller's answer budget.
 *
 * On a route that supports thinking, reasoning and the answer are charged against
 * one provider `max_tokens` field - the pi-ai adapter says so itself
 * ("Reasoning and the answer share max_tokens here, so an uncapped reasoning phase
 * can consume the whole response and leave no answer"). This route family cannot
 * turn thinking off, so a ceiling sized for the answer alone is spent by the
 * reasoning phase and the reply arrives with no text block at all.
 *
 * `callModel` therefore keeps the caller's `maxTokens` meaning "book text budget"
 * and sends `maxTokens + REASONING_HEADROOM` as the ceiling. It is a cap, not a
 * spend: a short reasoning phase costs nothing extra, and a non-reasoning route
 * simply never reaches it.
 */
export const REASONING_HEADROOM = 16384

/** What one collected model stream yielded. */
export interface StreamResult {
  /** Concatenated `text-delta` chunks. */
  text: string
  /** Concatenated `reasoning-delta` chunks. */
  reasoning: string
  /** `reasoning.length`, kept so callers do not have to carry the text. */
  reasoningChars: number
  /** The last `usage` chunk's payload, or null when none arrived. */
  usage: unknown
  /** The terminal `finish` chunk's `reason`, or null. */
  finish: unknown
  /** Failure text, or the no-text classification; null on a usable reply. */
  error: string | null
  /** The reply stopped at the output ceiling rather than finishing. */
  truncated: boolean
  /** Structured tag for an answer crowded out by the reasoning phase. */
  failureKind: 'reasoning-budget' | null
}

/** The chunk shape is untrusted; this is the JS guard as a type predicate. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

/**
 * Read one field with JavaScript's own property-access semantics: a value that
 * is neither object nor function carries no field, and an absent value reads as
 * `undefined`. The nested chunk fields (`reason`, `failure`) are untrusted, so
 * this keeps the JS's bare `x.field` reads typed without narrowing them first.
 */
function readField(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  return (value as Record<string, unknown>)[key]
}

/**
 * The JS `Array.isArray(inputModalities)` check, kept because Host data is
 * untrusted. A named guard also keeps the element type: the library signature
 * narrows to `any[]`, which would leak `any` into the capability check.
 */
function isInputModalities(value: unknown): value is readonly string[] {
  return Array.isArray(value)
}

/** Same guard for `reasoning.efforts`, keeping the advertised effort shape. */
function isReasoningEfforts(value: unknown): value is ReadonlyArray<{ id?: string }> {
  return Array.isArray(value)
}

/**
 * Collect a model stream into text, reasoning and normalised usage.
 *
 * The stream vocabulary is exactly `StreamChunk` from `@deepseek-ai/dsh-llm`:
 * `block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` /
 * `block-end` / `usage` / `finish`. There is no `text` chunk, and `block-end`
 * only repeats the deltas already collected, so neither is a text source. The
 * terminal `finish` chunk carries `{ type:'finish', reason: FinishReason }`, and
 * a failed call is `reason.kind === 'error'|'aborted'` with the failure at
 * `reason.failure`; `max-tokens` is not a failure but a truncation, reported
 * separately so it cannot be mistaken for a complete answer.
 *
 * `reasoning-delta` is accumulated too, and not for display. On a route that
 * cannot turn thinking off the reasoning phase may be the only thing the stream
 * delivers, and reporting "no text" without knowing that reasoning ran is what
 * turned a spent output budget into an invisible per-page mystery. A reply with
 * no text is therefore classified: `failureKind === 'reasoning-budget'` when the
 * answer was crowded out by reasoning, so callers never have to match the
 * wording of `error`.
 *
 * @param stream - chunks from `ctx.llm.stream`.
 * @param onDelta - optional live sink for text progress.
 * @returns collected text, reasoning, usage, finish, error and the failure classification.
 */
export async function collectStream(
  stream: AsyncIterable<unknown>,
  onDelta?: (delta: string) => void,
): Promise<StreamResult> {
  let text = ''
  let reasoning = ''
  let usage: unknown = null
  let finish: unknown = null
  let error: string | null = null
  let truncated = false
  for await (const raw of stream) {
    if (!isRecord(raw)) continue
    const kind = String(raw.type ?? raw.kind ?? '')
    if (kind === 'text-delta') {
      const delta = typeof raw.text === 'string' ? raw.text : typeof raw.delta === 'string' ? raw.delta : ''
      if (delta !== '') {
        text += delta
        onDelta?.(delta)
      }
      continue
    }
    if (kind === 'reasoning-delta') {
      // Same tolerant field reading as `text-delta`: the chunk carries `text`,
      // but `delta` is accepted so a differently shaped adapter still counts.
      const delta = typeof raw.text === 'string' ? raw.text : typeof raw.delta === 'string' ? raw.delta : ''
      if (delta !== '') reasoning += delta
      continue
    }
    if (kind === 'block-end') {
      // The assembled block duplicates text already taken from `text-delta`;
      // appending it would double every answer.
      continue
    }
    if (kind === 'usage') {
      usage = raw.usage ?? raw
      continue
    }
    if (kind === 'finish') {
      finish = raw.reason ?? null
      const reason: unknown = raw.reason ?? {}
      const reasonKind = String(readField(reason, 'kind') ?? '')
      if (reasonKind === 'error' || reasonKind === 'aborted') {
        const failure = readField(reason, 'failure')
        const message = readField(failure, 'message')
        error = typeof message === 'string'
          ? message
          : String(readField(failure, 'code') ?? `stream ${reasonKind}`)
      } else if (reasonKind === 'max-tokens' || reason === 'length') {
        // `{ kind: 'max-tokens' }` is the normalised shape; a bare `'length'` is
        // the provider's own finish reason, accepted so a truncation cannot slip
        // through and be reported as a complete answer.
        truncated = true
      }
      continue
    }
  }
  const reasoningChars = reasoning.length
  let failureKind: 'reasoning-budget' | null = null
  if (error === null && text.trim() === '') {
    if (reasoningChars > 0) {
      // The answer never started, but the model did produce tokens: the output
      // budget went to reasoning. `truncated` only sharpens the wording - a clean
      // finish carrying nothing but reasoning has lost the answer the same way.
      failureKind = 'reasoning-budget'
      error = truncated
        ? `the model spent the whole output budget on reasoning (${reasoningChars} chars) and returned no text; raise maxTokens`
        : `the model returned reasoning but no text (${reasoningChars} chars) and never reached an answer; raise maxTokens`
    } else {
      error = 'model returned no text'
    }
  }
  return { text, reasoning, reasoningChars, usage, finish, error, truncated, failureKind }
}

/**
 * Save a rendered page image and return an `ImageBlock` for a user message.
 *
 * The attachment contract is only `{ data, mediaType, name? }`; intrinsic pixel
 * size is measured by the store from the bytes, so no `width`/`height` is sent.
 * The returned `ImageAttachmentRef` is the authoritative description of what the
 * model will see (`width`/`height`/`bytes`), and its `mediaType` comes from the
 * stored bytes rather than from this call.
 *
 * @param host - context carrying the attachment service.
 * @param png - PNG bytes.
 * @returns image content block.
 */
export async function imageBlock(
  host: Pick<HostPorts, 'attachments'>,
  png: Uint8Array,
): Promise<{ type: 'image'; attachment: unknown }> {
  const attachment = await host.attachments.saveImage({
    data: png,
    mediaType: 'image/png',
    name: 'page.png',
  })
  return { type: 'image', attachment }
}

/** One model call: the caller's answer budget, an optional image, routing hints. */
export interface CallModelRequest {
  provider: string
  model: string
  system?: string
  user: string
  image?: { type: 'image'; attachment: unknown }
  /** The book text budget; {@link REASONING_HEADROOM} is added on top of it. */
  maxTokens: number
  reasoningEffort?: string
  sessionId?: string
  signal?: AbortSignal
}

/** What one model call produced, including billing and failure classification. */
export interface CallModelResult {
  text: string
  usage: unknown
  error: string | null
  failureKind: 'reasoning-budget' | null
  reasoningChars: number
  truncated: boolean
  finish: unknown
  finishKind: string | null
  /** Wall-clock duration of the whole call. */
  ms: number
}

/**
 * One model call with an optional image.
 *
 * A one-shot system prompt belongs in `GenerateOptions.system`, which adapters
 * map to the provider's system slot ahead of `messages`. It is not a
 * `role: 'system'` message: a durable `SystemMessage` must carry `id` and
 * `source`, and a hand-built envelope without them is not a `RequestMessage`.
 * The user turn is a `RequestUserInput` (`{ role: 'user', content }`), which is
 * allowed to have no Session identity.
 *
 * `maxTokens` is the answer budget, not the ceiling sent out: see
 * {@link REASONING_HEADROOM} for why the request carries headroom on top of it.
 * `reasoningEffort` is forwarded only when the caller resolved it from the model's
 * own capability report (see {@link resolveRoute}); an effort the route does not
 * support makes the Host throw `UNSUPPORTED_REASONING_EFFORT`, so it is never
 * guessed here.
 *
 * `sessionId` is forwarded as supplied and only when it is supplied: adapters
 * derive a per-session routing header from it (`x-opencode-session` on
 * opencode-go, which rejects a call carrying none with `400 MissingSessionID`),
 * so an `undefined` here means the caller asked for a session-less call. The
 * value is the caller's to choose and need not be a real DSH Session: the
 * pipeline resolves one stable opaque id per run (`resolveSessionId` in
 * `src/pipeline.js`) and hands it in. Omitting the key rather than sending a
 * placeholder is deliberate - an empty header fails exactly like a missing one,
 * only later and less clearly.
 *
 * @param host - context carrying `llm`.
 * @param request - call parameters.
 * @returns outcome, with the stream's own classification and the call duration.
 */
export async function callModel(
  host: Pick<HostPorts, 'llm'>,
  request: CallModelRequest,
): Promise<CallModelResult> {
  const started = Date.now()
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: request.user }]
  if (request.image !== undefined) content.push(request.image)
  const options: LlmStreamOptions = {
    provider: request.provider,
    model: request.model,
    messages: [{ role: 'user', content }],
    // The caller's budget describes the book text it needs; reasoning shares the
    // provider's response cap, so headroom is added on top of it.
    maxTokens: request.maxTokens + REASONING_HEADROOM,
    ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
    ...request.sessionId === undefined ? {} : { sessionId: request.sessionId },
    ...request.system === undefined || request.system === '' ? {} : { system: request.system },
    ...request.signal === undefined ? {} : { signal: request.signal },
  }
  try {
    const result = await collectStream(host.llm.stream(options))
    return {
      text: result.text,
      usage: result.usage,
      error: result.error,
      failureKind: result.failureKind,
      reasoningChars: result.reasoningChars,
      truncated: result.truncated === true,
      finish: result.finish,
      finishKind: finishKindOf(result.finish),
      ms: Date.now() - started,
    }
  } catch (error) {
    return {
      text: '',
      usage: null,
      error: error instanceof Error ? error.message : String(error),
      failureKind: null,
      reasoningChars: 0,
      truncated: false,
      finish: null,
      finishKind: null,
      ms: Date.now() - started,
    }
  }
}

/**
 * The normalised kind of a finish reason.
 *
 * `FinishReason` is `{ kind: 'stop' | 'max-tokens' | ... }`, but an adapter may
 * hand back the provider's own `finish_reason` string instead; a bare `'length'`
 * still has to reach the report as a finish kind rather than as "unknown".
 *
 * @param finish - the terminal chunk's `reason`.
 * @returns the kind, or null when the reply carried none.
 */
function finishKindOf(finish: unknown): string | null {
  if (typeof finish === 'string') return finish
  const kind = readField(finish, 'kind')
  return typeof kind === 'string' ? kind : null
}

/**
 * Split a `provider/model` reference.
 * @param reference - for example `deepseek-official/deepseek-v4-flash`.
 * @returns parts; the model keeps any later slashes.
 */
export function parseRoute(reference: string): ModelRoute {
  const value = String(reference ?? '').trim()
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) throw new Error(`invalid model route "${value}", expected provider/model`)
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

/** What one route can read, and the cheapest reasoning level it supports. */
export interface RouteResolution {
  /** Human-readable image/capability failure, or null when the route can read images. */
  problem: string | null
  /** Whether thinking exists at all on this route. */
  reasoning: boolean
  /** Its lowest advertised level, when it advertises any. */
  reasoningEffort?: string
}

/**
 * Resolve one route: what it can read, and the cheapest reasoning level it
 * supports.
 *
 * Both facts come from the same `resolveModelInfo` round-trip, because the image
 * verdict has to be known before the run starts and the reasoning level has to be
 * forwarded on every call afterwards. The lowest advertised effort is chosen
 * deliberately: this route family cannot turn thinking off (the pi-ai catalog
 * maps `thinkingLevelMap.off` to `null`, which drops `off` from the supported
 * levels), so the cheapest level is the deterministic one, while naming no level
 * at all leaves the provider default in charge of a budget the answer also needs.
 *
 * Nothing is hard-coded: an effort this model does not advertise makes the Host
 * throw `UNSUPPORTED_REASONING_EFFORT`, so the value only ever comes from the
 * model's own capability report - and a route with no `reasoning` (or an empty
 * effort list) simply gets none, which keeps its old behaviour.
 *
 * `inputModalities` is `readonly ModelModality[] | undefined`: absent means
 * unknown, while an explicit list without `'image'` - including an empty list -
 * is negative capability. The runtime projects images to a text placeholder for
 * such a route, so the call would "succeed" while the model never sees the page.
 *
 * @param host - context carrying `llm`.
 * @param route - resolved route.
 * @param signal - cancellation.
 * @returns the image/capability verdict and the lowest reasoning level.
 */
export async function resolveRoute(
  host: Pick<HostPorts, 'llm'>,
  route: ModelRoute,
  signal?: AbortSignal,
): Promise<RouteResolution> {
  try {
    const info = await host.llm.resolveModelInfo(route.provider, route.model, signal)
    const modalities = info?.inputModalities
    const problem = isInputModalities(modalities) && !modalities.includes('image')
      ? `${route.provider}/${route.model} does not accept image input (inputModalities: ${modalities.length === 0 ? 'none' : modalities.join(', ')})`
      : null
    const rawEfforts: unknown = info?.reasoning?.efforts
    const efforts: ReadonlyArray<{ id?: string }> = isReasoningEfforts(rawEfforts) ? rawEfforts : []
    const lowest = efforts[0]
    return {
      problem,
      reasoning: efforts.length > 0,
      ...typeof lowest?.id === 'string' ? { reasoningEffort: lowest.id } : {},
    }
  } catch (error) {
    return {
      problem: `cannot resolve ${route.provider}/${route.model}: ${error instanceof Error ? error.message : String(error)}`,
      reasoning: false,
    }
  }
}

/**
 * Capability verdict only, for a caller that does not need the reasoning level.
 *
 * @param host - context carrying `llm`.
 * @param route - resolved route.
 * @param signal - cancellation.
 * @returns a human-readable problem, or null when the route can read images.
 */
export async function checkImageCapability(
  host: Pick<HostPorts, 'llm'>,
  route: ModelRoute,
  signal?: AbortSignal,
): Promise<string | null> {
  return (await resolveRoute(host, route, signal)).problem
}
