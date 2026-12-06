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
import { registerBundledSkill } from './src/host/skill.js'
import type { FootnotePlacement, ResolvedConfig } from './src/types/plugin.js'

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
const CONFIG_DEFAULTS = Object.freeze({
  primaryModel: '',
  dpi: 150,
  splitLevel: 2,
  language: 'zh-CN',
  footnotePlacement: 'chapter',
  footnoteLinks: true,
  textLayer: true,
})

/** Field ranges, restated here for the fallback path below. */
const CONFIG_RANGES: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  dpi: [72, 300] as const,
  splitLevel: [1, 6] as const,
})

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
 * they are no longer knobs a user has to set.
 */
export const Config: SchemaNode | undefined = z === null ? undefined : z.object({
  primaryModel: z.string().default('').description('Default model route for pdf2epub_begin, as provider/model. The beginning run refuses a route that does not accept image input.'),
  dpi: z.natural().min(72).max(300).default(150).description('Page render DPI. Values above 150 are kept as requestedDpi but render at 150: the platform image projection downsamples a page, so extra DPI changes nothing the model sees.'),
  splitLevel: z.natural().min(1).max(6).default(2).description('Heading level that starts a new chapter at assembly time.'),
  language: z.string().default('zh-CN').description('Language tag written into the EPUB.'),
  footnotePlacement: enumSchema(z, FOOTNOTE_PLACEMENTS).default('chapter').description('Where a page-bottom footnote goes: "chapter" collects every note in an endnotes section at the end of its chapter; "inline" leaves it where it was printed.'),
  footnoteLinks: z.boolean().default(true).description('With footnotePlacement "chapter": link every marker in the text to its note and every note number back to the text.'),
  textLayer: z.boolean().default(true).description('Let pdf2epub_page read a page from the PDF\'s own text layer instead of rendering and uploading its image, when that layer holds the book\'s text. Turn it off for a book whose layer is wrong in a way the automatic check cannot see.'),
  outputDir: z.string().description('Output directory; defaults to the PDF\'s own directory.'),
})

/**
 * Register the five page tools, the HTTP route and the bundled skill.
 *
 * @param ctx - host context carrying the injected services.
 * @param config - configuration as the host resolved it.
 */
export function apply(ctx: PluginContext, config?: unknown): void {
  const settings = normalizeConfig(config)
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
  const merged: Record<string, unknown> = { ...CONFIG_DEFAULTS }
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) merged[key] = value
  }
  for (const [key, [min, max]] of Object.entries(CONFIG_RANGES)) {    const value = Number(merged[key])
    merged[key] = Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value)))
      : CONFIG_DEFAULTS[key as keyof typeof CONFIG_DEFAULTS]
  }
  merged.outputDir = typeof merged.outputDir === 'string' && merged.outputDir !== '' ? merged.outputDir : undefined
  merged.primaryModel = typeof merged.primaryModel === 'string' ? merged.primaryModel : ''
  merged.language = typeof merged.language === 'string' && merged.language !== '' ? merged.language : CONFIG_DEFAULTS.language
  merged.footnotePlacement = FOOTNOTE_PLACEMENTS.includes(merged.footnotePlacement as FootnotePlacement)
    ? merged.footnotePlacement
    : CONFIG_DEFAULTS.footnotePlacement
  merged.footnoteLinks = merged.footnoteLinks !== false
  merged.textLayer = merged.textLayer !== false
  return merged as unknown as ResolvedConfig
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
 * must therefore get a new URL to be picked up. As with the old pipeline
 * loader, the stamp is the file's mtime (never `Date.now()`), so an untouched
 * install reuses one module object.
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
        'Pass the route of the vision model that will transcribe the pages as "model". The run refuses a route that explicitly declares no image input.',
        'After this call, use pdf2epub_status to see what is pending, pdf2epub_page/submit to transcribe pages (yourself or through subagents), and pdf2epub_assemble to write the EPUB.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: {
          input: { type: 'string', description: 'PDF to convert: an absolute path, or a path relative to the working directory.' },
          outputDir: { type: 'string', description: 'Directory for the book folder. Defaults to the plugin configuration, then to the PDF\'s own directory.' },
          model: { type: 'string', description: 'Vision model route (provider/model) that transcribes the pages. Defaults to primaryModel from the plugin settings.' },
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
        required: ['runId', 'input', 'pages', 'selectedPages', 'pendingPages', 'cachedPages', 'bookDir', 'cacheDir', 'model', 'dpi', 'requestedDpi', 'system', 'furniture', 'warnings', 'createdAt'],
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
          model: stringOf(input, 'model', 'pdf2epub_begin'),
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
        'Use it to decide how many subagents to start and over which page ranges. It calls no model and changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Token returned by pdf2epub_begin.' },
          limit: { type: 'integer', description: 'Cap on nextPages (1-500, default 100).' },
        },
      },
      output: textOutput({
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'pages', 'selected', 'cached', 'pending', 'failed', 'degraded', 'blank', 'ready', 'failedPages', 'nextPages', 'pendingTotal', 'model', 'cacheKey'],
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
          return await machine.status(hostOf(ctx), settings, runId, integerOf(input, 'limit', 'pdf2epub_status') ?? 100)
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
        'Return one page\'s input package: a cached page comes back with cached=true and no model work; a text-layer page returns the per-page prompt only; a scanned page returns an image content block plus the prompt.',
        'The prompt is the per-page user turn. Send it with the matching system prompt returned by pdf2epub_begin (system.image for an image page, system.text for a text page), then call pdf2epub_submit with the block list.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'page'],
        properties: {
          runId: { type: 'string' },
          page: { type: 'integer', description: '1-based document page, inside this run\'s selection.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['runId', 'page', 'total', 'cached', 'mode'],
          properties: {
            runId: { type: 'string' },
            page: { type: 'integer' },
            total: { type: 'integer' },
            cached: { type: 'boolean' },
            mode: { type: 'string', enum: ['none', 'text', 'image'] },
            prompt: { type: 'string' },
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
          },
        },
        render: (_args: unknown, value: unknown) => {
          const page = value as { image?: { attachment?: unknown } } & Record<string, unknown>
          const content: unknown[] = []
          if (page.image?.attachment !== undefined) {
            content.push({ type: 'image', attachment: page.image.attachment })
          }
          const rest: Record<string, unknown> = { ...page }
          delete rest.image
          content.push({ type: 'text', text: JSON.stringify(rest) })
          return content
        },
      },
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_page')
        const runId = stringOf(input, 'runId', 'pdf2epub_page', true) as string
        const page = integerOf(input, 'page', 'pdf2epub_page', true) as number
        const machine = await loadService()
        try {
          return await machine.page(hostOf(ctx), settings, runId, page)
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
        'Validate and cache one page\'s block list. The sentinels decide: an accepted page is cropped, written to the page cache and enters the book; a rejected page is NOT cached and comes back with issues plus a retryNote to answer once more.',
        'Pass reviews (each with its own blocks) to cross-review a page: the tool picks the medoid and records the agreement. Submitting an already-cached page is a no-op that returns cached=true.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'page', 'blocks'],
        properties: {
          runId: { type: 'string' },
          page: { type: 'integer' },
          blocks: {
            type: 'array',
            description: 'The transcribed block list: [{ type, text, continues?, bbox?, uncertain? }].',
            items: { type: 'object', additionalProperties: true },
          },
          notes: { type: 'string', description: 'Optional one-line note from the model.' },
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
        },
      }),
      async execute(args, exec): Promise<unknown> {
        const input = argsOf(args, 'pdf2epub_submit')
        const runId = stringOf(input, 'runId', 'pdf2epub_submit', true) as string
        const page = integerOf(input, 'page', 'pdf2epub_submit', true) as number
        const blocks = input.blocks
        if (!Array.isArray(blocks)) throw new Error('pdf2epub_submit: "blocks" must be an array')
        const reviews = input.reviews
        if (reviews !== undefined && !Array.isArray(reviews)) throw new Error('pdf2epub_submit: "reviews" must be an array')
        const reviewList: unknown[] = Array.isArray(reviews) ? reviews : []
        const machine = await loadService()
        try {
          return await machine.submit(hostOf(ctx), settings, {
            runId,
            page,
            blocks,
            notes: stringOf(input, 'notes', 'pdf2epub_submit'),
            reviews: reviewList.map((review) => {
              const record = argsOf(review, 'pdf2epub_submit.reviews[]')
              if (!Array.isArray(record.blocks)) throw new Error('pdf2epub_submit: each review needs a "blocks" array')
              return { blocks: record.blocks, text: stringOf(record, 'text', 'pdf2epub_submit.reviews[]') }
            }),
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
