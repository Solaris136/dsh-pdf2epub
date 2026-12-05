/**
 * Host entry for the pdf2epub plugin: the request contract the tool validates
 * against, the conversion call that projects a pipeline result onto the tool's
 * canonical value, and the one HTTP route left — `GET /epub`, which feeds the
 * `.epub` document preview.
 *
 * The panel's HTTP surface (a POST starter, `/state`, `/models`, `/book`,
 * `/file`, and the job table they projected from) was deleted with the panel:
 * conversion now happens inside a synchronous tool call, and a big book is
 * batched by the `pdf2epub` skill rather than polled from a UI.
 *
 * Host contracts that still shape this file (see docs/api-contracts.md §4, §5, §7):
 *  - A registered route is unauthenticated, so the route re-checks
 *    `ctx.connection.requestRejection` before it does anything else.
 *  - The webserver hands only GET/HEAD to a `resource`; a POST would have to be
 *    the Node-style `handler`. There is no POST any more.
 *  - `GET /epub` deliberately unpacks any `.epub` the caller names, because
 *    opening a book the user already owns is the same trust level as DSH's own
 *    PDF preview. It is a read-only JSON projection with a fixed size cap, never
 *    a general file reader.
 *  - That route also takes an optional `sessionId`. A caller holding a
 *    workspace-relative path — which is exactly what a click in the Sidebar
 *    produces, because a `dsh-resource://file/session/<sid>/<tail>` address
 *    strips the Session's workspace root — cannot be served from the host
 *    process' own cwd. `path.resolve()` against `process.cwd()` was the original
 *    bug: it answered `404 not found` for every real click. A relative `path`
 *    is now rooted at the Session's working directory (`ctx.workingDirectory`),
 *    and a relative path with no `sessionId` is refused with an explanation
 *    instead of being guessed at.
 */

import { unzipSync } from 'fflate'
import type { UnzipFileInfo } from 'fflate'
import type { Stats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { AttachmentsService, HostPorts, LlmService } from '../types/host.js'
import type {
  CanonicalConversion,
  ConversionProgressEvent,
  ConversionSpec,
  FootnotePlacement,
  PipelineResult,
  ResolvedConfig,
} from '../types/plugin.js'
import type { SkillHost } from './skill.js'

/** Re-exported so a consumer can name the pipeline result through this module. */
export type { PipelineResult }

/* -------------------------------------------------------------------------- */
/* Host contracts                                                            */
/* -------------------------------------------------------------------------- */

/**
 * One route as the webserver's registry takes it.
 *
 * The two response styles are separate members on purpose: a `resource` answers
 * a Fetch `Response` (GET/HEAD only), while a `handler` writes to the Node `res`
 * and is the only way a POST reaches the plugin.
 */
export type WebServerRoute =
  | { kind: 'exact'; path: string; resource: (request: Request) => Promise<Response> }
  | { kind: 'exact'; path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }

/** The `webServer` Host service: register one route, get its disposer back. */
export interface WebServerService {
  register(route: WebServerRoute): unknown
}

/**
 * The `connection` Host service's request fence.
 *
 * Any answer other than `undefined` means "refuse this request"; the route
 * turns it into the 403 its own response style supports.
 */
export interface ConnectionService {
  requestRejection(request: Request | IncomingMessage): unknown
}

/**
 * The `tools` Host service, as far as this module is concerned.
 *
 * The `pdf2epub` definition itself lives in `index.ts`; the registrar only has
 * to forward whatever object it is handed, so the parameter stays `unknown`.
 */
export interface ToolsService {
  register(definition: unknown): unknown
}

/** The `sessions` Host service slice {@link lookupSessionDirectory} reads. */
export interface SessionsService {
  get?(sessionId: string): unknown
}

/** The `workingDirectory` Host service slice {@link lookupSessionDirectory} reads. */
export interface WorkingDirectoryService {
  get?(session: unknown): unknown
}

/**
 * One Host context, described structurally.
 *
 * The Host hands a plain runtime object over, so nothing here is imported. The
 * five services the plugin declares in `inject` are required — a context that
 * reached this file has them — while `get`, `sessions` and `workingDirectory`
 * stay optional because a Host release may not serve them and every read of
 * them is guarded (`optionalService` / `hostService`).
 */
export interface PluginContext extends SkillHost {
  llm: LlmService
  attachments: AttachmentsService
  tools: ToolsService
  webServer: WebServerService
  connection: ConnectionService
  effect(callback: () => unknown, label?: string): unknown
  get?(name: string): unknown
  workingDirectory?: WorkingDirectoryService
  sessions?: SessionsService
}

/* -------------------------------------------------------------------------- */
/* Route table and module state                                              */
/* -------------------------------------------------------------------------- */

/**
 * The one exact route path this plugin owns.
 *
 * The panel used to be served by five more (`/run`, `/state`, `/models`,
 * `/book`, `/file`); with the panel retired the converter's only reader is the
 * `.epub` document preview, which is what `GET /epub` feeds.
 */
export const ROUTE_PATHS: Readonly<{ epub: string }> = Object.freeze({
  epub: '/dsh-pdf2epub/epub',
})

/** Largest `.epub` `GET /epub` will read from disk, in bytes. */
const MAX_EPUB_BYTES = 64 * 1024 * 1024

/** Largest single image `GET /epub` inlines as a data URL, in bytes. */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024

/** Total raw image bytes `GET /epub` inlines into one response, in bytes. */
const MAX_INLINE_IMAGES_BYTES = 24 * 1024 * 1024

/**
 * Largest total uncompressed size `GET /epub` will inflate, in bytes.
 *
 * The 64 MiB cap is on the file, and deflate can expand roughly a thousandfold
 * (a zip bomb), so without this a small archive could exhaust the host's memory
 * inside `unzipSync` before any later check runs. A quarter of a gigabyte of
 * XHTML is far past any real book.
 */
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024

/** Suffix `GET /epub` accepts, matched case-insensitively. */
const EPUB_SUFFIX_RE = /\.epub$/i

/** Media types whose spine documents `GET /epub` treats as chapters. */
const CONTENT_MEDIA_RE = /^(?:application\/xhtml\+xml|text\/html)$/

/** Suffix used when a spine item declares no media type at all. */
const CONTENT_SUFFIX_RE = /\.x?html?$/i

/* -------------------------------------------------------------------------- */
/* Conversion                                                                */
/* -------------------------------------------------------------------------- */

/**
 * One progress event from `runConversion`.
 *
 * The contract itself lives in `types/plugin.ts` ({@link ConversionProgressEvent})
 * so the pipeline and this layer agree on it; the name is kept here because
 * this module's public signatures use it.
 */
export type ProgressEvent = ConversionProgressEvent

/** Options `runConversion` consumes. */
export interface PipelineOptions {
  host: HostPorts
  spec: ConversionSpec
  config: ResolvedConfig
  signal?: AbortSignal
  onProgress?: (event: ProgressEvent) => void
}

/**
 * The conversion pipeline module, as {@link loadPipeline} hands it back.
 *
 * Declared here rather than imported: the module is loaded through a URL with a
 * cache-bust query, and TypeScript cannot name that specifier, so the load
 * result is cast and only this shape is checked here. `PipelineResult` is the
 * shared contract from `types/plugin.ts`; `PipelineOptions` is the options bag
 * this file hands over.
 */
export interface PipelineModule {
  runConversion(options: PipelineOptions): Promise<PipelineResult>
  PROMPT_VERSION: number
}

/**
 * Absolute URL of the conversion pipeline, resolved against this module.
 *
 * Kept as a `URL` rather than a path: {@link loadPipeline} appends a version
 * query to `href`, and the result has to stay a valid module specifier on every
 * platform (a raw Windows path would need escaping first).
 *
 * That query also decides whether the pipeline's own submodules are re-read:
 * their import specifiers carry `?v=<LOCAL_MODULE_VERSION>` (see
 * `src/pipeline.ts`), and those URLs are only seen when the pipeline module
 * itself is evaluated again. The file's mtime cannot express "only the
 * submodules changed", which is why the second stamp below exists.
 */
const PIPELINE_URL = new URL('../pipeline.js', import.meta.url)

/**
 * Manual API stamp mixed into the pipeline's cache-bust query, next to the mtime.
 *
 * WHY: the mtime query re-evaluates `pipeline.js` when THAT file changes, but its
 * submodules are separate URLs and are only re-read because `pipeline.js` is
 * evaluated again and resolves them afresh. Change `model/assemble.js`,
 * `epub/build.js` or `host/bridge.js`, bump `LOCAL_MODULE_VERSION` in
 * `src/pipeline.ts`, reload the plugin — and `pipeline.js` is byte-for-byte
 * unchanged, so the mtime query is identical, the loader hands back the module
 * it already has, and the new submodule URLs are never resolved. This constant
 * makes the loader's URL move when that stamp does, which is what lets the two
 * levels bust independently: mtime covers the pipeline body, the API version
 * covers "a submodule changed but the entry file did not".
 *
 * WHEN TO BUMP: in the same edit as `LOCAL_MODULE_VERSION` in `src/pipeline.ts` —
 * the two numbers are one fact written twice — and therefore whenever any file
 * under `src/model/`, `src/epub/`, `src/pdf/` or `src/host/` changes. Bumping it
 * on its own is harmless: it costs one re-evaluation of the pipeline.
 *
 * Both this and the mtime are a development / hot-reload convenience, not a
 * shipping mechanism. Every reloaded revision stays in the ESM cache for the
 * life of the process, so a release still has to be verified after restarting
 * the host.
 */
const PIPELINE_API_VERSION = 5

/** Composed cache-bust stamp (`<mtime>-<PIPELINE_API_VERSION>`) the module below was loaded with; `undefined` until a load succeeds. */
let pipelineVersion: string | undefined

/** Namespace of the pipeline module as last loaded, or `undefined` before the first load. */
let pipelineModule: PipelineModule | undefined

/**
 * Load the conversion pipeline, re-evaluating it whenever its file changed.
 *
 * Deferred instead of imported at module load so registering the tool and the
 * routes never depends on the pipeline's native dependencies (mupdf is a WASM
 * module that initialises on import). A load failure therefore surfaces on the
 * first conversion, inside the caller's own error handling, rather than through
 * the host's plugin loader. Nothing is cached on failure, so a repaired install
 * converts without restarting the host.
 *
 * WHY THE MTIME QUERY — Node's ESM cache is process-wide and keyed by URL, and a
 * plugin reload (`plugin_manager set_plugin` false then true) only re-evaluates
 * `index.js` and this file. `pipeline.js` was already imported once, so it keeps
 * running the copy from the FIRST load forever: editing it and reloading changed
 * nothing, and a conversion kept replaying the old pipeline down to a
 * byte-identical report. Appending the file's own modification time to the URL
 * gives an edited file a new module identity, so an edit takes effect on the next
 * conversion without restarting the host.
 *
 * WHY THE SECOND STAMP — the mtime says nothing about the pipeline's own
 * `import`s. Those carry a manual `?v=` (see `LOCAL_MODULE_VERSION` in
 * `src/pipeline.ts`) and only take effect when this loader hands out a NEW
 * pipeline module; with `pipeline.js` untouched the mtime query is unchanged and
 * the old module — old submodules included — is returned. The API version below
 * is therefore part of the query as well, so bumping it after a submodule-only
 * change forces that re-evaluation. The two halves bust independently: mtime for
 * the pipeline body, API version for the graph below it.
 *
 * The stamp is the file's mtime, never `Date.now()`: a per-call query would mint
 * a fresh URL on every call and rebuild the pipeline's module-level state each
 * time. An unchanged file (and an unchanged API version) keeps one URL, hence
 * one module object. This whole scheme is a development convenience — a released
 * version should still be verified after a host restart, and every reloaded
 * revision stays in the ESM cache for the life of the process.
 *
 * One `stat` runs per call (microseconds) and the module is cached against the
 * composed stamp, so an untouched install pays a stat plus a compare and nothing
 * else. A failed `stat` is not treated as fatal: the plain URL is imported so a
 * real load error is thrown as-is instead of being masked by this helper. That
 * plain URL is also the one reason a load can land outside the stamp table: a
 * missing file has no mtime to name it with.
 *
 * Exported so the `.out` checks can pin this behaviour without running a
 * conversion: a changed stamp must load a new module object, an unchanged one
 * must reuse the module already loaded.
 */
export async function loadPipeline(): Promise<PipelineModule> {
  const version = await pipelineStamp()
  if (version === undefined) return (await import(PIPELINE_URL.href)) as PipelineModule
  const stamp = `${version}-${PIPELINE_API_VERSION}`
  if (pipelineModule !== undefined && stamp === pipelineVersion) return pipelineModule
  /* The specifier is computed (`?v=` cache bust), so TypeScript types the load
   * as `any`; the cast is the one place that names the module's shape. */
  const loaded = (await import(`${PIPELINE_URL.href}?v=${stamp}`)) as PipelineModule
  pipelineVersion = stamp
  pipelineModule = loaded
  return loaded
}

/**
 * The pipeline file's modification time, truncated to whole milliseconds.
 *
 * `mtimeMs` is fractional on some filesystems, and any change of the file has to
 * show up as a different stamp, so it is truncated to an integer before it
 * becomes a URL: two reads of one untouched file then agree exactly. `undefined`
 * means "no usable stamp" — the path is missing, is not a regular file, or
 * `stat` failed — which sends {@link loadPipeline} down its uncached
 * plain-import path.
 */
async function pipelineStamp(): Promise<number | undefined> {
  try {
    const info = await stat(fileURLToPath(PIPELINE_URL))
    return info.isFile() ? Math.trunc(info.mtimeMs) : undefined
  } catch {
    return undefined
  }
}

/**
 * The host slice `runConversion` consumes.
 *
 * The pipeline only ever touches `llm` and `attachments` (see
 * `src/host/bridge.ts`), so the seam stays explicit instead of handing the
 * whole context over.
 *
 * @param ctx - plugin context.
 * @returns host services for the pipeline.
 */
function hostOf(ctx: PluginContext): HostPorts {
  return { llm: ctx.llm, attachments: ctx.attachments }
}

/**
 * Whether a string names one of the two footnote placements.
 *
 * A predicate rather than the JS's inline comparison, so the narrowed type
 * reaches `spec.footnotePlacement`; the accepted values and the refusal message
 * are unchanged.
 *
 * @param value - candidate.
 * @returns true for `chapter` and `inline`.
 */
function isFootnotePlacement(value: string): value is FootnotePlacement {
  return value === 'chapter' || value === 'inline'
}

/**
 * Validate and normalize one conversion request.
 *
 * Only supplied keys are copied: the pipeline falls back to the plugin
 * configuration and then to its own defaults, and treats `undefined` as absent.
 * Rejecting bad types here keeps a typo from surfacing as a 72-dpi render.
 *
 * @param input - untrusted arguments (tool call or POST body).
 * @returns a spec `runConversion` accepts.
 * @throws {Error} when a field has an unusable type.
 */
export function parseSpec(input: unknown): ConversionSpec {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('pdf2epub: arguments must be an object')
  }
  const args = input as Record<string, unknown>
  const source = args.input
  if (typeof source !== 'string' || source.trim() === '') {
    throw new Error('pdf2epub: "input" must be the PDF path (absolute, or relative to the working directory)')
  }
  const spec: ConversionSpec = { input: source }
  if (args.outputDir !== undefined) spec.outputDir = requireString(args.outputDir, 'outputDir')
  if (args.model !== undefined) spec.model = requireString(args.model, 'model')
  if (args.reviewModels !== undefined) spec.reviewModels = requireStringArray(args.reviewModels, 'reviewModels')
  for (const key of ['dpi', 'maxTokens', 'concurrency', 'splitLevel'] as const) {
    if (args[key] !== undefined) spec[key] = requireNumber(args[key], key)
  }
  /* Page selection and metadata overrides: only the type is checked here. The
   * page expression's grammar and its bounds against the real page count belong
   * to the pipeline (`parsePageList` / `resolvePageSelection`), and a blank
   * title/author/publisher means "keep the PDF's own metadata", so an empty
   * string is passed through instead of being refused here. */
  for (const key of ['pages', 'excludePages', 'title', 'author', 'publisher'] as const) {
    const value = args[key]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new Error(`pdf2epub: "${key}" must be a string`)
    spec[key] = value
  }
  if (args.cover !== undefined) {
    if (typeof args.cover !== 'boolean') throw new Error('pdf2epub: "cover" must be a boolean')
    spec.cover = args.cover
  }
  /* Footnote layout: the two values are the whole vocabulary, so a typo is
   * refused here instead of silently falling back to the default. */
  if (args.footnotePlacement !== undefined) {
    const value = requireString(args.footnotePlacement, 'footnotePlacement')
    if (!isFootnotePlacement(value)) {
      throw new Error('pdf2epub: "footnotePlacement" must be "chapter" or "inline"')
    }
    spec.footnotePlacement = value
  }
  if (args.footnoteLinks !== undefined) {
    if (typeof args.footnoteLinks !== 'boolean') throw new Error('pdf2epub: "footnoteLinks" must be a boolean')
    spec.footnoteLinks = args.footnoteLinks
  }
  /* The text-layer path is on unless this is a literal false; the pipeline
   * refuses the layer itself when it is an OCR overlay, names no font or holds
   * unreadable characters (see `assessTextLayer`). */
  if (args.textLayer !== undefined) {
    if (typeof args.textLayer !== 'boolean') throw new Error('pdf2epub: "textLayer" must be a boolean')
    spec.textLayer = args.textLayer
  }
  if (args.force !== undefined) {
    if (typeof args.force !== 'boolean') throw new Error('pdf2epub: "force" must be a boolean')
    spec.force = args.force
  }
  return spec
}

/**
 * Resolve the primary model route for one request.
 *
 * `primaryModel` is configuration, so it may legitimately be empty (a fresh
 * install loads, shows its panel, and fails here — with a message naming the
 * setting — only when a conversion actually starts). A per-call `model` wins,
 * exactly as it does inside the pipeline.
 *
 * @param config - normalized plugin configuration.
 * @param spec - validated spec.
 * @returns the `provider/model` route to use.
 * @throws {Error} when neither the request nor the configuration names one.
 */
function requireModelRoute(config: ResolvedConfig, spec: ConversionSpec): string {
  const route = typeof spec.model === 'string' && spec.model.trim() !== ''
    ? spec.model
    : config.primaryModel
  if (typeof route !== 'string' || route.trim() === '') {
    throw new Error('dsh-pdf2epub: primaryModel is not configured; set it to provider/model in the plugin settings')
  }
  return route
}

/** Cancellation and progress sink one conversion accepts. */
export interface ConversionOptions {
  signal?: AbortSignal
  onProgress?: (event: ProgressEvent) => void
}

/**
 * Run one conversion to completion and project it onto the canonical tool value.
 *
 * @param ctx - plugin context carrying `llm` and `attachments`.
 * @param config - normalized plugin configuration.
 * @param spec - validated spec (see {@link parseSpec}).
 * @param options - cancellation and progress sink.
 * @returns canonical value declared by the tool's `output.schema`.
 * @throws {Error} when no model route is configured, or the pipeline fails.
 */
export async function convertToCanonical(
  ctx: PluginContext,
  config: ResolvedConfig,
  spec: ConversionSpec,
  options: ConversionOptions = {},
): Promise<CanonicalConversion> {
  requireModelRoute(config, spec)
  const { runConversion } = await loadPipeline()
  const result = await runConversion({
    host: hostOf(ctx),
    spec,
    config,
    signal: options.signal,
    onProgress: options.onProgress,
  })
  return finalizeConversion(result)
}

/**
 * Derive the canonical value from a pipeline result.
 *
 * The pipeline already writes all three files (`<book>.epub`,
 * `<book>.report.json`, `<book>.book.json`); this only validates that it
 * reported them and flattens the report into the counts and token totals the
 * tool contract declares.
 *
 * @param result - pipeline result (`{ epubPath, reportPath, bookJsonPath, report }`).
 * @returns canonical value.
 * @throws {Error} when the pipeline returned no usable output path.
 */
async function finalizeConversion(result: PipelineResult | undefined): Promise<CanonicalConversion> {
  const epubPath = requireOutputPath(result?.epubPath, 'epubPath')
  const reportPath = requireOutputPath(result?.reportPath, 'reportPath')
  const bookJsonPath = requireOutputPath(result?.bookJsonPath, 'bookJsonPath')
  /* `report` is the pipeline's own JSON and stays `unknown` in the shared type,
   * so every level is read as a record — the same tolerance the JS's `typeof`
   * guards expressed, including for a report written by an older revision. */
  const report = recordOf(result?.report)
  const book = recordOf(report.book)
  const stats = recordOf(report.stats)
  const tokens = recordOf(report.tokens)
  const pages = report.pages
  return {
    ok: true,
    epubPath,
    reportPath,
    bookJsonPath,
    pages: wholeNumber(book.pages, Array.isArray(pages) ? pages.length : 0),
    chapters: wholeNumber(book.chapters, stats.chapters),
    tokens: {
      input: wholeNumber(tokens.input),
      output: wholeNumber(tokens.output),
      total: wholeNumber(tokens.total),
    },
    degradedPages: wholeNumber(
      stats.pagesDegraded,
      Array.isArray(pages) ? pages.filter((page: unknown) => recordOf(page).degraded === true).length : 0,
    ),
  }
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Register the `.epub` reader on the host webserver.
 *
 * It is the plugin's only route now: the panel that used `/run`, `/state`,
 * `/models`, `/book` and `/file` is retired, and the reading view is the one
 * caller left. It returns a Fetch `Response`, and it checks `requestRejection`
 * first because the webserver itself authenticates nothing.
 *
 * It gates on the `.epub` suffix, the 64 MiB cap and the archive's own structure
 * rather than on a registry of produced files, and it accepts `sessionId`
 * because its caller holds a workspace-relative path rather than an absolute
 * one; see {@link resolveEpubPath}.
 *
 * @param ctx - plugin context carrying `webServer` and `connection`.
 * @param config - normalized plugin configuration.
 */
export function registerRoutes(ctx: PluginContext, config: ResolvedConfig): void {
  void config
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATHS.epub,
    resource: async (request: Request) => {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response('forbidden', { status: 403 })
      const url = requestUrl(request)
      if (url === undefined) return jsonResponse(400, { ok: false, error: 'malformed request URL' })
      // `sessionId` is optional: an absolute `path` needs no Session, and every
      // caller that already has one keeps working unchanged.
      const resolved = resolveEpubPath(ctx, url.searchParams.get('path'), url.searchParams.get('sessionId'))
      if (resolved.path === undefined) return jsonResponse(resolved.status, { ok: false, error: resolved.error })
      // Unlike /book and /file this route is not backed by the artifact
      // registry: any EPUB on disk is fair game, so the suffix check and the
      // size caps are the only gates.
      if (!EPUB_SUFFIX_RE.test(resolved.path)) {
        return jsonResponse(400, { ok: false, error: 'path must end with .epub' })
      }
      const read = await readEpubFile(resolved.path)
      if (read.error !== undefined) return jsonResponse(read.status, { ok: false, error: read.error })
      try {
        return jsonResponse(200, parseEpubArchive(read.bytes, resolved.path))
      } catch (error) {
        return jsonResponse(statusOf(error) ?? 500, { ok: false, error: errorMessage(error) })
      }
    },
  }), `pdf2epub: GET ${ROUTE_PATHS.epub}`)

}

/* -------------------------------------------------------------------------- */
/* EPUB unpacking (GET /epub)                                                */
/* -------------------------------------------------------------------------- */

/** An error carrying the HTTP status the route should answer with. */
interface ArchiveError extends Error {
  status: number
}

/**
 * An error carrying the HTTP status the route should answer with.
 *
 * @param message - what is wrong with the archive.
 * @param status - HTTP status; 415 (the file is not a usable EPUB) by default.
 * @returns error the route turns into `{ ok: false }`.
 */
function archiveError(message: string, status = 415): ArchiveError {
  const error = new Error(message) as ArchiveError
  error.status = status
  return error
}

/**
 * The status an error asks for, when it carries one.
 *
 * @param error - thrown value.
 * @returns an HTTP status, or `undefined` (the route answers 500).
 */
function statusOf(error: unknown): number | undefined {
  const status = recordOf(error).status
  return typeof status === 'number' && status >= 400 && status <= 599 ? status : undefined
}

/** The archive bytes, or the refusal one `GET /epub` caller is answered with. */
type EpubRead =
  | { bytes: Uint8Array; error?: undefined; status?: undefined }
  | { bytes?: undefined; error: string; status: number }

/**
 * Read one `.epub` from disk under {@link MAX_EPUB_BYTES}.
 *
 * `stat` runs first so a multi-gigabyte file is refused before it is read into
 * memory; the second check covers a file that grew between the two calls. Any
 * read failure is reported as "not found" rather than 500, so a path the caller
 * may not see (EACCES on another user's file) is indistinguishable from a path
 * that does not exist.
 *
 * @param target - absolute path, already shape-checked by {@link resolveRequestPath}.
 * @returns the archive bytes, or the refusal.
 */
async function readEpubFile(target: string): Promise<EpubRead> {
  /* The JS wrapped both calls in `try`/`catch`, and that is the documented
   * contract: *any* failure is "not found", never a 500. A `.catch()` on the
   * call's result would miss a throw raised while `stat(target)` itself is
   * evaluated, so each call stays inside the `try`. */
  let info: Stats
  try {
    info = await stat(target)
  } catch {
    return { error: 'not found', status: 404 }
  }
  if (!info.isFile()) return { error: 'not a regular file', status: 404 }
  if (info.size > MAX_EPUB_BYTES) {
    return { error: `file is larger than ${MAX_EPUB_BYTES} bytes`, status: 413 }
  }
  let bytes: Buffer
  try {
    bytes = await readFile(target)
  } catch {
    return { error: 'not found', status: 404 }
  }
  if (bytes.byteLength > MAX_EPUB_BYTES) {
    return { error: `file is larger than ${MAX_EPUB_BYTES} bytes`, status: 413 }
  }
  return { bytes }
}

/* ------------------------------ zip entries ------------------------------ */

/**
 * Strip a zip entry name down to the form hrefs are resolved against.
 *
 * Some writers prefix names with `./` (or use `\` separators); OCF hrefs never
 * carry either, so the index is built on the stripped form and a lookup cannot
 * miss because of spelling alone.
 *
 * @param name - raw zip entry name.
 * @returns canonical entry name.
 */
function canonicalEntryName(name: string): string {
  let clean = String(name).replace(/\\/g, '/')
  while (clean.startsWith('./')) clean = clean.slice(2)
  return clean
}

/** The two entry maps one archive is indexed into. */
interface EntryIndex {
  byName: Map<string, Uint8Array>
  byLowerName: Map<string, string>
}

/**
 * Index the entries `unzipSync` returned.
 *
 * Two maps on purpose: the exact one is the correct lookup, and the
 * case-insensitive one is the fallback for archives whose OPF href and zip entry
 * disagree on case (common enough to be worth one extra map). The first entry
 * wins on a duplicate name, so a later `./OEBPS/x` cannot shadow `OEBPS/x`.
 *
 * @param rawEntries - `unzipSync` output.
 * @returns entry index.
 */
function indexEntries(rawEntries: Record<string, Uint8Array>): EntryIndex {
  const byName = new Map<string, Uint8Array>()
  const byLowerName = new Map<string, string>()
  for (const [rawName, bytes] of Object.entries(rawEntries)) {
    if (!(bytes instanceof Uint8Array)) continue
    const name = canonicalEntryName(rawName)
    if (name === '' || name.endsWith('/')) continue
    if (!byName.has(name)) byName.set(name, bytes)
    const lower = name.toLowerCase()
    if (!byLowerName.has(lower)) byLowerName.set(lower, name)
  }
  return { byName, byLowerName }
}

/**
 * Look one zip entry up by its canonical name.
 *
 * @param index - entry index.
 * @param name - canonical entry name.
 * @returns the bytes, or `undefined` when the archive has no such entry.
 */
function entryBytes(index: EntryIndex, name: string | undefined): Uint8Array | undefined {
  if (typeof name !== 'string' || name === '') return undefined
  const direct = index.byName.get(name)
  if (direct !== undefined) return direct
  const lower = index.byLowerName.get(name.toLowerCase())
  return lower === undefined ? undefined : index.byName.get(lower)
}

/* ------------------------------ paths ------------------------------------ */

/**
 * Collapse `.` and `..` in a zip-internal path.
 *
 * Returns `undefined` the moment a `..` would climb above the archive root.
 * That is the whole traversal defence: the result is only ever used as a key
 * into the entry index, so an href like `../../etc/passwd` resolves to nothing
 * instead of to a host file. Paths that stay inside resolve normally, which is
 * what `../styles/book.css` from `OEBPS/text/` needs.
 *
 * @param value - path already joined with its base directory.
 * @returns canonical path, or `undefined` when it escapes the archive.
 */
function normalizeZipPath(value: string): string | undefined {
  const segments: string[] = []
  for (const segment of String(value).replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : segments.join('/')
}

/**
 * Percent-decode an href path segment by segment.
 *
 * Manifest hrefs are URLs, entry names are not, so `%E5%B0%81%E9%9D%A2.png` has
 * to become `封面.png` before the lookup. A malformed escape keeps the raw text
 * instead of throwing, because a broken href must not fail the whole book.
 *
 * @param value - href path.
 * @returns decoded path.
 */
function decodePercentPath(value: string): string {
  try {
    return value.split('/').map(segment => decodeURIComponent(segment)).join('/')
  } catch {
    return value
  }
}

/**
 * Resolve one manifest or nav href against the directory of the file naming it.
 *
 * Fragments and queries are cut first (`#ch1`, `?v=2` are not part of the entry
 * name), then the path is resolved and normalized by {@link normalizeZipPath}.
 * Absolute URLs (`http:`, `data:`) and archive-absolute paths (`/OEBPS/...`)
 * are refused rather than guessed at.
 *
 * @param baseDir - zip-internal directory of the referring document, `''` at the root.
 * @param href - href as written in the OPF or the nav document.
 * @returns canonical zip entry name, or `undefined` when unresolvable.
 */
function resolveHref(baseDir: string, href: string): string | undefined {
  let target = String(href).trim()
  const cut = target.search(/[?#]/)
  if (cut >= 0) target = target.slice(0, cut)
  if (target === '') return undefined
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return undefined
  if (target.startsWith('/')) return undefined
  const decoded = decodePercentPath(target)
  return normalizeZipPath(baseDir === '' ? decoded : `${baseDir}/${decoded}`)
}

/* ------------------------------ text helpers ----------------------------- */

/** The XML entities plus the handful of HTML names that show up in nav labels. */
const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
})

/** Numeric or named reference; a bare `&` does not match. */
const ENTITY_RE = /&(?:#([0-9]+)|#[xX]([0-9A-Fa-f]+)|([A-Za-z][A-Za-z0-9._-]*));/g

/**
 * Decode XML/HTML character references.
 *
 * Unknown named references are kept verbatim: inventing a replacement would
 * change a chapter title, and the only consumers here are titles and nav
 * labels, where a stray `&nbsp;` is readable as-is.
 *
 * @param source - markup text.
 * @returns text with references decoded.
 */
function decodeEntities(source: string): string {
  const text = String(source)
  if (!text.includes('&')) return text
  /* The callback's parameters are typed by `String.prototype.replace`'s own
   * `(substring: string, ...args: any[])` signature, so they are left
   * unannotated exactly as in the JS. */
  return text.replace(ENTITY_RE, (whole, decimal, hex, name) => {
    if (decimal !== undefined || hex !== undefined) {
      const code = Number.parseInt(decimal ?? hex, decimal !== undefined ? 10 : 16)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    /* A name outside the table reads as `undefined` at runtime; the JS spelled
     * that read as a cast to `keyof typeof NAMED_ENTITIES`. */
    return NAMED_ENTITIES[name.toLowerCase() as keyof typeof NAMED_ENTITIES] ?? whole
  })
}

/**
 * Plain text of a metadata value or a nav label: tags dropped, entities decoded,
 * whitespace collapsed, and `undefined` when nothing readable is left.
 *
 * @param source - inner markup.
 * @returns plain text.
 */
function textOfMarkup(source: string): string | undefined {
  const text = decodeEntities(String(source).replace(/<[^>]*>/g, ' '))
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed === '' ? undefined : collapsed
}

/** First `<?xml ... encoding="...">` or `<meta charset="...">` in the head. */
const XML_ENCODING_RE = /<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i
const META_CHARSET_RE = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i

/**
 * Decode one archive entry as text.
 *
 * UTF-8 is the default. A document that declares another encoding (a GBK
 * chapter, a Latin-1 CSS file) is decoded with it when the runtime knows the
 * label, and falls back to UTF-8 otherwise — a wrong guess must not fail the
 * whole book.
 *
 * @param bytes - raw entry.
 * @returns decoded text.
 */
function decodeDocument(bytes: Uint8Array): string {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 1024))).toString('latin1')
  const declared = XML_ENCODING_RE.exec(head)?.[1] ?? META_CHARSET_RE.exec(head)?.[1]
  if (declared !== undefined && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(bytes)
    } catch {
      // Unknown or unsupported label: UTF-8 below.
    }
  }
  return new TextDecoder('utf-8').decode(bytes)
}

/* ------------------------------ OPF / nav -------------------------------- */

/**
 * Read one element's inner markup.
 *
 * Namespace prefixes are accepted (`<opf:manifest>`) because the OPF is XML and
 * the prefix is the author's choice.
 *
 * @param xml - document text.
 * @param tag - local name without prefix.
 * @returns inner markup, or `undefined` when the element is absent.
 */
function elementBlock(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<(?:[A-Za-z_][-A-Za-z0-9_.]*:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][-A-Za-z0-9_.]*:)?${tag}\\s*>`, 'i')
  const match = re.exec(xml)
  return match === null ? undefined : match[1]
}

/**
 * Read the attributes of one start tag.
 *
 * A regex reader, not an XML parser, on purpose: the requirement is a light
 * package-document read and the host must not gain an XML dependency. Attribute
 * order, quote style and namespace prefixes are all tolerated.
 *
 * @param source - the tag's attribute text (everything between the name and `>`).
 * @returns attributes keyed by lower-case name.
 */
function readAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const re = /([A-Za-z_][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  for (let match = re.exec(source); match !== null; match = re.exec(source)) {
    attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? ''
  }
  return attributes
}

/**
 * Every `<dc:name>` value in the package document, in document order.
 *
 * @param opf - package document.
 * @param name - local name.
 * @returns non-empty values.
 */
function metadataTexts(opf: string, name: 'title' | 'creator' | 'language'): string[] {
  const re = new RegExp(`<(?:[A-Za-z_][-A-Za-z0-9_.]*:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][-A-Za-z0-9_.]*:)?${name}\\s*>`, 'gi')
  const values: string[] = []
  for (const match of opf.matchAll(re)) {
    const text = textOfMarkup(match[1])
    if (text !== undefined) values.push(text)
  }
  return values
}

/** One `<item>` of the package document's manifest. */
interface PackageItem {
  id: string
  href: string
  mediaType: string
  properties: string
}

/** The manifest, the spine and the metadata of one package document. */
interface PackageDocument {
  items: PackageItem[]
  byId: Map<string, PackageItem>
  idrefs: string[]
  titles: string[]
  creators: string[]
  languages: string[]
}

/**
 * Read manifest, spine and metadata out of a package document.
 *
 * The manifest keeps its document order because CSS is concatenated in it, and
 * a map by id covers the spine's `idref`s. A spine reference the manifest does
 * not declare is simply dropped.
 *
 * @param opf - package document text.
 * @returns parsed package document.
 * @throws {ArchiveError} 415 when the document has no `<manifest>`.
 */
function parsePackageDocument(opf: string): PackageDocument {
  const manifest = elementBlock(opf, 'manifest')
  if (manifest === undefined) throw archiveError('package document has no <manifest> element')

  const items: PackageItem[] = []
  const byId = new Map<string, PackageItem>()
  for (const match of manifest.matchAll(/<(?:[A-Za-z_][-A-Za-z0-9_.]*:)?item\b([^>]*?)\/?>/gi)) {
    const attributes = readAttributes(match[1])
    const href = (attributes.href ?? '').trim()
    if (href === '') continue
    const id = (attributes.id ?? '').trim() || `item-${items.length + 1}`
    const item: PackageItem = {
      id,
      href,
      mediaType: (attributes['media-type'] ?? '').split(';')[0].trim().toLowerCase(),
      properties: (attributes.properties ?? '').trim().toLowerCase(),
    }
    items.push(item)
    if (!byId.has(id)) byId.set(id, item)
  }

  const idrefs: string[] = []
  const spine = elementBlock(opf, 'spine')
  if (spine !== undefined) {
    for (const match of spine.matchAll(/<(?:[A-Za-z_][-A-Za-z0-9_.]*:)?itemref\b([^>]*?)\/?>/gi)) {
      const idref = (readAttributes(match[1]).idref ?? '').trim()
      if (idref !== '') idrefs.push(idref)
    }
  }

  return {
    items,
    byId,
    idrefs,
    titles: metadataTexts(opf, 'title'),
    creators: metadataTexts(opf, 'creator'),
    languages: metadataTexts(opf, 'language'),
  }
}

/** One flattened `<nav epub:type="toc">` entry. */
interface NavEntry {
  href: string
  title: string | undefined
  level: number
}

/**
 * Flatten `<nav epub:type="toc">` into entries carrying their nesting depth.
 *
 * The nav is read with a tag walk instead of a DOM: `<ol>`/`<ul>` push and pop
 * the depth, and the text of the `<a>` that closes at that depth becomes the
 * label. `level` is therefore the list nesting the link sits in, 1-based, which
 * is what a TOC renderer wants. A `<li>` with a `<span>` and no link (a part
 * heading) contributes no entry but still keeps its children at the right
 * depth, because the depth only tracks lists.
 *
 * Entries are returned unresolved: the caller resolves each href against the
 * OPF directory and keeps only the ones that name a spine chapter, so a nav
 * that also links a cover page or an external URL cannot invent a chapter.
 *
 * @param source - nav document text.
 * @returns entries in document order.
 */
function parseNavigationDocument(source: string): NavEntry[] {
  const entries: NavEntry[] = []

  let body: string | undefined
  for (const match of source.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav\s*>/gi)) {
    const attributes = readAttributes(match[1])
    const types = `${attributes['epub:type'] ?? ''} ${attributes.type ?? ''}`.trim().toLowerCase().split(/\s+/)
    if (types.includes('toc')) {
      body = match[2]
      break
    }
  }
  if (body === undefined) return entries

  let depth = 0
  let pending: { href: string; level: number; from: number } | null = null
  for (const match of body.matchAll(/<(\/?)(ol|ul|li|a)\b([^>]*)>/gi)) {
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    if (name === 'ol' || name === 'ul') {
      depth = closing ? Math.max(0, depth - 1) : depth + 1
      continue
    }
    if (name === 'li') continue
    if (closing) {
      if (pending !== null) {
        entries.push({
          href: pending.href,
          title: textOfMarkup(body.slice(pending.from, match.index)),
          level: pending.level,
        })
        pending = null
      }
      continue
    }
    const href = (readAttributes(match[3]).href ?? '').trim()
    if (href === '') continue
    // An unclosed previous anchor loses its entry but must not swallow this one.
    if (pending !== null) {
      entries.push({
        href: pending.href,
        title: textOfMarkup(body.slice(pending.from, match.index)),
        level: pending.level,
      })
    }
    pending = { href, level: Math.max(1, depth), from: match.index + match[0].length }
  }
  if (pending !== null) {
    entries.push({ href: pending.href, title: textOfMarkup(body.slice(pending.from)), level: pending.level })
  }
  return entries
}

/**
 * The package document named by `META-INF/container.xml`.
 *
 * The container is the only supported way to find the OPF — the file name and
 * its directory are the author's choice, so `OEBPS/content.opf` is never
 * assumed. When the container is absent or names nothing usable, the first
 * `.opf` entry in archive order is taken and a warning records the fallback.
 *
 * @param index - entry index.
 * @param warnings - response warnings, appended to.
 * @returns canonical path of the package document.
 * @throws {ArchiveError} 415 when the archive has no OPF at all.
 */
function findPackageDocument(index: EntryIndex, warnings: string[]): string {
  const container = entryBytes(index, 'META-INF/container.xml')
  if (container !== undefined) {
    const source = decodeDocument(container)
    const match = /<rootfile\b[^>]*?\bfull-path\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(source)
    const declared = (match?.[1] ?? match?.[2] ?? '').trim()
    if (declared !== '') {
      const resolved = normalizeZipPath(decodePercentPath(declared))
      if (resolved !== undefined) return resolved
    }
  }
  for (const name of index.byName.keys()) {
    if (/\.opf$/i.test(name)) {
      warnings.push('container.xml names no package document; using the first .opf entry')
      return name
    }
  }
  throw archiveError('no package document (OPF) found in the archive')
}

/**
 * The navigation document, if the archive has one.
 *
 * Preferred source is the manifest item carrying `properties="nav"`. Archives
 * that omit the property (or the manifest entry) fall back to any entry named
 * `nav.xhtml` / `nav.html`, which is where the file conventionally lives. A
 * declared nav that points at a missing entry is skipped, so the fallback still
 * applies instead of failing the book.
 *
 * @param index - entry index.
 * @param opfDir - directory of the package document.
 * @param pkg - parsed package document.
 * @returns canonical path of a nav document that exists.
 */
function findNavigationPath(index: EntryIndex, opfDir: string, pkg: PackageDocument): string | undefined {
  const declared = pkg.items.find(item => item.properties.split(/\s+/).includes('nav'))
  if (declared !== undefined) {
    const resolved = resolveHref(opfDir, declared.href)
    if (resolved !== undefined && entryBytes(index, resolved) !== undefined) return resolved
  }
  for (const name of index.byName.keys()) {
    if (/(^|\/)nav\.x?html?$/i.test(name)) return name
  }
  return undefined
}

/* ------------------------------ chapter content -------------------------- */

/**
 * Reduce one content document to the markup between `<body>` and `</body>`.
 *
 * Nothing is sanitized: the document comes from the user's own book and the
 * client renders it in a sandboxed iframe with a fixed CSP, so rewriting it
 * here would only risk damaging the text. A document without a usable `<body>`
 * pair is still reduced by dropping the wrappers named in the requirement.
 *
 * @param source - XHTML document text.
 * @returns body-inner markup.
 */
function bodyFragment(source: string): string {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(source)
  if (bodyMatch !== null) return bodyMatch[1].trim()
  return source
    .replace(/<\?xml\b[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE\b[^>]*>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '')
    .replace(/<\/?body\b[^>]*>/gi, '')
    .trim()
}

/**
 * The first `<h1>` in one content document, as plain text.
 *
 * @param source - XHTML document text.
 * @returns heading text.
 */
function firstHeadingText(source: string): string | undefined {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(source)
  return match === null ? undefined : textOfMarkup(match[1])
}

/**
 * Whether one spine item is a text chapter rather than a fixed-layout image page.
 *
 * `application/xhtml+xml` is the normal case; `text/html` is accepted because
 * hand-made EPUBs use it, and an item that declares no media type is judged by
 * its suffix.
 *
 * @param item - manifest item.
 * @param entryName - canonical entry name.
 * @returns true when the document should become a chapter.
 */
function isContentDocument(item: { mediaType: string }, entryName: string): boolean {
  if (item.mediaType !== '') return CONTENT_MEDIA_RE.test(item.mediaType)
  return CONTENT_SUFFIX_RE.test(entryName)
}

/**
 * Build a base64 data URL for one image.
 *
 * @param mediaType - image media type.
 * @param bytes - image bytes.
 * @returns `data:` URL.
 */
function imageDataUrl(mediaType: string, bytes: Uint8Array): string {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`
}

/* ------------------------------ the whole book --------------------------- */

/** One chapter of the book, before projection into the response body. */
interface BookChapter {
  id: string
  number: number
  title: string | undefined
  html: string
  path: string
}

/** The response body `GET /epub` answers with. */
interface EpubProjection {
  ok: true
  title: string
  author: string
  language: string
  toc: Array<{ id: string; title: string; level: number; href: string }>
  chapters: Array<{ id: string; title: string; html: string; href: string }>
  css: string
  images: Array<{ href: string; mediaType: string; data: string }>
  skippedImages?: number
  imagesTruncated?: boolean
  warnings?: string[]
}

/**
 * Unpack the archive, turning every decoder failure into the route's 415.
 *
 * A function of its own because the `try` has to produce a value: `unzipSync`
 * throws for anything that is not a zip, including a truncated file, and the
 * caller's filter (the size cap) stays a caller-owned closure.
 *
 * @param bytes - the archive.
 * @param filter - central-directory filter, run before anything is inflated.
 * @returns the archive's entries by canonical name.
 * @throws {ArchiveError} 415 when the archive cannot be decoded.
 */
function unzipArchive(
  bytes: Uint8Array,
  filter: (entry: UnzipFileInfo) => boolean,
): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes, { filter })
  } catch (error) {
    throw archiveError(`not a readable EPUB archive: ${errorMessage(error)}`)
  }
}

/**
 * Unpack one EPUB into the JSON the reading view renders.
 *
 * Read order is fixed and each entry is touched once: index the zip, find the
 * OPF through the container, parse manifest/spine/metadata, read the nav, walk
 * the spine for chapter bodies, then inline CSS and images. `unzipSync` runs
 * once for the whole request — no chapter ever re-opens the archive — and its
 * filter refuses an archive whose declared payload is past
 * {@link MAX_EXPANDED_BYTES} before anything is inflated.
 *
 * Chapters follow spine order, not nav order; the nav only supplies labels and
 * levels, and an anchor that does not resolve to a spine chapter is dropped
 * (a nav may also link a cover page or an external site). When a chapter's
 * body cannot be decoded, that chapter is kept with an empty `html` and a
 * warning, so one broken document cannot cost the whole book.
 *
 * @param bytes - the archive.
 * @param filePath - absolute path on disk, used only for the title fallback.
 * @returns response body: `ok: true` plus title/author/language/toc/chapters/css/images.
 * @throws {ArchiveError} 415 when the archive cannot produce a book, 413 when it expands past the cap.
 */
function parseEpubArchive(bytes: Uint8Array, filePath: string): EpubProjection {
  const warnings: string[] = []

  let expandedBytes = 0
  let expansionExceeded = false
  /* The filter runs on the central directory, before any entry is inflated, so
   * a zip bomb is refused without its payload ever reaching memory. */
  const rawEntries = unzipArchive(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), entry => {
    expandedBytes += entry.originalSize
    if (expandedBytes > MAX_EXPANDED_BYTES) {
      expansionExceeded = true
      return false
    }
    return true
  })
  if (expansionExceeded) {
    throw archiveError(`archive expands to more than ${MAX_EXPANDED_BYTES} bytes`, 413)
  }
  const index = indexEntries(rawEntries)
  if (entryBytes(index, 'mimetype') === undefined) warnings.push('mimetype entry missing from archive')

  const opfPath = findPackageDocument(index, warnings)
  const opfBytes = entryBytes(index, opfPath)
  if (opfBytes === undefined) throw archiveError(`package document ${opfPath} is missing from the archive`)
  const opf = decodeDocument(opfBytes)
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''
  const pkg = parsePackageDocument(opf)

  const navPath = findNavigationPath(index, opfDir, pkg)
  let navEntries: NavEntry[] = []
  if (navPath === undefined) {
    warnings.push('navigation document not found; TOC generated from the spine')
  } else {
    /* `findNavigationPath()` only returns a path whose entry exists. */
    const navSource = decodeDocument(entryBytes(index, navPath) as Uint8Array)
    navEntries = parseNavigationDocument(navSource)
  }

  // A nav link is relative to the nav document (EPUB 3, §5.1), which is only
  // the OPF directory in the common layout. Both bases are tried, so a nav in
  // its own folder resolves, and so does a producer that wrongly wrote its
  // links relative to the OPF.
  const navDir = navPath === undefined || !navPath.includes('/')
    ? opfDir
    : navPath.slice(0, navPath.lastIndexOf('/'))
  const navBases = navDir === opfDir ? [opfDir] : [navDir, opfDir]

  /** nav labels keyed by resolved chapter path */
  const navTitles = new Map<string, string | undefined>()
  for (const entry of navEntries) {
    for (const base of navBases) {
      const entryName = resolveHref(base, entry.href)
      if (entryName !== undefined && !navTitles.has(entryName)) navTitles.set(entryName, entry.title)
    }
  }

  const chapters: BookChapter[] = []
  for (const idref of pkg.idrefs) {
    const item = pkg.byId.get(idref)
    if (item === undefined) continue
    const entryName = resolveHref(opfDir, item.href)
    if (entryName === undefined) {
      warnings.push(`spine item ${idref} points outside the archive`)
      continue
    }
    const documentBytes = entryBytes(index, entryName)
    if (documentBytes === undefined) {
      warnings.push(`spine item ${idref} points at the missing entry ${entryName}`)
      continue
    }
    if (!isContentDocument(item, entryName)) continue

    const number = chapters.length + 1
    const id = `ch${String(number).padStart(3, '0')}`
    let source: string | undefined
    let html = ''
    try {
      source = decodeDocument(documentBytes)
      html = bodyFragment(source)
    } catch {
      source = undefined
      warnings.push(`chapter ${id} unparsable`)
    }
    chapters.push({
      id,
      number,
      title: navTitles.get(entryName) ?? (source === undefined ? undefined : firstHeadingText(source)),
      html,
      path: entryName,
    })
  }
  if (chapters.length === 0) throw archiveError('the spine declares no readable chapter')

  // `id` is the chapter's position in the spine, so the TOC and the chapter list
  // agree without the client having to match hrefs.
  const chapterByPath = new Map<string, BookChapter>()
  for (const chapter of chapters) if (!chapterByPath.has(chapter.path)) chapterByPath.set(chapter.path, chapter)

  const toc: Array<{ id: string; title: string; level: number; href: string }> = []
  for (const entry of navEntries) {
    let matched: { chapter: BookChapter; entryName: string } | undefined
    for (const base of navBases) {
      const entryName = resolveHref(base, entry.href)
      if (entryName === undefined) continue
      const chapter = chapterByPath.get(entryName)
      if (chapter !== undefined) {
        matched = { chapter, entryName }
        break
      }
    }
    if (matched === undefined) continue
    const { chapter, entryName } = matched
    toc.push({
      id: chapter.id,
      title: entry.title ?? chapter.title ?? `Chapter ${chapter.number}`,
      level: entry.level,
      href: entryName,
    })
  }
  if (toc.length === 0) {
    if (navEntries.length > 0) warnings.push('navigation document lists no spine chapter; TOC generated from the spine')
    for (const chapter of chapters) {
      toc.push({
        id: chapter.id,
        title: chapter.title ?? `Chapter ${chapter.number}`,
        level: 1,
        href: chapter.path,
      })
    }
  }

  // CSS: every text/css manifest item, manifest order, newline separated.
  const cssParts: string[] = []
  for (const item of pkg.items) {
    if (item.mediaType !== 'text/css') continue
    const entryName = resolveHref(opfDir, item.href)
    const cssBytes = entryBytes(index, entryName)
    if (cssBytes !== undefined) cssParts.push(decodeDocument(cssBytes))
  }

  const images: Array<{ href: string; mediaType: string; data: string }> = []
  let skippedImages = 0
  let inlinedImageBytes = 0
  let imagesTruncated = false
  for (const item of pkg.items) {
    if (!item.mediaType.startsWith('image/')) continue
    const entryName = resolveHref(opfDir, item.href)
    const imageBytes = entryBytes(index, entryName)
    if (entryName === undefined || imageBytes === undefined) continue
    if (imageBytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
      skippedImages += 1
      continue
    }
    if (inlinedImageBytes + imageBytes.byteLength > MAX_INLINE_IMAGES_BYTES) {
      imagesTruncated = true
      break
    }
    inlinedImageBytes += imageBytes.byteLength
    images.push({ href: entryName, mediaType: item.mediaType, data: imageDataUrl(item.mediaType, imageBytes) })
  }

  const firstNavTitle = navEntries.find(entry => entry.title !== undefined)?.title
  const title = pkg.titles[0] ?? firstNavTitle ?? path.basename(filePath, path.extname(filePath))
  const book: EpubProjection = {
    ok: true,
    title,
    author: pkg.creators[0] ?? '',
    language: pkg.languages[0] ?? 'und',
    toc,
    chapters: chapters.map(chapter => ({
      id: chapter.id,
      title: chapter.title ?? `Chapter ${chapter.number}`,
      html: chapter.html,
      href: chapter.path,
    })),
    css: cssParts.join('\n'),
    images,
  }
  if (skippedImages > 0) book.skippedImages = skippedImages
  if (imagesTruncated) book.imagesTruncated = true
  if (warnings.length > 0) book.warnings = warnings
  return book
}

/* -------------------------------------------------------------------------- */
/* Request / response plumbing                                               */
/* -------------------------------------------------------------------------- */


/**
 * Build a JSON Fetch response.
 *
 * @param status - HTTP status.
 * @param body - JSON-serializable body.
 * @returns response with the JSON content type.
 */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Parse the request URL the webserver handed over.
 *
 * @param request - Fetch request built by the webserver.
 * @returns parsed URL, or `undefined` when the request carries none.
 */
function requestUrl(request: Request): URL | undefined {
  try {
    return new URL(request.url)
  } catch {
    return undefined
  }
}
/* -------------------------------------------------------------------------- */
/* Session working directories                                               */
/* -------------------------------------------------------------------------- */

/** One Host-service method, as this module is willing to call it. */
type HostMethod = (...args: unknown[]) => unknown

/**
 * The named method of one Host service, when that service really serves it.
 *
 * Keeps the JS's `typeof x.method === 'function'` guard while giving the call a
 * type, and returns a wrapper that calls the method **on its service**: the JS
 * always called `service.method(...)`, and a Host service is normally a class
 * instance whose methods read `this` (or a `#private` field). Storing the bare
 * function instead would detach it, and every such method would throw.
 *
 * @param value - candidate service (usually from {@link hostService}).
 * @param name - method name.
 * @returns a bound caller, or undefined when the method is not a function.
 */
function methodOf(value: unknown, name: string): HostMethod | undefined {
  const method = recordOf(value)[name]
  if (typeof method !== 'function') return undefined
  const call = method as HostMethod
  return (...args: unknown[]): unknown => call.apply(value, args)
}

/**
 * Read one Host service without assuming it is there.
 *
 * `ctx.get(name)` is how a Host plugin reaches a service it did not declare in
 * `inject`; the plain-property read is a descriptor read, so a Cordis getter is
 * never invoked (a getter would throw for a name this fiber did not inject,
 * which is the opposite of the "is it installed?" question being asked).
 *
 * @param ctx - plugin context.
 * @param name - service name.
 * @returns the service, or `undefined`.
 */
function hostService(ctx: PluginContext | null | undefined, name: string): unknown {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    } catch {
      // "not provided in this deployment" is the normal answer here.
    }
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(ctx, name)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(ctx, name)
    if (descriptor === undefined || !('value' in descriptor)) return undefined
    const direct: unknown = descriptor.value
    return direct === undefined || direct === null ? undefined : direct
  } catch {
    return undefined
  }
}

/** One Session's working directory, or why it could not be read. */
export type SessionDirectoryResult =
  | { directory: string; error?: undefined; status?: undefined }
  | { directory?: undefined; error: string; status?: number }

/**
 * Resolve the absolute working directory one Session's relative paths are
 * rooted at.
 *
 * The Host contract is two services deep: `ctx.sessions.get(sessionId)` finds a
 * *live* session, and `ctx.workingDirectory.get(session)` reads its committed
 * directory without touching the filesystem (`api-catalog`: `get(session:
 * Session): string`). The Session header's `cwd` is the fallback, because a
 * session started before the working-directory service existed still records
 * where it was created. Nothing here guesses: a Session this Host does not know
 * is reported as unknown so the route can answer 404 rather than call some
 * other directory "close enough".
 *
 * @param ctx - plugin context carrying `sessions` and `workingDirectory`.
 * @param sessionId - Session the relative path belongs to.
 * @returns the root, or why it could not be read.
 */
function lookupSessionDirectory(ctx: PluginContext, sessionId: string): SessionDirectoryResult {
  const sessionsGet = methodOf(hostService(ctx, 'sessions'), 'get')
  if (sessionsGet === undefined) {
    return {
      status: 500,
      error: 'this Host serves no "sessions" lookup, so a relative path cannot be resolved; send an absolute path',
    }
  }
  let session: unknown
  try {
    session = sessionsGet(sessionId)
  } catch (error) {
    return { status: 500, error: `cannot look up session "${sessionId}": ${errorMessage(error)}` }
  }
  if (session === undefined || session === null) return { status: 404, error: `unknown session: ${sessionId}` }
  let directory: unknown
  const directoryGet = methodOf(hostService(ctx, 'workingDirectory'), 'get')
  if (directoryGet !== undefined) {
    try {
      directory = directoryGet(session)
    } catch {
      directory = undefined
    }
  }
  if (typeof directory !== 'string' || directory === '') {
    const record = recordOf(session)
    const header = record.header !== null && typeof record.header === 'object' ? recordOf(record.header) : undefined
    directory = header !== undefined && typeof header.cwd === 'string' ? header.cwd : ''
  }
  if (directory === '') return { status: 404, error: `session "${sessionId}" has no working directory` }
  // The block above only ever assigns a string, but TypeScript's flow analysis
  // does not carry that guarantee through the conditional assignment, so the
  // invariant is stated here instead of changing the runtime path.
  const resolved = directory as string
  if (!path.isAbsolute(resolved)) {
    return { status: 500, error: `session "${sessionId}" reports a non-absolute working directory` }
  }
  return { directory: resolved }
}

/**
 * Session-directory lookup the `/epub` route uses.
 *
 * Module-level so a test can replace the "ask the Host which directory this
 * Session owns" step without standing up a Host: everything else — the shape
 * checks, the containment check, the suffix gate, the archive caps — stays the
 * real implementation. {@link setSessionDirectoryLookup} is the only way to
 * change it, and passing no function restores the default.
 */
export type SessionDirectoryLookup = (ctx: PluginContext, sessionId: string) => SessionDirectoryResult

/** The lookup {@link resolveEpubPath} uses; the real Host walk unless a test replaced it. */
let sessionDirectoryLookup: SessionDirectoryLookup = lookupSessionDirectory

/**
 * Replace the Session-directory lookup (test seam).
 *
 * @param lookup - the replacement, or nothing to restore the default.
 */
export function setSessionDirectoryLookup(lookup: SessionDirectoryLookup | null | undefined): void {
  sessionDirectoryLookup = typeof lookup === 'function' ? lookup : lookupSessionDirectory
}

/**
 * Whether `target` is `base` or lives under it.
 *
 * Comparison is case-insensitive on Windows, where `<workspace>` and `<Workspace>`
 * name the same directory and a case-sensitive prefix test would reject a valid path.
 *
 * @param base - directory the path must stay inside.
 * @param target - resolved absolute path.
 * @returns true when the target is contained.
 */
function isInsideDirectory(base: string, target: string): boolean {
  const fold = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value)
  const root = fold(base.replace(/[\\/]+$/, ''))
  const value = fold(target)
  return value === root || value.startsWith(`${root}${path.sep}`)
}

/** The absolute target one `/epub` request names, or the refusal. */
type EpubPathResolution =
  | { path: string; error?: undefined; status?: undefined }
  | { path?: undefined; error: string; status: number }

/**
 * Resolve the `path` one `/epub` request names.
 *
 * Three shapes, in the order the client can produce them:
 *   - an absolute path: taken as given (this is what a file outside the
 *     workspace produces, and what every existing caller sends);
 *   - a relative path plus `sessionId`: joined to that Session's working
 *     directory, then required to stay inside it;
 *   - a relative path alone: refused with an explanation, because resolving it
 *     against the host process' cwd is precisely the bug this replaced.
 *
 * @param ctx - plugin context, for the Session lookup.
 * @param rawPath - the `path` query value.
 * @param rawSessionId - the `sessionId` query value.
 * @returns the absolute target, or the refusal.
 */
function resolveEpubPath(
  ctx: PluginContext,
  rawPath: string | null,
  rawSessionId: string | null,
): EpubPathResolution {
  if (typeof rawPath !== 'string' || rawPath === '') return { status: 400, error: 'path is required' }
  if (rawPath.includes('..')) return { status: 400, error: 'path must not contain ".."' }
  if (path.isAbsolute(rawPath)) return { path: path.resolve(rawPath) }
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId === '') {
    return {
      status: 400,
      error: 'path is relative; add sessionId=<session id> so the Host can resolve it against that Session\'s '
        + 'working directory, or send an absolute path',
    }
  }
  const resolved = sessionDirectoryLookup(ctx, sessionId)
  if (typeof resolved.directory !== 'string' || resolved.directory === '') {
    return { status: typeof resolved.status === 'number' ? resolved.status : 500, error: resolved.error ?? 'unknown session' }
  }
  if (!path.isAbsolute(resolved.directory)) {
    return { status: 500, error: `session "${sessionId}" reports a non-absolute working directory` }
  }
  const target = path.resolve(resolved.directory, rawPath)
  if (!isInsideDirectory(resolved.directory, target)) {
    return { status: 400, error: `path must stay inside the working directory of session "${sessionId}"` }
  }
  return { path: target }
}

/* -------------------------------------------------------------------------- */
/* Small shared helpers                                                      */
/* -------------------------------------------------------------------------- */

/**
 * One untrusted value as a decoded-JSON record.
 *
 * This is the JS's `value !== null && typeof value === 'object'` test, spelled
 * once: every service record, job result and parsed document in this file goes
 * through it before a field is read.
 *
 * @param value - untrusted value.
 * @returns the value as a record, or `{}` for anything else.
 */
function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}


/**
 * Coerce a value to a whole non-negative number.
 *
 * @param value - candidate.
 * @param fallback - used when the candidate is not finite.
 * @returns rounded count, or the fallback's rounded count, or 0.
 */
function wholeNumber(value: unknown, fallback: unknown = 0): number {
  const number = Number(value)
  if (Number.isFinite(number)) return Math.max(0, Math.round(number))
  const spare = Number(fallback)
  return Number.isFinite(spare) ? Math.max(0, Math.round(spare)) : 0
}

/**
 * Require one non-empty string argument.
 *
 * @param value - candidate.
 * @param key - field name, for the message.
 * @returns the string.
 * @throws {Error} when the value is not a non-empty string.
 */
function requireString(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`pdf2epub: "${key}" must be a non-empty string`)
  return value
}

/**
 * Require an array of non-empty strings.
 *
 * @param value - candidate.
 * @param key - field name, for the message.
 * @returns the strings.
 * @throws {Error} when the value is not such an array.
 */
function requireStringArray(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new Error(`pdf2epub: "${key}" must be an array of provider/model strings`)
  return value.map((item: unknown, index: number) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`pdf2epub: "${key}[${index}]" must be a non-empty provider/model string`)
    }
    return item
  })
}

/**
 * Require a finite number.
 *
 * @param value - candidate.
 * @param key - field name, for the message.
 * @returns the number.
 * @throws {Error} when the value is not finite.
 */
function requireNumber(value: unknown, key: string): number {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`pdf2epub: "${key}" must be a number`)
  return number
}

/**
 * Require one output path returned by the pipeline.
 *
 * @param value - candidate.
 * @param key - field name, for the message.
 * @returns absolute path.
 * @throws {Error} when the pipeline returned nothing usable.
 */
function requireOutputPath(value: unknown, key: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`pdf2epub: conversion finished without a ${key}`)
  }
  return path.resolve(value)
}

/**
 * Read an error's message without assuming it is an `Error`.
 *
 * @param error - thrown value.
 * @returns message text.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
