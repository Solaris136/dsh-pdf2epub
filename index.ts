/**
 * Host entry for dsh-pdf2epub: the plugin contract, the five `pdf2epub_*` page
 * tools, and the document-preview route.
 *
 * A conversion is no longer one synchronous tool call that talks to a model.
 * The plugin now exposes a deterministic page service:
 *
 *   begin -> status -> page / submit (driven by the main session and whatever
 *   subagents it spawns) -> assemble
 *
 * The model work happens in agent turns, not here. This file only validates
 * arguments, resolves the Host services and dispatches into
 * `src/service/service.js`.
 */

import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { registerRoutes } from './src/host/server.js'
import type { PluginContext } from './src/host/server.js'
import { syncOcrCredentials } from './src/host/ocr-credentials.js'
import { registerBundledSkill } from './src/host/skill.js'
import type { FootnotePlacement, ResolvedConfig, VolatileRef } from './src/types/plugin.js'

/**
 * Cordis plugin name. Also the id this package registers itself under in
 * `cordis.patch.yml`.
 */
export const name = 'dsh-pdf2epub'

/**
 * Host services this plugin cannot work without: `attachments` stores page
 * images, `llm` is read ONCE per run for image-capability metadata (never for a
 * generation request), `tools` registers the page service, `webServer` carries
 * the EPUB preview route and `connection` fences it.
 */
export const inject = ['llm', 'attachments', 'tools', 'webServer', 'connection']

/** Values used when the host resolves no configuration at all. */


/**
 * Where a page-bottom footnote goes in the finished book.
 *
 * `chapter` is the default: the note is printed under the last line of a page,
 * so leaving it in the flow puts it in the middle of a sentence the next page
 * continues. `inline` keeps the note where it was printed.
 */
const FOOTNOTE_PLACEMENTS: readonly FootnotePlacement[] = Object.freeze(['chapter', 'inline'])

/**
 * The slice of schemastery this file uses.
 *
 * The library ships with the DSH runtime, so the plugin cannot depend on its
 * typings; only `string`/`boolean`/`natural`/`array`/`object`/`union`/`const`
 * and the chainable `default`/`min`/`max`/`description` calls are used below.
 */
interface SchemaNode {
  default(value: unknown): SchemaNode
  description(text: string): SchemaNode
  min(value: number): SchemaNode
  max(value: number): SchemaNode
  /** Mark the field editable in Settings without remounting the plugin. */
  volatile(): SchemaNode
}

interface Schemastery {
  string(): SchemaNode
  boolean(): SchemaNode
  natural(): SchemaNode
  array(item: unknown): SchemaNode
  object(shape: Record<string, SchemaNode>): SchemaNode
  union(items: readonly unknown[]): SchemaNode
  const(value: string): SchemaNode
}

/**
 * Resolve the host's schemastery.
 *
 * @returns the `z` factory, or `null` when neither published name resolves.
 */
async function loadSchemastery(): Promise<Schemastery | null> {
  for (const specifier of ['@deepseek-ai/schemastery', 'schemastery']) {
    try {
      const loaded: unknown = await import(specifier)
      const record = loaded !== null && typeof loaded === 'object' ? loaded as { default?: unknown } : undefined
      const factory = (record?.default ?? loaded) as Partial<Schemastery> | undefined
      if (typeof factory?.object === 'function' && typeof factory?.string === 'function') return factory as Schemastery
    } catch {
      // Not published under this name here; try the other one.
    }
  }
  return null
}

const z = await loadSchemastery()

/**
 * The schema of one enumerated setting.
 *
 * @param factory - the schemastery factory in use.
 * @param values - allowed values, in display order.
 * @returns schema for one value.
 */
function enumSchema(factory: Schemastery, values: readonly string[]): SchemaNode {
  if (typeof factory.union === 'function' && typeof factory.const === 'function') {
    return factory.union(values.map(value => factory.const(value)))
  }
  return factory.string()
}

/**
 * Plugin configuration.
 *
 * Only settings the page service still reads are exposed. `reviewModels`,
 * `maxTokens` and `concurrency` were properties of the old in-tool model loop;
 * the main session now chooses reviewer models and subagent counts itself, so
 * they are no longer knobs a user has to set. The per-run knobs (dpi,
 * splitLevel, language, footnote placement/links, text layer, output
 * directory) are `begin` parameters now with the same defaults at
 * the `begin` call sites; the settings page keeps only the OCR key, the one
 * value a user actually has to supply.
 */
export const Config: SchemaNode | undefined = z === null ? undefined : z.object({
  ocrApiKey: z.string().default('').volatile().description(
    'PaddleOCR API key for scanned books (free): create one at https://aistudio.baidu.com/account/accessToken , then paste it here. '
    + 'Stored locally; empty keeps scans on the page-image path for the agent to transcribe.',
  ),
})

/**
 * Register the five page tools, the HTTP route and the bundled skill.
 *
 * @param ctx - host context carrying the injected services.
 * @param config - configuration as the host resolved it.
 */
export function apply(ctx: PluginContext, config?: unknown): void {
  const settings = normalizeConfig(config)
  if (Config === undefined) {
    // A page with no schema renders nothing, and a silently blank settings page
    // is the failure this plugin already shipped once - say it out loud.
    ctx.logger?.warn?.('pdf2epub: @deepseek-ai/schemastery is missing, so the plugin page cannot render its settings')
  }
  // Persist the API key before anything can use it: the skill's command reads
  // the file, and the tools only ever see `ready`.
  syncOcrCredentials(settings.ocrApiKeyRef?.get() ?? settings.ocrApiKey, message => ctx.logger?.warn?.(message))

  // A volatile edit updates the running reference without remounting the plugin,
  // so `apply` does not run again: refresh the file from the event instead.
  ctx.effect(() => {
    const listen = (ctx as unknown as {
      on?: (name: string, callback: (paths: unknown) => void) => unknown
    }).on
    if (typeof listen !== 'function') return () => {}
    const dispose = listen.call(ctx, 'loader/volatile-update', () => {
      syncOcrCredentials(settings.ocrApiKeyRef?.get() ?? settings.ocrApiKey, message => ctx.logger?.warn?.(message))
    })
    return typeof dispose === 'function' ? dispose as () => void : () => {}
  }, 'pdf2epub: OCR key sync')
  registerBundledSkill(ctx)
  for (const definition of defineServiceTools(ctx, settings)) {
    ctx.effect(
      () => ctx.tools.register(definition),
      `pdf2epub: ${definition.name}`,
    )
  }
  registerRoutes(ctx)
}

/**
 * Merge a host-resolved configuration over the built-in defaults.
 *
 * @param config - configuration from the host.
 * @returns complete configuration.
 */
function normalizeConfig(config: unknown): ResolvedConfig {
  const source = config !== null && typeof config === 'object' ? config as Record<string, unknown> : {}
  // `.volatile()` turns the field into a live reference: the Settings form only
  // projects volatile fields, and an edit updates this reference in place instead
  // of remounting the plugin. Per-run knobs (dpi, splitLevel, language, footnote
  // placement/links, text layer) are `begin` parameters with their defaults at
  // the call site, so they are not plugin settings any more.
  const rawKey: unknown = source.ocrApiKey
  const volatileRef = rawKey !== null && typeof rawKey === 'object'
    && typeof (rawKey as { get?: unknown }).get === 'function'
    ? rawKey as VolatileRef<string>
    : undefined
  const keyValue: unknown = volatileRef === undefined ? rawKey : volatileRef.get()
  return {
    ocrApiKey: volatileRef !== undefined || typeof rawKey === 'string'
      ? (typeof keyValue === 'string' ? keyValue.trim() : '')
      : undefined,
    ocrApiKeyRef: volatileRef,
    outputDir: typeof source.outputDir === 'string' && source.outputDir !== '' ? source.outputDir : undefined,
  }
}

/* -------------------------------------------------------------------------- */
/* Tool surface                                                               */
/* -------------------------------------------------------------------------- */

/** The execution identity the tool runtime hands `execute`. */
interface ToolRunContext {
  signal?: AbortSignal
}

/** One registry-ready tool. */
interface ServiceTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => unknown[]
  }
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  presentCall(args: unknown): { card: string; title: string; rawInput: unknown }
}

/** The service module, loaded through a cache-busting URL. */
type ServiceModule = typeof import('./src/service/service.js')

/** Absolute URL of the compiled service module. */
const SERVICE_URL = new URL('./src/service/service.js', import.meta.url)

let serviceModule: ServiceModule | undefined
let serviceStamp = ''

/**
 * Load the page service, busting the ESM cache when the file changed.
 *
 * A plugin reload re-evaluates only the entry module; a changed service file
 * must therefore get a new URL to be picked up. The stamp is the file's mtime
 * (never `Date.now()`), so an untouched install reuses one module object.
 *
 * @returns the service module.
 */
async function loadService(): Promise<ServiceModule> {
  let stamp = ''
  try {
    const info = await stat(fileURLToPath(SERVICE_URL))
    stamp = info.isFile() ? String(Math.trunc(info.mtimeMs)) : ''
  } catch {
    stamp = ''
  }
  if (serviceModule !== undefined && stamp === serviceStamp) return serviceModule
  const specifier = stamp === '' ? SERVICE_URL.href : `${SERVICE_URL.href}?v=${stamp}`
  const loaded = await import(specifier) as ServiceModule
  serviceModule = loaded
  serviceStamp = stamp
  return loaded
}

/** The Host slice the page service consumes. */
function hostOf(ctx: PluginContext): { attachments: PluginContext['attachments']; llm: PluginContext['llm'] } {
  return { attachments: ctx.attachments, llm: ctx.llm }
}

/**
 * Build the error a cancelled tool call throws.
 *
 * @param cause - underlying error or abort reason.
 * @returns error carrying `code: 'ABORTED'`.
 */
function abortedError(cause: unknown): Error & { code: string } {
  const error = new Error('pdf2epub: cancelled', { cause }) as Error & { code: string }
  error.code = 'ABORTED'
  return error
}

/** Read one tool's arguments as an object. */
function argsOf(value: unknown, tool: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${tool}: arguments must be an object`)
  }
  return value as Record<string, unknown>
}

/** A required/optional string argument. */
function stringOf(source: Record<string, unknown>, key: string, tool: string, required = false): string | undefined {
  const value = source[key]
  if (value === undefined) {
    if (required) throw new Error(`${tool}: "${key}" is required`)
    return undefined
  }
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${tool}: "${key}" must be a non-empty string`)
  return value
}

/** A required/optional integer argument. */
function integerOf(source: Record<string, unknown>, key: string, tool: string, required = false): number | undefined {
  const value = source[key]
  if (value === undefined) {
    if (required) throw new Error(`${tool}: "${key}" is required`)
    return undefined
  }
  if (!Number.isInteger(value)) throw new Error(`${tool}: "${key}" must be an integer`)
  return value as number
}

/** A required/optional boolean argument. */
function booleanOf(source: Record<string, unknown>, key: string, tool: string): boolean | undefined {
  const value = source[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${tool}: "${key}" must be a boolean`)
  return value
}

/** A typed page-expression argument (grammar is checked by the service). */
function pageExpressionOf(source: Record<string, unknown>, key: string, tool: string): string | undefined {
  const value = source[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${tool}: "${key}" must be a page expression such as "1-5,31-35,73"`)
  return value
}

/**
 * Batch size is the caller's choice, not a tool limit.
 *
 * There is deliberately no per-call page cap any more: a whole book may be
 * passed in one `pages` array. The cost lands where it belongs - an image-mode
 * batch returns every page image in one tool result, so a huge image batch
 * buys a huge reply, while text / auto / ocr packages carry no image and stay
 * cheap at any size. The caller picks the batch that fits its context; the
 * tool only checks the shape of the request.
 */

/** An optional `pages: number[]` argument, validated for shape only. */
function batchPagesOf(source: Record<string, unknown>, tool: string): number[] | undefined {
  const value = source.pages
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${tool}: "pages" must be an array of integers`)
  if (value.length === 0) throw new Error(`${tool}: "pages" must not be empty`)
  for (const item of value) {
    if (!Number.isInteger(item)) throw new Error(`${tool}: "pages" must contain integers only`)
  }
  return value as number[]
}

/** One page verdict, as `pdf2epub_submit` reports it. */
interface SubmitVerdict {
  accepted: boolean
  cached: boolean
  page: number
  ok: boolean
  degraded: boolean
  blank: boolean
  issues: string[]
  chars: number
  figures: number
  warnings: string[]
}

/** The optional cross-review list of one submit. */
function reviewListOf(source: Record<string, unknown>, tool: string): Array<{ blocks: unknown[]; text?: string }> {
  const reviews = source.reviews
  if (reviews === undefined) return []
  if (!Array.isArray(reviews)) throw new Error(`${tool}: "reviews" must be an array`)
  return reviews.map((review) => {
    const record = argsOf(review, `${tool}.reviews[]`)
    if (!Array.isArray(record.blocks)) throw new Error(`${tool}: each review needs a "blocks" array`)
    return { blocks: record.blocks, text: stringOf(record, 'text', `${tool}.reviews[]`) }
  })
}

/** An optional `pages: [{ page, blocks | blocksPath, notes? }]` argument, validated for shape only. */
function batchAnswersOf(
  source: Record<string, unknown>,
  tool: string,
): Array<{ page: number; blocks?: unknown[]; blocksPath?: string; notes?: string }> | undefined {
  const value = source.pages
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${tool}: "pages" must be an array`)
  if (value.length === 0) throw new Error(`${tool}: "pages" must not be empty`)
  return value.map((item) => {
    const record = argsOf(item, `${tool}.pages[]`)
    if (!Number.isInteger(record.page)) throw new Error(`${tool}: each entry of "pages" needs an integer "page"`)
    const blocks = Array.isArray(record.blocks) ? record.blocks as unknown[] : undefined
    const blocksPath = stringOf(record, 'blocksPath', `${tool}.pages[]`)
    if (blocks === undefined && (blocksPath === undefined || blocksPath.trim() === '')) {
      throw new Error(`${tool}: each entry of "pages" needs a "blocks" array or a "blocksPath"`)
    }
    return {
      page: record.page as number,
      blocks,
      blocksPath,
      notes: stringOf(record, 'notes', `${tool}.pages[]`),
    }
  })
}

/**
 * Fold a batch verdict into the single-page shape the tool always returned.
 *
 * The head of the object answers "did this batch go through": `accepted` and
 * `cached` are the AND over the pages, `chars` and `figures` the sums, `issues`
 * and `warnings` the concatenation. `results` carries the per-page truth, and is
 * the field a caller reads when the head says something failed.
 */
function mergeSubmitBatch(batch: { accepted: boolean; cached: boolean; results: SubmitVerdict[] }): Record<string, unknown> {
  const first = batch.results[0]
  return {
    accepted: batch.accepted,
    cached: batch.cached,
    page: first?.page ?? 0,
    ok: batch.results.every(result => result.ok),
    degraded: batch.results.some(result => result.degraded),
    blank: batch.results.length > 0 && batch.results.every(result => result.blank),
    issues: batch.results.flatMap(result => result.issues),
    chars: batch.results.reduce((sum, result) => sum + result.chars, 0),
    figures: batch.results.reduce((sum, result) => sum + result.figures, 0),
    warnings: batch.results.flatMap(result => result.warnings),
    results: batch.results,
  }
}

/** The output schema shared by the JSON-only tools. */
function textOutput(schema: Record<string, unknown>): ServiceTool['output'] {
  return {
    schema,
    render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/** One entry of a failed-page list. */
const FAILED_PAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['page', 'failure', 'issues'],
  properties: {
    page: { type: 'integer' },
    failure: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    issues: { type: 'array', items: { type: 'string' } },
  },
}

/** One page-result `record` summary. */
const CACHED_RECORD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['source', 'chars', 'ok', 'degraded', 'blank'],
  properties: {
    source: { type: 'string' },
    chars: { type: 'integer' },
    ok: { type: 'boolean' },
    degraded: { type: 'boolean' },
    blank: { type: 'boolean' },
  },
}

/** Build the five tool definitions. */
function defineServiceTools(ctx: PluginContext, settings: ResolvedConfig): ServiceTool[] {
  return [
    {
      name: 'pdf2epub_begin',
      description: [
        'Start a PDF-to-EPUB conversion run. This tool calls no model: it opens the PDF, resolves the page selection and settings, writes a durable run record and returns the run id plus the two system prompts.',
        'Runs are OCR-only: there is no model option. Scanned pages come from ocr-source.py --layout (or, without an OCR key, as page images for you to transcribe); typeset pages are transcribed from their text layer by rule.',
        'After this call, use pdf2epub_status to see what is pending, pdf2epub_page/submit to transcribe pages (yourself or through subagents), and pdf2epub_assemble to write the EPUB.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: {
          input: { type: 'string', description: 'PDF to convert: an absolute path, or a path relative to the working directory.' },
          outputDir: { type: 'string', description: 'Directory for the book folder. Defaults to the plugin configuration, then to the PDF\'s own directory.' },
          dpi: { type: 'number', description: 'Page render DPI, 72-300; the effective value is capped at 150.' },
          pages: { type: 'string', description: 'Pages this run covers, as "1-5,31-35,73". Omit for the whole document. The page cache is shared across runs, so a batch and a later whole-book run reuse each other.' },
          excludePages: { type: 'string', description: 'Pages to leave out of the run, same syntax as pages; applied after pages.' },
          title: { type: 'string', description: 'Book title; wins over the PDF metadata and the file name.' },
          author: { type: 'string', description: 'Book author; wins over the PDF metadata.' },
          publisher: { type: 'string', description: 'Publisher written into the OPF (a PDF carries none).' },
          language: { type: 'string', description: 'Language tag for the EPUB; defaults to the plugin setting.' },
          splitLevel: { type: 'integer', description: 'Heading level that starts a new chapter, 1-6.' },
          footnotePlacement: { type: 'string', enum: ['chapter', 'inline'], description: 'Where a page-bottom footnote goes at assembly time.' },
          footnoteLinks: { type: 'boolean', description: 'Link footnote markers and notes to each other in "chapter" mode.' },
          textLayer: { type: 'boolean', description: 'Allow pages with a trustworthy text layer to be transcribed from that text instead of an image.' },
          cover: { type: 'boolean', description: 'Render page 1 as the EPUB cover image at assembly time.' },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'input', 'pages', 'selectedPages', 'pendingPages', 'cachedPages', 'bookDir', 'cacheDir', 'model', 'dpi', 'requestedDpi', 'system', 'furniture', 'ocr', 'warnings', 'createdAt'],
        properties: {
          runId: { type: 'string', description: 'Opaque token every other pdf2epub_* call takes.' },
          input: { type: 'string' },
          pages: { type: 'integer', description: 'Pages in the PDF.' },
          selectedPages: { type: 'integer', description: 'Pages this run covers.' },
          pendingPages: { type: 'integer', description: 'Selected pages that are not cached yet.' },
          cachedPages: { type: 'integer', description: 'Selected pages already cached (no model call needed).' },
          bookDir: { type: 'string' },
          cacheDir: { type: 'string' },
          model: { type: 'string' },
          dpi: { type: 'integer' },
          requestedDpi: { type: 'integer' },
          selection: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }], description: 'The page expression and the resolved pages, or null for the whole document.' },
          system: {
            type: 'object',
            additionalProperties: false,
            required: ['image', 'text'],
            properties: {
              image: { type: 'string', description: 'System prompt for a page sent as an image.' },
              text: { type: 'string', description: 'System prompt for a page read from its text layer.' },
            },
          },
          furniture: { type: 'array', items: { type: 'string' } },
          ocr: {
            type: 'object',
            additionalProperties: false,
            required: ['ready', 'note'],
            properties: {
              ready: { type: 'boolean', description: 'True when a scanned page can be read through the configured OCR API. The key itself is never returned.' },
              note: { type: 'string', description: 'One line on how scanned pages should be handled in this run.' },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          createdAt: { type: 'string' },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_begin')
        const machine = await loadService()
        const options = {
          input: stringOf(input, 'input', 'pdf2epub_begin', true) as string,
          outputDir: stringOf(input, 'outputDir', 'pdf2epub_begin'),
          dpi: integerOf(input, 'dpi', 'pdf2epub_begin') ?? undefined,
          pages: pageExpressionOf(input, 'pages', 'pdf2epub_begin'),
          excludePages: pageExpressionOf(input, 'excludePages', 'pdf2epub_begin'),
          title: stringOf(input, 'title', 'pdf2epub_begin'),
          author: stringOf(input, 'author', 'pdf2epub_begin'),
          publisher: stringOf(input, 'publisher', 'pdf2epub_begin'),
          language: stringOf(input, 'language', 'pdf2epub_begin'),
          splitLevel: integerOf(input, 'splitLevel', 'pdf2epub_begin') ?? undefined,
          footnotePlacement: footnoteOf(input, 'pdf2epub_begin'),
          footnoteLinks: booleanOf(input, 'footnoteLinks', 'pdf2epub_begin'),
          textLayer: booleanOf(input, 'textLayer', 'pdf2epub_begin'),
          cover: booleanOf(input, 'cover', 'pdf2epub_begin'),
        }
        try {
          return await machine.begin(hostOf(ctx), settings, options, exec?.signal)
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_begin', rawInput: args }),
    },
    {
      name: 'pdf2epub_status',
      description: [
        'Report one run\'s progress as facts: how many selected pages are cached, pending or failed, which pages failed, and the first pending pages.',
        'Pass "segment": N to also get the pending pages cut into slices of N under "segments" - one slice is one page/submit batch, sized by you; there is no batch cap any more, so the whole book can be scheduled from this one call.',
        'Use it to decide the next page/submit batch. It calls no model and changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Token returned by pdf2epub_begin.' },
          limit: { type: 'integer', description: 'Cap on nextPages (1-500, default 100).' },
          segment: { type: 'integer', description: 'When >= 2, also return "segments": the pending pages sliced that size (no upper cap).' },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'pages', 'selected', 'cached', 'pending', 'failed', 'degraded', 'blank', 'ready', 'failedPages', 'nextPages', 'segments', 'pendingTotal', 'model', 'cacheKey'],
        properties: {
          runId: { type: 'string' },
          pages: { type: 'integer' },
          selected: { type: 'integer' },
          cached: { type: 'integer' },
          pending: { type: 'integer', description: 'Selected pages that are neither cached nor recorded as failed.' },
          failed: { type: 'integer' },
          degraded: { type: 'integer' },
          blank: { type: 'integer' },
          ready: { type: 'boolean', description: 'True when every selected page is cached; pdf2epub_assemble will accept.' },
          failedPages: { type: 'array', items: FAILED_PAGE_SCHEMA },
          nextPages: { type: 'array', items: { type: 'integer' } },
          segments: {
            type: 'array',
            description: 'Pending pages in one-batch slices; empty unless "segment" was passed.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['from', 'to', 'pages'],
              properties: {
                from: { type: 'integer' },
                to: { type: 'integer' },
                pages: { type: 'array', items: { type: 'integer' } },
              },
            },
          },
          pendingTotal: { type: 'integer' },
          model: { type: 'string' },
          cacheKey: { type: 'string' },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_status')
        const runId = stringOf(input, 'runId', 'pdf2epub_status', true) as string
        const machine = await loadService()
        try {
          return await machine.status(
            hostOf(ctx),
            settings,
            runId,
            integerOf(input, 'limit', 'pdf2epub_status') ?? 100,
            integerOf(input, 'segment', 'pdf2epub_status') ?? 0,
          )
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_status', rawInput: args }),
    },
    {
      name: 'pdf2epub_page',
      description: [
        'Return page input packages: a cached page comes back with cached=true and no model work; a text-layer page returns the per-page prompt only; a scanned page returns an image content block plus the prompt.',
        'In an OCR-only run the plugin transcribes a typeset page itself: mode "auto" carries a "blocksPath" ready for pdf2epub_submit, so no model call is needed. A scanned page in such a run comes back as mode "ocr" with no image, pointing at the OCR script.',
        'Ask for several pages at once with "pages": one call may carry the whole book - every extra call is another turn that re-sends the whole conversation, so for text/auto/ocr routes fetch it all in one call; for image routes, still batch by what your context can hold, since every page image lands in the same reply.',
        'Pass "redo": true to drop the cached answer of the requested pages first, so an already-cached page is rendered and transcribed again (the only way to correct a page already in the book).',
        'The prompt is the per-page user turn. Send it with the matching system prompt returned by pdf2epub_begin (system.image for an image page, system.text for a text page), then call pdf2epub_submit (or pdf2epub_submit with "pages" for the whole batch).',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
          page: { type: 'integer', description: '1-based document page, inside this run\'s selection.' },
          pages: {
            type: 'array',
            description: 'Several pages in one call, in reading order. Use instead of "page".',
            items: { type: 'integer' },
          },
          redo: {
            type: 'boolean',
            description: 'Drop these pages from the cache first, so they are transcribed again. Ignored for pages that were never cached.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['runId', 'total'],
          properties: {
            runId: { type: 'string' },
            page: { type: 'integer' },
            total: { type: 'integer' },
            cached: { type: 'boolean' },
            mode: { type: 'string', enum: ['none', 'text', 'image', 'ocr', 'auto'] },
            prompt: { type: 'string' },
            blocksPath: { type: 'string', description: 'Present on mode "auto": a blocks file to hand back to pdf2epub_submit unchanged.' },
            chars: { type: 'integer', description: 'Present on mode "auto": non-whitespace characters the rules produced.' },
            image: {
              type: 'object',
              additionalProperties: true,
              description: 'Image content block: { type, attachment } plus width/height/bytes.',
            },
            record: CACHED_RECORD_SCHEMA,
            previousTail: {
              oneOf: [
                { type: 'object', additionalProperties: true },
                { type: 'null' },
              ],
            },
            furniture: { type: 'array', items: { type: 'string' } },
            note: { type: 'string' },
            pages: {
              type: 'array',
              description: 'One entry per requested page, in the order asked for, when "pages" was used.',
              items: { type: 'object', additionalProperties: true },
            },
          },
        },
        render: (_args: unknown, value: unknown) => {
          const batch = value as { pages?: unknown[] } & Record<string, unknown>
          const list = Array.isArray(batch.pages) ? batch.pages : [batch]
          const content: unknown[] = []
          for (const item of list) {
            const page = item as { image?: { attachment?: unknown } }
            if (page.image?.attachment !== undefined) {
              content.push({ type: 'image', attachment: page.image.attachment })
            }
          }
          const painted = list.map(item => {
            const rest: Record<string, unknown> = { ...(item as Record<string, unknown>) }
            delete rest.image
            return rest
          })
          const text = Array.isArray(batch.pages)
            ? JSON.stringify({ ...batch, pages: painted })
            : JSON.stringify(painted[0])
          content.push({ type: 'text', text })
          return content
        },
      },
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_page')
        const runId = stringOf(input, 'runId', 'pdf2epub_page', true) as string
        const redo = booleanOf(input, 'redo', 'pdf2epub_page') === true
        const batch = batchPagesOf(input, 'pdf2epub_page')
        const single = integerOf(input, 'page', 'pdf2epub_page')
        if (batch === undefined && single === undefined) {
          throw new Error('pdf2epub_page: "page" or "pages" is required')
        }
        if (batch !== undefined && single !== undefined) {
          throw new Error('pdf2epub_page: pass either "page" or "pages", not both')
        }
        const machine = await loadService()
        try {
          return batch !== undefined
            ? await machine.pageMany(hostOf(ctx), settings, runId, batch, { redo })
            : await machine.page(hostOf(ctx), settings, runId, single as number, { redo })
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_page', rawInput: args }),
    },
    {
      name: 'pdf2epub_submit',
      description: [
        'Validate and cache one page\'s block list, or a whole batch with "pages": [{ page, blocks, notes? }]. The sentinels decide: an accepted page is cropped, written to the page cache and enters the book; a rejected page is NOT cached and comes back with issues plus a retryNote to answer once more. A batch keeps going after a rejected page and reports every verdict in "results".',
        'Answer a whole pdf2epub_page batch in one submitMany call - it is one turn instead of one per page.',
        'Pass reviews (each with its own blocks) to cross-review a page: the tool picks the medoid and records the agreement. Submitting an already-cached page is a no-op that returns cached=true; use pdf2epub_page with redo=true to transcribe it again.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
          page: { type: 'integer' },
          blocks: {
            type: 'array',
            description: 'The transcribed block list: [{ type, text, continues?, bbox?, uncertain? }].',
            items: { type: 'object', additionalProperties: true },
          },
          blocksPath: {
            type: 'string',
            description: 'Path to a JSON file holding the block list ({blocks:[...]} or [...]), instead of inline "blocks". Used by the OCR path so page text never round-trips through the conversation.',
          },
          notes: { type: 'string', description: 'Optional one-line note from the model.' },
          pages: {
            type: 'array',
            description: 'Several page answers in one call. Use instead of "page"/"blocks".',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['page'],
              properties: {
                page: { type: 'integer' },
                blocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
                blocksPath: { type: 'string', description: 'A JSON file holding this page\'s blocks.' },
                notes: { type: 'string' },
              },
            },
          },
          reviews: {
            type: 'array',
            description: 'Independent answers for the same page; the medoid is kept.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['blocks'],
              properties: {
                blocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
                text: { type: 'string' },
              },
            },
          },
          image: {
            type: 'object',
            additionalProperties: false,
            properties: {
              width: { type: 'integer' },
              height: { type: 'integer' },
              bytes: { type: 'integer' },
            },
          },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['accepted', 'cached', 'page', 'ok', 'degraded', 'blank', 'issues', 'chars', 'figures', 'warnings'],
        properties: {
          accepted: { type: 'boolean' },
          cached: { type: 'boolean' },
          page: { type: 'integer' },
          ok: { type: 'boolean' },
          degraded: { type: 'boolean' },
          blank: { type: 'boolean' },
          issues: { type: 'array', items: { type: 'string' } },
          retryNote: { type: 'string', description: 'Present when accepted=false: answer once more with this in mind.' },
          chars: { type: 'integer' },
          figures: { type: 'integer' },
          warnings: { type: 'array', items: { type: 'string' } },
          results: {
            type: 'array',
            description: 'One verdict per page, in the order submitted, when "pages" was used.',
            items: { type: 'object', additionalProperties: true },
          },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_submit')
        const runId = stringOf(input, 'runId', 'pdf2epub_submit', true) as string
        const reviewList = reviewListOf(input, 'pdf2epub_submit')
        const machine = await loadService()
        const batch = batchAnswersOf(input, 'pdf2epub_submit')
        if (batch !== undefined) {
          try {
            const result = await machine.submitMany(hostOf(ctx), settings, runId, batch)
            return mergeSubmitBatch(result)
          } catch (error) {
            if (exec?.signal?.aborted === true) throw abortedError(error)
            throw error
          }
        }
        const page = integerOf(input, 'page', 'pdf2epub_submit', true) as number
        const blocks = input.blocks
        const blocksPath = stringOf(input, 'blocksPath', 'pdf2epub_submit')
        if (!Array.isArray(blocks) && (blocksPath === undefined || blocksPath.trim() === '')) {
          throw new Error('pdf2epub_submit: pass "blocks" (array) or "blocksPath" (string)')
        }
        try {
          return await machine.submit(hostOf(ctx), settings, {
            runId,
            page,
            blocks: Array.isArray(blocks) ? blocks : undefined,
            blocksPath,
            notes: stringOf(input, 'notes', 'pdf2epub_submit'),
            reviews: reviewList,
            image: imageOf(input.image),
          })
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_submit', rawInput: args }),
    },
    {
      name: 'pdf2epub_assemble',
      description: [
        'Assemble the EPUB from the run\'s page cache. Refuses when any selected page is not cached, naming the missing pages; that refusal is the completion condition of the workflow.',
        'Writes <book>.epub, <book>.book.json and <book>.report.json into the book directory. Token counters in the report are zero: transcription happened in agent sessions and is not observable here.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          missingPages: { type: 'array', items: { type: 'integer' } },
          missingTotal: { type: 'integer' },
          epubPath: { type: 'string' },
          reportPath: { type: 'string' },
          bookJsonPath: { type: 'string' },
          pages: { type: 'integer' },
          selectedPages: { type: 'integer' },
          chapters: { type: 'integer' },
          degradedPages: { type: 'integer' },
          failedPages: { type: 'integer' },
          blankPages: { type: 'integer' },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_assemble')
        const runId = stringOf(input, 'runId', 'pdf2epub_assemble', true) as string
        const machine = await loadService()
        try {
          return await machine.assemble(hostOf(ctx), settings, runId)
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_assemble', rawInput: args }),
    },
    {
      name: 'pdf2epub_review',
      description: [
        'Return the run\'s heuristic chapters with their flattened blocks (global index, type, text, page) for chapter-level model review.',
        'Pass "chapter": "ch012" for one chapter at a time. Review structure, not wording: retype pseudo-headings to p, promote title paragraphs, joinPrev a torn sentence, and fix spotted typos with anchored find/replace - then pdf2epub_review_submit and re-assemble (assemble refuses nothing; it applies the stored decisions).',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Token returned by pdf2epub_begin.' },
          chapter: { type: 'string', description: 'One chapter id (ch001…); omit for the whole book.' },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'runId', 'missingPages', 'missingTotal', 'chapters', 'reviewedBlocks', 'totalChapters'],
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          reason: { type: 'string' },
          missingPages: { type: 'array', items: { type: 'integer' } },
          missingTotal: { type: 'integer' },
          chapters: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'level', 'blocks'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                level: { type: 'integer' },
                blocks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['index', 'type', 'text', 'page'],
                    properties: {
                      index: { type: 'integer' },
                      type: { type: 'string' },
                      text: { type: 'string' },
                      page: { type: 'integer' },
                    },
                  },
                },
              },
            },
          },
          reviewedBlocks: { type: 'integer', description: 'Blocks with a stored decision so far.' },
          totalChapters: { type: 'integer' },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_review')
        const runId = stringOf(input, 'runId', 'pdf2epub_review', true) as string
        const machine = await loadService()
        try {
          return await machine.reviewChapters(hostOf(ctx), settings, runId, stringOf(input, 'chapter', 'pdf2epub_review'))
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_review', rawInput: args }),
    },
    {
      name: 'pdf2epub_review_submit',
      description: [
        'Store model-review decisions for one run: per flattened block index, an optional new type, joinPrev to sew it into the paragraph above, and anchored find/replace text fixes (present-target and 24-char budget validated).',
        'Decisions merge by index across calls, so chapters can be reviewed one at a time. Any invalid decision rejects the whole batch with every issue named. Re-run pdf2epub_assemble afterwards to apply them.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'decisions'],
        properties: {
          runId: { type: 'string', description: 'Token returned by pdf2epub_begin.' },
          decisions: {
            type: 'array',
            description: 'Review decisions: [{ index, type?, joinPrev?, fixes?: [{ find, replace }] }].',
            items: { type: 'object', additionalProperties: true },
          },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'runId', 'reviewedBlocks', 'chaptersTouched', 'issues'],
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          reviewedBlocks: { type: 'integer' },
          chaptersTouched: { type: 'integer' },
          issues: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_review_submit')
        const runId = stringOf(input, 'runId', 'pdf2epub_review_submit', true) as string
        if (!Array.isArray(input.decisions)) {
          throw new Error('pdf2epub_review_submit: "decisions" must be an array')
        }
        const machine = await loadService()
        try {
          return await machine.submitReview(hostOf(ctx), settings, runId, input.decisions)
        } catch (error) {
          if (exec?.signal?.aborted === true) throw abortedError(error)
          throw error
        }
      },
      presentCall: (args: unknown) => ({ card: 'generic', title: 'pdf2epub_review_submit', rawInput: args }),
    },
  ]
}

/** A footnote-placement argument. */
function footnoteOf(source: Record<string, unknown>, tool: string): FootnotePlacement | undefined {
  const value = source.footnotePlacement
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !FOOTNOTE_PLACEMENTS.includes(value as FootnotePlacement)) {
    throw new Error(`${tool}: "footnotePlacement" must be "chapter" or "inline"`)
  }
  return value as FootnotePlacement
}

/** The optional page-image size passed back to submit. */
function imageOf(value: unknown): { width?: number; height?: number; bytes?: number } | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const width = Number.isInteger(record.width) ? record.width as number : undefined
  const height = Number.isInteger(record.height) ? record.height as number : undefined
  const bytes = Number.isInteger(record.bytes) ? record.bytes as number : undefined
  return { width, height, bytes }
}
