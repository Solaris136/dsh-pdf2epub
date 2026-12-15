/**
 * The agent-driven page service behind the `pdf2epub_*` tools.
 *
 * This module performs NO model call. It owns everything a page needs that a
 * model cannot do deterministically:
 *
 *   - `begin`    - resolve the input, page selection and settings; write a run.
 *   - `status`   - report cached / pending / failed pages, so the main session
 *                  can decide how many subagents to start and over which pages.
 *   - `page`     - return one page's input: the rendered page image (or the
 *                  text-layer lines), the per-page prompt, and the context the
 *                  model needs to transcribe it.
 *   - `submit`   - validate one page's block list, run the sentinels, crop the
 *                  figures and write the page cache; a rejected page comes back
 *                  with the retry note instead of entering the book.
 *   - `assemble` - require every selected page to be cached, then run the
 *                  existing deterministic assembly and write the three artifacts.
 *
 * The page cache format lives in `src/pipeline.ts`, so a page transcribed by one
 * agent session and a page transcribed by another are interchangeable cache
 * hits.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { buildEpub } from '../epub/build.js'
import { parseRoute } from '../host/bridge.js'
import { buildChapters, findSuspectedTypos, flattenPages, renderChapterHtml, type Chapter, type FlatBlock } from '../model/assemble.js'
import {
  DROP_TYPES,
  countableCharacters,
  normalizeBlock,
  plainBlock,
  type NormalizedBlock,
} from '../model/blocks.js'
import { resolvePageRecord, type PageCandidate } from '../model/gate.js'
import {
  retryNote,
  textTranscriptionPrompt,
  transcriptionPrompt,
} from '../model/prompt.js'
import { emptyLedger } from '../model/usage.js'
import { blocksFromTextLayer } from '../model/textblocks.js'
import { assessTextLayer, openPdf, type PdfBlock, type PdfHandle } from '../pdf/index.js'
import {
  BLANK_PAGE_INK_RATIO,
  FIGURE_DPI,
  MAX_EFFECTIVE_DPI,
  MAX_PAGES,
  bookDirectoryName,
  bookIdToUuid,
  buildReport,
  errorText,
  figureWarning,
  firstMetadataText,
  inputFingerprint,
  pageCacheable,
  pageTail,
  prepareBookDirectory,
  readPageEntry,
  renderCoverImage,
  resolveModified,
  resolvePageSelection,
  settingsFingerprint,
  textLinesOf,
  writePageEntry,
  type CoverImage,
  type FigureAsset,
  type CacheEntry,
  type PageCache,
  type PageFigure,
  type PageImageSize,
  type PageRecord,
  type StoredBlock,
} from '../pipeline.js'
import type { ModelRoute } from '../types/host.js'
import type { FootnotePlacement, ResolvedConfig } from '../types/plugin.js'
import { currentOcrKey, syncOcrCredentials } from '../host/ocr-credentials.js'
import {
  allocateRun,
  readOutcome,
  readRun,
  writeJsonAtomic,
  writeOutcome,
  writeRun,
  type PageOutcome,
  type RunSettings,
} from './run.js'

/* -------------------------------------------------------------------------- */
/* Host seam and small helpers                                                */
/* -------------------------------------------------------------------------- */

/** The Host services the page service actually uses (never `llm.stream`). */
export interface ServiceHost {
  attachments: {
    saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown>
  }
  /**
   * Capability metadata only. `begin` asks whether the chosen route advertises
   * image input; no generation request is ever made from this plugin.
   */
  llm?: {
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ inputModalities?: readonly string[] } | null | undefined>
  }
}

/** A model route and its `provider/model` label. */
interface ResolvedModel {
  label: string
  route: ModelRoute
}

/** The label a model-free run records: nothing read the pages but the OCR path. */
export const OCR_MODEL_LABEL = 'ocr'

/** The synthetic route stored for an OCR run, so the report keeps its shape. */
const OCR_MODEL_ROUTE: ModelRoute = { provider: 'ocr', model: 'ocr' }

/** True when a run was opened without a model route. */
function isOcrModel(label: string): boolean {
  return label === OCR_MODEL_LABEL
}

/** The route a run recorded, including the model-free {@link OCR_MODEL_LABEL}. */
function routeOf(label: string): ModelRoute {
  return isOcrModel(label) ? OCR_MODEL_ROUTE : parseRoute(label)
}

/**
 * Resolve the route `begin` was asked for.
 *
 * An omitted model ALWAYS means the OCR route: the configured primary model
 * is deliberately not consulted, because a caller who did not name a vision
 * model asked for the cheap deterministic path (and the page cache is keyed
 * by the label, so silently switching routes would strand cached pages).
 * Vision transcription only happens when a route is passed explicitly.
 *
 * @param options - call arguments.
 * @param _config - plugin settings (kept for symmetry with the other resolvers).
 * @returns parsed route, or the OCR sentinel when none was named.
 * @throws when the named route is not `provider/model`.
 */
function resolveModel(options: BeginOptions, _config: ResolvedConfig): ResolvedModel {
  const label = String(options.model ?? '').trim()
  // No route is not an error: the page text can come from the OCR path, which
  // needs no model at all. The run still records a label, because the cache
  // directory and the page records have to say what produced the text.
  if (label === '' || isOcrModel(label)) return { label: OCR_MODEL_LABEL, route: OCR_MODEL_ROUTE }
  const route = parseRoute(label)
  return { label: `${route.provider}/${route.model}`, route }
}

/** Clamp a number into a range, falling back when it is not finite. */
function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** A page's own text is usable as the model's input, at the same thresholds as the pipeline. */
function pageTextOnly(settings: RunSettings, baseline: { blocks: PdfBlock[]; text: string }): boolean {
  if (!settings.textLayer) return false
  const assessment = assessTextLayer(baseline.blocks, baseline.text)
  if (!assessment.usable) return false
  const total = textLinesOf(baseline.blocks).reduce((sum, line) => sum + line.text.length, 0)
  return total <= 12000
}

/**
 * Whether a scanned page can be read through the OCR API in this run.
 *
 * The page service never calls OCR: the agent renders the pages and runs
 * `ocr-source.py`, because a whole book's pages through a cloud service is the
 * same kind of long-running work as reading them with a model, and blocking a
 * tool call on it would be the wrong shape. What the agent cannot guess is
 * whether a key exists, so `begin` reports exactly that - never the key.
 *
 * A key set on the plugin page is the only route - there is no environment
 * variable to drift out of sync with what the page shows.
 *
 * @param config - resolved plugin settings.
 * @returns readiness plus one line of guidance.
 */
function beginOcr(config: ResolvedConfig): { ready: boolean; note: string } {
  // The key is volatile: read it through its live handle and refresh the file the
  // OCR script reads, so an edit made after the plugin started still lands before
  // the agent runs `ocr-source.py`.
  const key = currentOcrKey(config)
  syncOcrCredentials(key)
  if (key !== '') {
    return {
      ready: true,
      note: 'scans: run render-pages.mjs then ocr-source.py and submit the blocks; '
        + 'pdf2epub_page would otherwise hand you the page image',
    }
  }
  return {
    ready: false,
    note: 'no OCR API key yet: a scanned page comes back from pdf2epub_page as an image to transcribe '
      + '(set the key on the plugin page to switch scans to OCR)',
  }
}

/**
 * Deterministic running-head hints for the whole run.
 *
 * The old pipeline seeded these from the first few serial pages. Agent-driven
 * runs have no guaranteed order, so `begin` samples the text layer of a bounded
 * prefix instead: a line printed on three or more sampled pages is furniture far
 * more often than it is prose. A scan has no text layer, so it simply gets none.
 *
 * @param pdf - open document.
 * @param indices - 0-based pages of the selection.
 * @returns up to eight repeated short lines.
 */
async function furnitureHints(pdf: PdfHandle, indices: readonly number[]): Promise<string[]> {
  const counts = new Map<string, number>()
  for (const index of indices.slice(0, 16)) {
    let page
    try {
      page = pdf.extractPageTextDetailed(index)
    } catch {
      continue
    }
    for (const block of page.blocks) {
      const lines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : [block]
      for (const line of lines) {
        const text = String(line.text ?? '').replace(/\s+/g, ' ').trim()
        if (text.length < 2 || text.length > 40) continue
        counts.set(text, (counts.get(text) ?? 0) + 1)
      }
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 3)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([text]) => text)
}

/** One page in the run's selection. */
function assertSelected(settings: RunSettings, page: unknown): number {
  if (!Number.isInteger(page) || (page as number) < 1 || (page as number) > settings.pages) {
    throw new Error(`pdf2epub: page must be an integer between 1 and ${settings.pages}`)
  }
  const number = page as number
  if (!settings.selection.includes(number)) {
    throw new Error(`pdf2epub: page ${number} is not in this run's selection `
      + `(${settings.selectionInfo === null ? 'whole document' : 'a page expression was given at begin'})`)
  }
  return number
}

/** The cache identity of a run. */
function cacheOf(settings: RunSettings): PageCache {
  return {
    dir: settings.pageDir,
    inputKey: settings.inputKey,
    dpi: settings.dpi,
    model: settings.model,
  }
}

/**
 * Drop one page entry, so the page can be transcribed again.
 *
 * The cache is otherwise append-only: `submit` treats a cached page as final,
 * which is exactly what lets a run be resumed without paying twice, and exactly
 * what made a single mis-read character unfixable from the tool surface. Only the
 * deliberate `redo` of {@link page} calls this.
 *
 * The five-digit filename is the convention `cacheFile()` in `../pipeline.js`
 * writes. It is repeated here instead of exported from there because this module
 * is loaded through a cache-busting URL while `pipeline.js` is not: a new export
 * there would only reach a running plugin after a process restart. The service
 * test drives the redo path end to end, so the two conventions drifting apart
 * fails a test rather than a book.
 *
 * @param cache - cache identity.
 * @param pageIndex - 0-based page index.
 * @returns true when an entry was removed.
 */
async function forgetPage(cache: PageCache, pageIndex: number): Promise<boolean> {
  try {
    await unlink(path.join(cache.dir, `${String(pageIndex + 1).padStart(5, '0')}.json`))
    return true
  } catch {
    return false
  }
}

/**
 * The page-cache entry this run may replay, or null.
 *
 * `textLayer: false` is the escape hatch for a book whose text layer reads
 * plausibly but wrongly. A page cached from that layer must NOT satisfy it, or
 * the switch would hand back exactly the text the caller asked to stop using.
 * The entry is left on disk (not deleted): turning the switch back on should
 * reuse it, and a fresh transcription overwrites it in place.
 */
function usableCache(settings: RunSettings, entry: CacheEntry | null): CacheEntry | null {
  if (entry === null) return null
  if (settings.textLayer === false && entry.page.source === 'text-layer') return null
  return entry
}

/* -------------------------------------------------------------------------- */
/* begin                                                                      */
/* -------------------------------------------------------------------------- */

/** Arguments of `pdf2epub_begin`. */
export interface BeginOptions {
  input: string
  outputDir?: string
  model?: string
  dpi?: number
  pages?: string
  excludePages?: string
  title?: string
  author?: string
  publisher?: string
  language?: string
  splitLevel?: number
  footnotePlacement?: FootnotePlacement
  footnoteLinks?: boolean
  textLayer?: boolean
  cover?: boolean
}

/** What `pdf2epub_begin` returns. */
export interface BeginResult {
  runId: string
  input: string
  pages: number
  selectedPages: number
  pendingPages: number
  cachedPages: number
  bookDir: string
  cacheDir: string
  model: string
  dpi: number
  requestedDpi: number
  /** The page expressions and the pages they resolved to, or null for a whole-book run. */
  selection: { pages: string | null; excludePages: string | null; resolved: number[] } | null
  /**
   * The two system prompts. They are static, so they are returned once here
   * instead of on every page - a subagent is given the one matching its input.
   */
  system: { image: string; text: string }
  furniture: string[]
  /**
   * How a scan will be read in this run.
   *
   * The page service never calls OCR itself - it only says whether an API key is
   * configured, so the agent knows whether a scanned page should go through
   * render + OCR first or straight to the vision model. The key itself is
   * deliberately absent: this object is model context.
   */
  ocr: { ready: boolean; note: string }
  warnings: string[]
  createdAt: string
}

/**
 * Start one conversion run.
 *
 * @param host - attachment service (and the optional capability probe).
 * @param config - resolved plugin settings.
 * @param options - validated call arguments.
 * @param signal - caller cancellation.
 * @returns the run token and everything the caller needs to schedule it.
 */
export async function begin(
  host: ServiceHost,
  config: ResolvedConfig,
  options: BeginOptions,
  signal?: AbortSignal,
): Promise<BeginResult> {
  const inputPath = path.resolve(options.input)
  const info = await stat(inputPath).catch(() => null)
  if (info === null || !info.isFile()) throw new Error(`PDF not found: ${inputPath}`)

  const outputDir = path.resolve(options.outputDir ?? config.outputDir ?? path.dirname(inputPath))
  await mkdir(outputDir, { recursive: true })

  const model = resolveModel(options, config)
  const requestedDpi = clamp(options.dpi, 72, 300, 150)
  const dpi = Math.min(requestedDpi, MAX_EFFECTIVE_DPI)
  const inputKey = inputFingerprint(inputPath, info)
  const bookId = createHash('sha256').update(inputPath).digest('hex').slice(0, 12)
  const baseName = path.basename(inputPath, path.extname(inputPath))
  const outputName = bookDirectoryName(baseName)
  const bookDir = path.join(outputDir, outputName)
  if (bookDir === inputPath) {
    throw new Error(`pdf2epub: the artifact directory would be the input file itself (${bookDir}); `
      + 'rename the PDF, or pass an "outputDir" to put this book\'s files somewhere else')
  }

  const pdf = await openPdf(inputPath)
  try {
    if (pdf.pageCount > MAX_PAGES) {
      throw new Error(`document has ${pdf.pageCount} pages, above the ${MAX_PAGES} page ceiling`)
    }
    const documentInfo = pdf.info()
    const title = firstMetadataText(options.title, documentInfo.title, baseName) || baseName
    const author = firstMetadataText(options.author, documentInfo.author) || undefined
    const documentRecord = documentInfo as unknown as Record<string, unknown>
    const publisher = firstMetadataText(options.publisher, documentRecord.publisher) || undefined
    const language = options.language ?? 'zh-CN'
    const modified = resolveModified(undefined, info)
    const selection = resolvePageSelection(
      { input: inputPath, pages: options.pages, excludePages: options.excludePages },
      pdf.pageCount,
    )
    const furniture = await furnitureHints(pdf, selection.indices)
    const settingsKey = settingsFingerprint(dpi, model.route)
    const pageDir = path.join(bookDir, 'pages', settingsKey)
    const imagesDir = path.join(bookDir, 'images')
    const layoutWarning = await prepareBookDirectory({
      bookDir,
      pageDir,
      imagesDir,
      legacyPagesDir: path.join(outputDir, `.pdf2epub-${inputKey}`, 'pages'),
    })
    const warnings: string[] = layoutWarning === null ? [] : [layoutWarning]

    // Capability metadata only: a route that explicitly declares no image input
    // would silently receive a text placeholder instead of the page, which no
    // sentinel downstream could tell from a model that ignored the picture.
    let capabilityProblem: string | null = null
    // An OCR run has no route to ask about: the pages are expected from the
    // layout parser, and an image block would cost the very tokens this mode
    // exists to save.
    if (!isOcrModel(model.label) && host.llm?.resolveModelInfo !== undefined) {
      try {
        const capability = await host.llm.resolveModelInfo(model.route.provider, model.route.model, signal)
        const modalities = capability?.inputModalities
        if (Array.isArray(modalities) && !modalities.includes('image')) {
          capabilityProblem = `${model.label} does not accept image input `
            + `(inputModalities: ${modalities.length === 0 ? 'none' : modalities.join(', ')}); `
            + 'choose a vision model for pages that need an image'
        }
      } catch (error) {
        warnings.push(`could not verify that ${model.label} accepts image input: ${errorText(error).slice(0, 200)}`)
      }
    }
    if (capabilityProblem !== null) throw new Error(capabilityProblem)

    const run = allocateRun(bookDir)
    await mkdir(run.pageOutcomeDir, { recursive: true })
    const settings: RunSettings = {
      version: 1,
      id: run.token,
      input: inputPath,
      inputKey,
      bookId,
      outputDir,
      bookDir,
      outputName,
      alongsideInput: path.resolve(outputDir) === path.resolve(path.dirname(inputPath)),
      title,
      ...(author === undefined ? {} : { author }),
      ...(publisher === undefined ? {} : { publisher }),
      language,
      modified,
      requestedDpi,
      dpi,
      model: model.label,
      pages: pdf.pageCount,
      selection: selection.pages,
      selectionInfo: selection.info,
      pageDir,
      imagesDir,
      runDir: run.runDir,
      furniture,
      textLayer: options.textLayer ?? true,
      splitLevel: clamp(options.splitLevel, 1, 6, 2),
      footnotePlacement: options.footnotePlacement ?? 'chapter',
      footnoteLinks: options.footnoteLinks ?? true,
      cover: options.cover === true,
      createdAt: Date.now(),
      warnings,
    }
    await writeRun(settings)

    const cache = cacheOf(settings)
    let cached = 0
    for (const page of selection.pages) {
      if (usableCache(settings, await readPageEntry(cache, page - 1)) !== null) cached += 1
    }
    const imageSystem = transcriptionPrompt({ pageNumber: 1, totalPages: pdf.pageCount }).system
    const textSystem = textTranscriptionPrompt({ pageNumber: 1, totalPages: pdf.pageCount, lines: [] }).system
    const ocr = beginOcr(config)
    if (isOcrModel(model.label) && !ocr.ready) {
      warnings.push('this run names no model route and no OCR key is set: a page without a text layer has '
        + 'no channel to be transcribed; set the OCR key on the plugin page, or pass "model"')
    }
    return {
      runId: run.token,
      input: inputPath,
      pages: pdf.pageCount,
      selectedPages: selection.pages.length,
      pendingPages: selection.pages.length - cached,
      cachedPages: cached,
      bookDir,
      cacheDir: pageDir,
      model: model.label,
      dpi,
      requestedDpi,
      selection: selection.info,
      system: { image: imageSystem, text: textSystem },
      furniture,
      // A token from the plugin page or from the environment both count; the
      // engine has to be switched on either way.
      ocr,
      warnings,
      createdAt: new Date(settings.createdAt).toISOString(),
    }
  } finally {
    pdf.close()
  }
}

/* -------------------------------------------------------------------------- */
/* status                                                                     */
/* -------------------------------------------------------------------------- */

/** What `pdf2epub_status` returns. */
export interface StatusResult {
  runId: string
  pages: number
  selected: number
  cached: number
  pending: number
  failed: number
  degraded: number
  blank: number
  ready: boolean
  failedPages: Array<{ page: number; failure: string | null; issues: string[] }>
  nextPages: number[]
  /**
   * The pending pages cut into `segment`-sized slices, ready to hand to a
   * `workflow` fan-out. Empty when `segment` was not asked for.
   */
  segments: Array<{ from: number; to: number; pages: number[] }>
  pendingTotal: number
  model: string
  cacheKey: string
}

/**
 * Report the run's progress as facts, never as a decision.
 *
 * @param host - unused; kept for a uniform tool seam.
 * @param config - resolved settings.
 * @param runId - token from `begin`.
 * @param limit - cap on `nextPages`.
 * @param segment - when >= 2, also cut the pending pages into slices that size
 *   (a slice is one `pdf2epub_page` / `pdf2epub_submit` batch, sized by the
 *   caller; there is no batch cap).
 * @returns counts and the first pending pages.
 */
export async function status(
  _host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
  limit = 100,
  segment = 0,
): Promise<StatusResult> {
  const settings = await readRun(runId)
  const cache = cacheOf(settings)
  let cached = 0
  let pending = 0
  let degraded = 0
  let blank = 0
  const failedPages: StatusResult['failedPages'] = []
  const nextPages: number[] = []
  const cap = Math.max(1, Math.min(500, Math.floor(limit) || 100))
  const slice = Number.isInteger(segment) && segment >= 2 ? segment : 0
  for (const page of settings.selection) {
    const entry = usableCache(settings, await readPageEntry(cache, page - 1))
    if (entry !== null) {
      cached += 1
      if (entry.page.degraded === true) degraded += 1
      if (entry.page.blank === true) blank += 1
      continue
    }
    const outcome = await readOutcome(settings, page)
    if (outcome !== null && outcome.status === 'failed') {
      failedPages.push({ page, failure: outcome.failure, issues: outcome.issues })
      continue
    }
    pending += 1
    if (nextPages.length < cap) nextPages.push(page)
  }
  const segments: StatusResult['segments'] = []
  if (slice > 0) {
    for (let index = 0; index < nextPages.length; index += slice) {
      const pages = nextPages.slice(index, index + slice)
      // A page selection can have gaps (`pages:"3,9"`), so a slice is a page list,
      // not a range: the end points stay as the readable label of the span.
      segments.push({ from: pages[0], to: pages[pages.length - 1], pages })
    }
  }
  return {
    runId,
    pages: settings.pages,
    selected: settings.selection.length,
    cached,
    pending,
    failed: failedPages.length,
    degraded,
    blank,
    ready: cached === settings.selection.length,
    failedPages: failedPages.slice(0, 100),
    nextPages,
    segments,
    pendingTotal: pending,
    model: settings.model,
    cacheKey: path.basename(settings.pageDir),
  }
}

/* -------------------------------------------------------------------------- */
/* page                                                                       */
/* -------------------------------------------------------------------------- */

/** What `pdf2epub_page` returns. */
export interface PageResult {
  runId: string
  page: number
  total: number
  cached: boolean
  mode: 'none' | 'text' | 'image' | 'ocr' | 'auto'
  prompt?: string
  image?: { attachment: unknown; width: number; height: number; bytes: number }
  /**
   * A blocks file the caller can hand straight back to `submit`, for pages the
   * plugin transcribed itself (`auto`). Never set on a page a model must read.
   */
  blocksPath?: string
  /** Non-whitespace characters the rule-based transcription produced. */
  chars?: number
  record?: { source: string; chars: number; ok: boolean; degraded: boolean; blank: boolean }
  previousTail?: { type: string; text: string } | null
  furniture?: string[]
  note?: string
}

/** Arguments that change how `pdf2epub_page` produces one page. */
export interface PageOptions {
  /**
   * Drop the cached answer for this page first, so it is rendered and
   * transcribed again. The only way to correct a page that is already in the
   * book; a no-op flag on a page that was never cached.
   */
  redo?: boolean
}

/** What `pdf2epub_page` returns for a batch of pages. */
export interface PageBatchResult {
  runId: string
  total: number
  pages: PageResult[]
}

/**
 * Return one page's input package.
 *
 * A cached page returns no image and no prompt: it is already in the book, and
 * the caller must only count it. A text-layer page returns the lines inside the
 * prompt (no image is rendered at all); a scanned page returns an image content
 * block that the Host hands to the calling model.
 *
 * @param host - attachment service for the page image.
 * @param config - resolved settings.
 * @param runId - token from `begin`.
 * @param page - 1-based document page.
 * @returns the page input.
 */
export async function page(
  host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
  pageNumber: number,
  options: PageOptions = {},
): Promise<PageResult> {
  const settings = await readRun(runId)
  const page = assertSelected(settings, pageNumber)
  const pageIndex = page - 1
  const cache = cacheOf(settings)
  // A redo is the one way a cached page becomes transcribable again. It drops the
  // entry first, so every branch below - cached shortcut, text layer, render -
  // takes the same path a never-seen page does. Without it the only way to correct
  // one character was to edit the cache JSON by hand off the tool surface.
  const redone = options.redo === true ? await forgetPage(cache, pageIndex) : false
  const entry = usableCache(settings, await readPageEntry(cache, pageIndex))
  if (entry !== null) {
    const record = entry.page
    return {
      runId,
      page,
      total: settings.pages,
      cached: true,
      mode: 'none',
      record: {
        source: record.source,
        chars: record.chars,
        ok: record.ok === true,
        degraded: record.degraded === true,
        blank: record.blank === true,
      },
      previousTail: null,
    }
  }

  const pdf = await openPdf(settings.input)
  try {
    const baseline = pdf.extractPageTextDetailed(pageIndex)
    const textOnly = pageTextOnly(settings, baseline)
    const previous = page - 1 >= 1 && settings.selection.includes(page - 1)
      ? pageTail(usableCache(settings, await readPageEntry(cache, page - 2))?.page)
      : null
    // A model-free run transcribes a typeset page by its own typography: the
    // size jumps, the gaps and the indents are all in the layer. The blocks are
    // written next to the run so the caller can submit them by path, which is
    // what keeps a 700-page book from paying for its own text twice.
    if (textOnly && isOcrModel(settings.model)) {
      const layout = blocksFromTextLayer(baseline.blocks)
      const proposal = path.join(settings.runDir, 'proposal', `${String(page).padStart(5, '0')}.json`)
      await mkdir(path.dirname(proposal), { recursive: true })
      await writeFile(proposal, `${JSON.stringify({ page, blocks: layout.blocks }, null, 1)}\n`, 'utf8')
      return {
        runId,
        page,
        total: settings.pages,
        cached: false,
        mode: 'auto',
        blocksPath: proposal,
        chars: countableCharacters(layout.blocks),
        previousTail: previous,
        furniture: settings.furniture,
        note: `rule-based transcription: no model read this page (${layout.blocks.length} block(s), `
          + `${layout.dropped} furniture line(s) dropped); submit the file with "blocksPath"`,
      }
    }
    if (textOnly) {
      const prompt = textTranscriptionPrompt({
        pageNumber: page,
        totalPages: settings.pages,
        lines: textLinesOf(baseline.blocks),
        previousTail: previous,
        furnitureHint: settings.furniture,
      })
      return {
        runId,
        page,
        total: settings.pages,
        cached: false,
        mode: 'text',
        prompt: prompt.user,
        previousTail: previous,
        furniture: settings.furniture,
        note: isOcrModel(settings.model)
          ? 'text-layer page in a model-free run: the lines are in the prompt; either transcribe them '
            + 'or send an empty answer and OCR this page instead'
          : 'text-layer page: no page image is attached; transcribe the lines in the prompt',
      }
    }
    // A model-free run has no vision channel by design. Attaching the image would
    // cost exactly the image tokens this mode exists to avoid, so the page comes
    // back as an instruction instead of a picture.
    if (isOcrModel(settings.model)) {
      return {
        runId,
        page,
        total: settings.pages,
        cached: false,
        mode: 'ocr',
        previousTail: previous,
        furniture: settings.furniture,
        note: 'this run names no model route: render the pages with render-pages.mjs, run '
          + 'ocr-source.py --layout, then call pdf2epub_submit with "blocksPath"',
      }
    }
    const rendered = pdf.renderPage(pageIndex, { dpi: settings.dpi })
    const attachment = await host.attachments.saveImage({
      data: rendered.png,
      mediaType: 'image/png',
      name: `page-${String(page).padStart(5, '0')}.png`,
    })
    const prompt = transcriptionPrompt({
      pageNumber: page,
      totalPages: settings.pages,
      previousTail: previous,
      furnitureHint: settings.furniture,
    })
    return {
      runId,
      page,
      total: settings.pages,
      cached: false,
      mode: 'image',
      prompt: prompt.user,
      image: {
        attachment,
        width: rendered.width,
        height: rendered.height,
        bytes: rendered.png.length,
      },
      previousTail: previous,
      furniture: settings.furniture,
      note: 'the page image is attached as an image block; transcribe it and call pdf2epub_submit',
    }
  } finally {
    pdf.close()
  }
}

/* -------------------------------------------------------------------------- */
/* page (batch)                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Return the input packages of several pages in one call.
 *
 * The transcription itself is unchanged - this only removes round trips. Each
 * `page` call is a model turn, and a turn re-sends the whole conversation, so a
 * twenty-page segment paid for its own context twenty times: six pages in one
 * call and one `submitMany` after them cost two turns instead of twelve.
 *
 * Pages are produced in the order asked for, and a cached page inside the batch
 * still comes back with `cached: true` and no image, exactly as it does alone.
 *
 * @param host - attachment service for the page images.
 * @param config - resolved settings.
 * @param runId - token from `begin`.
 * @param pageNumbers - 1-based document pages, in reading order.
 * @param options - `redo` drops each page from the cache before rendering it.
 * @returns one result per page, in the order asked for.
 */
export async function pageMany(
  host: ServiceHost,
  config: ResolvedConfig,
  runId: string,
  pageNumbers: number[],
  options: PageOptions = {},
): Promise<PageBatchResult> {
  const pages: PageResult[] = []
  for (const pageNumber of pageNumbers) {
    pages.push(await page(host, config, runId, pageNumber, options))
  }
  const total = pages.find(result => Number.isInteger(result.total))?.total ?? 0
  return { runId, total, pages }
}

/* -------------------------------------------------------------------------- */
/* submit                                                                     */
/* -------------------------------------------------------------------------- */

/** One reviewing model's answer, for cross-review. */
export interface ReviewInput {
  text?: string
  blocks: unknown[]
}

/** Arguments of `pdf2epub_submit`. */
export interface SubmitOptions {
  runId: string
  page: number
  /** The block list, when the answer is produced in this conversation. */
  blocks?: unknown[]
  /** A JSON file holding the block list, for answers produced off the model path. */
  blocksPath?: string
  notes?: string
  reviews?: ReviewInput[]
  image?: { width?: number; height?: number; bytes?: number } | null
}

/** What `pdf2epub_submit` returns. */
export interface SubmitResult {
  accepted: boolean
  cached: boolean
  page: number
  ok: boolean
  degraded: boolean
  blank: boolean
  issues: string[]
  retryNote?: string
  chars: number
  figures: number
  warnings: string[]
}

/** The page image size submit stores, when the caller passes it back. */
function imageSizeOf(image: SubmitOptions['image']): PageImageSize | null {
  if (image === null || image === undefined) return null
  const width = Number(image.width)
  const height = Number(image.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const bytes = Number(image.bytes)
  return { width: Math.trunc(width), height: Math.trunc(height), bytes: Number.isFinite(bytes) ? Math.trunc(bytes) : null }
}

/** The non-empty raw text a page snapshot needs to avoid a false "empty output" issue. */
function rawOf(blocks: readonly NormalizedBlock[], notes: string): string {
  return JSON.stringify({ blocks: blocks.map(plainBlock), notes })
}

/**
 * Read a block list from a JSON file.
 *
 * The OCR path writes one file per page, so the caller hands over a path instead
 * of pasting a thousand characters of book text into the tool call. The file may
 * hold the array itself or `{ blocks: [...] }`; a page the script could not read
 * carries `{ error: "..." }` and is refused with that message rather than a
 * generic parse failure.
 *
 * @param file - absolute path, or one relative to the process working directory.
 * @returns the raw block list, still untrusted shape.
 * @throws when the file is unreadable, not JSON, or carries no blocks.
 */
async function readBlocksFile(file: string): Promise<unknown[]> {
  const absolute = path.resolve(file)
  let text: string
  try {
    text = await readFile(absolute, 'utf8')
  } catch (error) {
    throw new Error(`pdf2epub_submit: cannot read blocksPath ${absolute}: ${errorText(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(`pdf2epub_submit: blocksPath ${absolute} is not JSON: ${errorText(error)}`)
  }
  if (Array.isArray(parsed)) return parsed
  if (parsed !== null && typeof parsed === 'object') {
    const record = parsed as { blocks?: unknown; error?: unknown }
    if (Array.isArray(record.blocks)) return record.blocks
    if (typeof record.error === 'string' && record.error !== '') {
      throw new Error(`pdf2epub_submit: blocksPath ${absolute} records a failure: ${record.error}`)
    }
  }
  throw new Error(`pdf2epub_submit: blocksPath ${absolute} holds no blocks array`)
}

/**
 * Validate and cache one page.
 *
 * A rejected page writes a `failed` outcome (so `status` can name it) but never
 * the page cache: re-running the page must be a real retry, not a replay of the
 * answer the sentinels just refused.
 *
 * @param host - unused; uniform seam.
 * @param config - resolved settings.
 * @param options - the model's block list and optional reviews.
 * @returns the verdict, and a retry note when the page must be redone.
 */
export async function submit(
  _host: ServiceHost,
  _config: ResolvedConfig,
  options: SubmitOptions,
): Promise<SubmitResult> {
  const settings = await readRun(options.runId)
  const page = assertSelected(settings, options.page)
  const pageIndex = page - 1
  const cache = cacheOf(settings)
  const already = usableCache(settings, await readPageEntry(cache, pageIndex))
  if (already !== null) {
    return {
      accepted: true,
      cached: true,
      page,
      ok: already.page.ok === true,
      degraded: already.page.degraded === true,
      blank: already.page.blank === true,
      issues: already.page.issues ?? [],
      chars: already.page.chars,
      figures: already.page.figures?.length ?? 0,
      warnings: [],
    }
  }

  const notes = typeof options.notes === 'string' ? options.notes : ''
  // Off-model answers arrive as a file: a book is hundreds of kilobytes of JSON,
  // and inlining it page by page would pay for the same text twice.
  const fromFile = typeof options.blocksPath === 'string' && options.blocksPath.trim() !== ''
    ? await readBlocksFile(options.blocksPath.trim())
    : null
  const rawPrimary = fromFile ?? (Array.isArray(options.blocks) ? options.blocks : [])
  const primary = rawPrimary.map((block, index) => normalizeBlock(block, index))
  // Full-bleed plate pages: the whole page IS the illustration, so a [0,0,1,1]
  // box is the correct answer - but normalizeBbox drops any box over 95% of the
  // page (a whole-page box on a text page would duplicate the text layer). When
  // the page carries no prose at all, there is nothing to duplicate: restore the
  // caller's full-page box on the normalized figure block. A figure's own
  // lettering does not count as prose for this test, and a figure that arrives
  // with no box at all (layout OCR classifies a plate page as one box-less
  // figure) gets the synthesized full-page box.
  if (!primary.some(block => block.type !== 'figure' && !DROP_TYPES.has(block.type) && block.text.trim() !== '')) {
    primary.forEach((block, index) => {
      if (block.type !== 'figure' || block.bbox !== undefined) return
      const box = (rawPrimary[index] as { bbox?: unknown } | undefined)?.bbox
      if (Array.isArray(box) && box.length === 4
        && box.every(item => typeof item === 'number' && Number.isFinite(item))) {
        const [x0, y0, x1, y1] = box as [number, number, number, number]
        if (x0 >= 0 && y0 >= 0 && x1 <= 1 && y1 <= 1 && x1 > x0 && y1 > y0) {
          block.bbox = [x0, y0, x1, y1]
          return
        }
      }
      block.bbox = [0, 0, 1, 1]
    })
  }
  const reviews = (Array.isArray(options.reviews) ? options.reviews : []).map(review => {
    const blocks = (Array.isArray(review.blocks) ? review.blocks : []).map((block, at) => normalizeBlock(block, at))
    return {
      blocks,
      text: typeof review.text === 'string' ? review.text : blocks.map(block => block.text).join('\n'),
    }
  })
  const candidates: PageCandidate[] = [
    { text: primary.map(block => block.text).join('\n'), page: { blocks: primary, raw: rawOf(primary, notes) } },
    ...reviews.map(review => ({ text: review.text, page: { blocks: review.blocks, raw: rawOf(review.blocks, '') } })),
  ]

  const pdf = await openPdf(settings.input)
  try {
    const baseline = pdf.extractPageTextDetailed(pageIndex)
    const textOnly = pageTextOnly(settings, baseline)
    const resolved = resolvePageRecord(candidates, { baselineText: baseline.text })
    const kept = resolved.page as unknown as { blocks?: NormalizedBlock[] }
    const keptBlocks = Array.isArray(kept.blocks) ? kept.blocks : primary
    const chars = countableCharacters(keptBlocks)
    const hasBookText = keptBlocks.some(block => !DROP_TYPES.has(block.type) && block.text.trim() !== '')
    const layer = settings.textLayer ? assessTextLayer(baseline.blocks, baseline.text) : null
    // `ocr` marks a page whose text came from the layout parser instead of a
    // model reading the picture; the report keeps the two countable apart.
    const origin = fromFile === null ? 'vlm' : 'ocr'
    const source = textOnly ? 'text-layer' : baseline.hasText ? `${origin}+text-layer` : origin
    const layerRefusal = baseline.hasText && !textOnly ? layer?.reason ?? null : null

    // A blank page is not a failure: zero blocks on a page with almost no ink is
    // the right answer. Measured only for a cleanly parsed, empty block list.
    let blank = false
    if (keptBlocks.length === 0) {
      let ink: number | null = null
      try {
        ink = pdf.pageInkRatio(pageIndex)
      } catch {
        ink = null
      }
      blank = typeof ink === 'number' && ink < BLANK_PAGE_INK_RATIO
    }
    const accepted = blank || resolved.verdict.ok
    if (!accepted) {
      const failure = keptBlocks.length === 0 ? 'empty-blocks' : hasBookText ? null : 'furniture-only'
      const outcome = pageOutcome(page, 'failed', source, chars, false, false, null,
        resolved.verdict.issues, failure, layerRefusal, 0, [])
      await writeOutcome(settings, outcome)
      return {
        accepted: false,
        cached: false,
        page,
        ok: false,
        degraded: false,
        blank: false,
        issues: resolved.verdict.issues,
        retryNote: retryNote(resolved.verdict.issues.join('; ')),
        chars,
        figures: 0,
        warnings: [],
      }
    }

    // Crop the figures of the page that actually enters the book. Best effort:
    // a bad box costs the picture, never the page.
    const plain = keptBlocks.map(block => plainBlock(block) as StoredBlock)
    const figures: PageFigure[] = []
    const warnings: string[] = []
    let figureNumber = 0
    for (let index = 0; index < keptBlocks.length; index += 1) {
      const block = keptBlocks[index]
      if (block.type !== 'figure') continue
      figureNumber += 1
      if (!Array.isArray(block.bbox)) continue
      const name = `fig-${page}-${figureNumber}.png`
      const href = `images/${name}`
      try {
        const cropped = await pdf.cropRegion(pageIndex, block.bbox, { dpi: FIGURE_DPI })
        if (!(cropped?.png instanceof Uint8Array) || cropped.png.length === 0) {
          throw new Error('cropRegion returned no PNG bytes')
        }
        await writeFile(path.join(settings.imagesDir, name), cropped.png)
        const target = plain[index]
        if (target !== undefined) target.image = href
        figures.push({ bbox: [...block.bbox], href, bytes: cropped.png.length })
      } catch (error) {
        warnings.push(figureWarning(page, figureNumber, error))
      }
    }

    const record: PageRecord = {
      page,
      source,
      chars,
      baselineChars: baseline.text.replace(/\s+/g, '').length,
      ratio: resolved.verdict.ratio,
      ok: blank ? true : resolved.verdict.ok,
      reviewed: reviews.length > 0,
      agreement: resolved.agreement,
      degraded: blank ? false : resolved.degraded,
      issues: resolved.verdict.issues,
      failure: blank ? 'blank-page' : (hasBookText || figures.length > 0) ? null : 'empty-blocks',
      blank,
      error: null,
      raw: '',
      notes,
      models: reviews.length > 0 ? [settings.model, ...reviews.map(() => settings.model)] : [settings.model],
      finishKind: null,
      truncated: false,
      reasoningChars: 0,
      image: imageSizeOf(options.image),
      blocks: plain,
      figures,
      ms: 0,
    }
    if (pageCacheable(record)) {
      await writePageEntry(cache, pageIndex, record, { input: 0, output: 0, total: 0 }, settings.furniture)
    }
    const outcome = pageOutcome(
      page,
      blank ? 'blank' : resolved.degraded ? 'degraded' : 'ok',
      source,
      chars,
      blank,
      reviews.length > 0,
      resolved.agreement,
      resolved.verdict.issues,
      blank ? 'blank-page' : null,
      layerRefusal,
      figures.length,
      warnings,
    )
    await writeOutcome(settings, outcome)
    return {
      accepted: true,
      cached: false,
      page,
      ok: record.ok,
      degraded: record.degraded,
      blank,
      issues: record.issues,
      chars,
      figures: figures.length,
      warnings,
    }
  } finally {
    pdf.close()
  }
}

/** One page's answer inside a `pdf2epub_submit` batch. */
export interface SubmitBatchEntry {
  page: number
  blocks?: unknown[]
  /** A JSON file holding this page's block list, instead of inline `blocks`. */
  blocksPath?: string
  notes?: string
  reviews?: ReviewInput[]
  image?: { width?: number; height?: number; bytes?: number } | null
}

/** What `pdf2epub_submit` returns for a batch of pages. */
export interface SubmitBatchResult {
  /** True only when every page of the batch was accepted. */
  accepted: boolean
  /** True only when every page of the batch was already cached. */
  cached: boolean
  results: SubmitResult[]
}

/**
 * Validate and cache several pages in one call.
 *
 * The counterpart of {@link pageMany}: one tool result carries the verdicts of a
 * whole segment, so the agent needs one turn to answer six pages instead of six.
 * Pages are submitted in the order given; a rejected page is reported inside
 * `results` exactly as it would be alone, and the batch keeps going.
 *
 * @param host - unused; uniform seam.
 * @param config - resolved settings.
 * @param entries - one answer per page.
 * @returns the batch verdict plus every page result.
 */
export async function submitMany(
  host: ServiceHost,
  config: ResolvedConfig,
  runId: string,
  entries: SubmitBatchEntry[],
): Promise<SubmitBatchResult> {
  const results: SubmitResult[] = []
  for (const entry of entries) {
    results.push(await submit(host, config, {
      runId,
      page: entry.page,
      blocks: entry.blocks,
      blocksPath: entry.blocksPath,
      notes: entry.notes,
      reviews: entry.reviews,
      image: entry.image ?? null,
    }))
  }
  return {
    accepted: results.every(result => result.accepted),
    cached: results.length > 0 && results.every(result => result.cached),
    results,
  }
}

/** Build the durable outcome record for one submit. */
function pageOutcome(
  page: number,
  status: PageOutcome['status'],
  source: string,
  chars: number,
  blank: boolean,
  reviewed: boolean,
  agreement: number | null,
  issues: string[],
  failure: string | null,
  layerRefusal: string | null,
  figures: number,
  warnings: string[],
): PageOutcome {
  return {
    version: 1,
    page,
    status,
    source,
    chars,
    degraded: status === 'degraded',
    blank,
    reviewed,
    agreement,
    failure,
    issues,
    layerRefusal,
    figures,
    warnings,
    updatedAt: new Date().toISOString(),
  }
}

/* -------------------------------------------------------------------------- */
/* assemble                                                                   */
/* -------------------------------------------------------------------------- */

/** What `pdf2epub_assemble` returns. */
export interface AssembleResult {
  ok: boolean
  reason?: string
  missingPages?: number[]
  missingTotal?: number
  epubPath?: string
  reportPath?: string
  bookJsonPath?: string
  pages?: number
  selectedPages?: number
  chapters?: number
  degradedPages?: number
  failedPages?: number
  blankPages?: number
}

/**
 * Assemble the EPUB from the run's page cache.
 *
 * Refuses to publish a book with holes: every selected page must be cached, or
 * the caller has to transcribe (or explicitly exclude) it first. That refusal is
 * the one hard completion condition of the agent-driven workflow.
 *
 * @param host - unused; uniform seam.
 * @param config - resolved settings.
 * @param runId - token from `begin`.
 * @returns artifact paths, or the pages that are still missing.
 */
/** Load a run's cached pages and flatten them; shared by assemble and review. */
async function loadRunPages(settings: RunSettings): Promise<{
  records: PageRecord[]
  pages: Array<PageRecord | undefined>
  flattened: ReturnType<typeof flattenPages>
  missing: number[]
}> {
  const cache = cacheOf(settings)
  const missing: number[] = []
  const pages: Array<PageRecord | undefined> = new Array<PageRecord | undefined>(settings.pages)
  for (const page of settings.selection) {
    const entry = usableCache(settings, await readPageEntry(cache, page - 1))
    if (entry === null) {
      missing.push(page)
      continue
    }
    pages[page - 1] = entry.page
  }
  const records = pages.filter((record): record is PageRecord => record !== undefined)
  const flattened = flattenPages(records.map(record => ({ page: record.page, blocks: record.blocks })))
  return { records, pages, flattened, missing }
}

export async function assemble(
  _host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
): Promise<AssembleResult> {
  const settings = await readRun(runId)
  const loaded = await loadRunPages(settings)
  if (loaded.missing.length > 0) {
    return {
      ok: false,
      reason: `${loaded.missing.length} selected page(s) are not cached yet; transcribe them (or start a run that excludes them) before assembling`,
      missingPages: loaded.missing.slice(0, 100),
      missingTotal: loaded.missing.length,
    }
  }
  const { records, pages, flattened } = loaded
  if (flattened.blocks.length === 0) {
    return {
      ok: false,
      reason: 'no book text produced: every cached page came back empty or was page furniture only',
    }
  }
  const reviewDecisions = await readReviewDecisions(settings)
  const chapters: Chapter[] = buildChapters(applyReviewDecisions(flattened.blocks, reviewDecisions), {
    splitLevel: settings.splitLevel,
    fallbackTitle: settings.title,
  })
  const chapterTitles = chapters.map(chapter => chapter.title)
  const epubChapters = chapters.map(chapter => ({
    id: chapter.id,
    title: chapter.title,
    level: chapter.level,
    html: renderChapterHtml(chapter, {
      chapterTitles,
      footnotePlacement: settings.footnotePlacement,
      footnoteLinks: settings.footnoteLinks,
      language: settings.language,
    }),
  }))

  const pdf = await openPdf(settings.input)
  try {
    // Figures were already cropped at submit time and written under images/;
    // assembly reuses those files when present and re-crops from the same boxes
    // only as a fallback, so the archive stays reproducible either way.
    const assets: FigureAsset[] = []
    const figureWarnings: string[] = []
    for (const record of records) {
      for (const figure of record.figures ?? []) {
        if (!Array.isArray(figure.bbox)) continue
        let data: Uint8Array | null = null
        // Reuse the crop submit already wrote when it is still on disk: same
        // PDF, same box, same DPI, so the bytes are identical and re-rendering
        // hundreds of figures per assembly is pure waste. Recrop only as a
        // fallback for a missing/empty file (cache copied without images/).
        try {
          const existing = await readFile(path.join(settings.imagesDir, path.basename(figure.href)))
          if (existing.byteLength > 0) data = existing
        } catch {
          data = null
        }
        if (data === null) {
          try {
            const cropped = await pdf.cropRegion(record.page - 1, figure.bbox, { dpi: FIGURE_DPI })
            if (!(cropped?.png instanceof Uint8Array) || cropped.png.length === 0) {
              throw new Error('cropRegion returned no PNG bytes')
            }
            data = cropped.png
          } catch (error) {
            figureWarnings.push(figureWarning(record.page, figure.href, error))
          }
        }
        if (data === null) {
          const holder = record.blocks.find(block => block.image === figure.href)
          if (holder !== undefined) delete holder.image
          continue
        }
        assets.push({ href: figure.href, mediaType: 'image/png', data })
      }
    }
    assets.sort((left, right) => (left.href < right.href ? -1 : left.href > right.href ? 1 : 0))

    let coverImage: CoverImage | null = null
    let coverWarning: string | null = null
    if (settings.cover) {
      try {
        coverImage = await renderCoverImage(pdf, dpi => pdf.renderPage(0, { dpi }))
        await writeFile(path.join(settings.imagesDir, 'cover.png'), coverImage.data)
      } catch (error) {
        coverWarning = `page 1: the cover image could not be rendered (${errorText(error).slice(0, 200)}); `
          + 'the EPUB is written without a cover'
      }
    }

    const epubBytes = buildEpub({
      title: settings.title,
      language: settings.language,
      author: settings.author,
      publisher: settings.publisher,
      identifier: `urn:uuid:${bookIdToUuid(settings.bookId)}`,
      modified: settings.modified,
      chapters: epubChapters,
      assets,
      coverImage,
    })
    const epubPath = path.join(settings.bookDir, `${settings.outputName}.epub`)
    const reportPath = path.join(settings.bookDir, `${settings.outputName}.report.json`)
    const bookJsonPath = path.join(settings.bookDir, `${settings.outputName}.book.json`)
    await writeFile(epubPath, epubBytes)
    await writeJsonAtomic(bookJsonPath, {
      title: settings.title,
      author: settings.author,
      language: settings.language,
      publisher: settings.publisher,
      cover: coverImage !== null,
      chapters: epubChapters,
    })

    const layerReasons = new Map<string, number>()
    const outcomeWarnings = new Set<string>()
    for (const page of settings.selection) {
      const outcome = await readOutcome(settings, page)
      if (outcome?.layerRefusal) {
        layerReasons.set(outcome.layerRefusal, (layerReasons.get(outcome.layerRefusal) ?? 0) + 1)
      }
      for (const line of outcome?.warnings ?? []) outcomeWarnings.add(line)
    }
    const layerWarnings = [...layerReasons.entries()].map(([reason, count]) =>
      `${count} page(s) had a text layer that was not used, so their page image was transcribed instead: ${reason}`)
    const tokens = { ...emptyLedger(), estimated: true, reused: emptyLedger() }
    const report = buildReport({
      input: settings.input,
      epubPath,
      reportPath,
      bookJsonPath,
      bookDir: settings.bookDir,
      outputName: settings.outputName,
      alongsideInput: settings.alongsideInput,
      title: settings.title,
      author: settings.author,
      publisher: settings.publisher,
      language: settings.language,
      pdf: { pageCount: settings.pages },
      pages,
      flattened,
      chapters,
      tokens,
      cachedPages: new Set(settings.selection),
      startedAt: settings.createdAt,
      primaryRoute: routeOf(settings.model),
      reviewRoutes: [],
      requestedDpi: settings.requestedDpi,
      dpi: settings.dpi,
      figuresExtracted: assets.length,
      figureWarnings: [...new Set([...figureWarnings, ...outcomeWarnings])],
      pathWarnings: settings.warnings,
      layerWarnings,
      selection: settings.selectionInfo,
      cover: coverImage !== null,
      coverSize: coverImage === null ? null : {
        width: Number.isFinite(coverImage.width) ? coverImage.width : null,
        height: Number.isFinite(coverImage.height) ? coverImage.height : null,
      },
      coverWarning,
      extraWarnings: [
        'token usage is not observable when pages are transcribed in agent sessions; '
        + 'the token counters are zero by design, and per-page characters are the only spend proxy',
      ],
    })
    const suspectedTypos = findSuspectedTypos(epubChapters)
    await writeJsonAtomic(reportPath, { ...report, suspectedTypos, reviewedBlocks: reviewDecisions.size })
    return {
      ok: true,
      epubPath,
      reportPath,
      bookJsonPath,
      pages: settings.pages,
      selectedPages: settings.selection.length,
      chapters: report.book.chapters,
      degradedPages: report.stats.pagesDegraded,
      failedPages: report.stats.pagesFailed,
      blankPages: report.stats.pagesBlank,
    }
  } finally {
    pdf.close()
  }
}

/* -------------------------------------------------------------------------- */
/* Chapter-level model review                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One reviewer decision about one flattened block.
 *
 * A review may retype a block, sew it into the paragraph above (`joinPrev`),
 * or apply small anchored text fixes. It may NOT rewrite prose: every fix is
 * a literal find/replace the server applies only when the find string is
 * present, and the total length change per block is capped, so a review can
 * repair structure and spotted typos but cannot paraphrase the book.
 */
export interface ReviewDecision {
  index: number
  type?: string
  joinPrev?: boolean
  fixes?: { find: string; replace: string }[]
}

/** One block as the review input presents it. */
export interface ReviewChapterBlock {
  index: number
  type: string
  text: string
  page: number
}

/** One chapter as the review input presents it. */
export interface ReviewChapter {
  id: string
  title: string
  level: number
  blocks: ReviewChapterBlock[]
}

/** Result of {@link reviewChapters}. */
export interface ReviewChaptersResult {
  ok: boolean
  runId: string
  reason?: string
  missingPages: number[]
  missingTotal: number
  chapters: ReviewChapter[]
  reviewedBlocks: number
  totalChapters: number
}

/** Result of {@link submitReview}. */
export interface SubmitReviewResult {
  ok: boolean
  runId: string
  reviewedBlocks: number
  chaptersTouched: number
  issues: string[]
}

const REVIEW_BLOCK_TYPES = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'quote', 'list', 'table', 'verse',
  'code', 'address', 'caption', 'figure', 'footnote', 'toc', 'header',
  'page-number', 'footer', 'watermark', 'unknown',
])

/** Total characters one block's fixes may change, in either direction. */
const REVIEW_FIX_CHAR_BUDGET = 24

function reviewPathOf(settings: RunSettings): string {
  return path.join(settings.runDir, 'review.json')
}

/** The stored decisions of a run, keyed by flattened block index. */
async function readReviewDecisions(settings: RunSettings): Promise<Map<number, ReviewDecision>> {
  try {
    const raw: unknown = JSON.parse(await readFile(reviewPathOf(settings), 'utf8'))
    const list = (raw as { decisions?: unknown } | null)?.decisions
    if (!Array.isArray(list)) return new Map()
    const map = new Map<number, ReviewDecision>()
    for (const item of list) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const decision = item as ReviewDecision
        if (Number.isInteger(decision.index)) map.set(decision.index, decision)
      }
    }
    return map
  } catch {
    return new Map()
  }
}

/** Join two halves of one paragraph with the same spacing intuition as the model builders. */
function joinReviewText(left: string, right: string): string {
  if (left === '' || left.endsWith(' ') || right.startsWith(' ')) return left + right
  const last = left.charAt(left.length - 1)
  const first = right.charAt(0)
  return /[A-Za-z0-9]$/.test(last) && /[A-Za-z0-9]/.test(first) ? `${left} ${right}` : left + right
}

/**
 * Apply stored review decisions to a flattened block list.
 *
 * A `joinPrev` only merges into a paragraph (or verse line) of the same
 * kind; anything else is ignored, so a stale decision can never weld a
 * heading into the prose above it. Text fixes are literal replacements.
 */
function applyReviewDecisions(blocks: readonly FlatBlock[], decisions: Map<number, ReviewDecision>): FlatBlock[] {
  if (decisions.size === 0) return [...blocks]
  const out: FlatBlock[] = []
  blocks.forEach((block, index) => {
    const decision = decisions.get(index)
    let entry: FlatBlock = { ...block }
    if (decision?.fixes !== undefined) {
      for (const fix of decision.fixes) entry = { ...entry, text: entry.text.split(fix.find).join(fix.replace) }
    }
    if (decision?.type !== undefined) entry = { ...entry, type: decision.type }
    if (decision?.joinPrev === true && out.length > 0) {
      const prev = out[out.length - 1]
      if ((prev.type === 'p' && entry.type === 'p') || (prev.type === 'verse' && entry.type === 'verse')) {
        prev.text = joinReviewText(prev.text, entry.text)
        return
      }
    }
    out.push(entry)
  })
  return out
}

/**
 * Map each chapter of a `buildChapters` result back to flattened indices.
 *
 * Chapters preserve block order, so a forward scan matching text+page pairs
 * each chapter block with its source; the heading that opened the chapter
 * (not part of its blocks) is included when it immediately precedes them.
 */
function chapterFlatIndices(flat: readonly FlatBlock[], chapters: readonly Chapter[]): Map<string, number[]> {
  const byChapter = new Map<string, number[]>()
  let cursor = 0
  for (const chapter of chapters) {
    const indices: number[] = []
    for (const block of chapter.blocks) {
      while (cursor < flat.length && (flat[cursor].text !== block.text || flat[cursor].page !== block.page)) cursor += 1
      if (cursor < flat.length) { indices.push(cursor); cursor += 1 }
    }
    const first = indices[0]
    if (first !== undefined && first > 0) {
      const candidate = flat[first - 1]
      if (/^h[1-6]$/.test(candidate.type) && candidate.text.trim() === chapter.title) indices.unshift(first - 1)
    }
    byChapter.set(chapter.id, indices)
  }
  return byChapter
}

/**
 * Return the run's chapters with their flattened blocks for model review.
 *
 * The chapter split is the current heuristic one; a review may retype an
 * opening heading or join blocks, and assembly then re-splits from the
 * corrected list, so chapters can appear, vanish and merge downstream.
 *
 * @param chapterId - one chapter id (`ch001`…), or omitted for the whole book.
 */
export async function reviewChapters(
  _host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
  chapterId?: string,
): Promise<ReviewChaptersResult> {
  const settings = await readRun(runId)
  const loaded = await loadRunPages(settings)
  const base = {
    runId,
    missingPages: loaded.missing.slice(0, 100),
    missingTotal: loaded.missing.length,
    chapters: [] as ReviewChapter[],
    reviewedBlocks: 0,
    totalChapters: 0,
  }
  if (loaded.missing.length > 0) {
    return {
      ...base,
      ok: false,
      reason: `${loaded.missing.length} selected page(s) are not cached yet; transcribe them before reviewing`,
    }
  }
  const flat = loaded.flattened.blocks
  const chapters = buildChapters(flat, { splitLevel: settings.splitLevel, fallbackTitle: settings.title })
  const byChapter = chapterFlatIndices(flat, chapters)
  const all = chapters.map(chapter => ({
    id: chapter.id,
    title: chapter.title,
    level: chapter.level,
    blocks: (byChapter.get(chapter.id) ?? []).map(index => ({
      index,
      type: flat[index].type,
      text: flat[index].text,
      page: flat[index].page,
    })),
  }))
  const decisions = await readReviewDecisions(settings)
  return {
    ok: true,
    runId,
    missingPages: [],
    missingTotal: 0,
    chapters: chapterId === undefined || chapterId === '' ? all : all.filter(chapter => chapter.id === chapterId),
    reviewedBlocks: decisions.size,
    totalChapters: chapters.length,
  }
}

/**
 * Validate and store one batch of review decisions for a run.
 *
 * Decisions merge by block index (a later submit overrides the same block),
 * so chapters can be reviewed one at a time across many calls. Any invalid
 * decision rejects the whole batch and names every problem found.
 *
 * @param rawDecisions - unvalidated caller input; every field is checked here.
 */
export async function submitReview(
  _host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
  rawDecisions: unknown,
): Promise<SubmitReviewResult> {
  const settings = await readRun(runId)
  const rejected = (issues: string[]): SubmitReviewResult => ({ ok: false, runId, reviewedBlocks: 0, chaptersTouched: 0, issues })
  if (!Array.isArray(rawDecisions)) return rejected(['decisions must be an array'])
  const loaded = await loadRunPages(settings)
  if (loaded.missing.length > 0) {
    return rejected([`${loaded.missing.length} selected page(s) are not cached yet; transcribe them before reviewing`])
  }
  const flat = loaded.flattened.blocks
  const issues: string[] = []
  const parsed: ReviewDecision[] = []
  const seen = new Set<number>()
  for (const raw of rawDecisions) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push('every decision must be an object')
      continue
    }
    const record = raw as Record<string, unknown>
    const index = record.index
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= flat.length) {
      issues.push(`decision index ${String(index)} is out of range (0..${flat.length - 1})`)
      continue
    }
    const at = index as number
    if (seen.has(at)) {
      issues.push(`duplicate decision for block ${at}`)
      continue
    }
    seen.add(at)
    const decision: ReviewDecision = { index: at }
    if (record.type !== undefined) {
      if (typeof record.type !== 'string' || !REVIEW_BLOCK_TYPES.has(record.type)) {
        issues.push(`block ${at}: unknown type ${String(record.type)}`)
        continue
      }
      decision.type = record.type
    }
    if (record.joinPrev !== undefined) {
      if (typeof record.joinPrev !== 'boolean') {
        issues.push(`block ${at}: joinPrev must be a boolean`)
        continue
      }
      decision.joinPrev = record.joinPrev
    }
    if (record.fixes !== undefined) {
      if (!Array.isArray(record.fixes)) {
        issues.push(`block ${at}: fixes must be an array`)
        continue
      }
      const fixes: { find: string; replace: string }[] = []
      let text = flat[at].text
      let delta = 0
      let bad = false
      for (const rawFix of record.fixes) {
        if (rawFix === null || typeof rawFix !== 'object' || Array.isArray(rawFix)) {
          issues.push(`block ${at}: every fix must be an object`)
          bad = true
          break
        }
        const fix = rawFix as Record<string, unknown>
        if (typeof fix.find !== 'string' || fix.find === '' || typeof fix.replace !== 'string') {
          issues.push(`block ${at}: every fix needs a non-empty "find" and a string "replace"`)
          bad = true
          break
        }
        if (!text.includes(fix.find)) {
          issues.push(`block ${at}: fix target not found: ${fix.find}`)
          bad = true
          break
        }
        delta += Math.abs(fix.replace.length - fix.find.length)
        text = text.split(fix.find).join(fix.replace)
        fixes.push({ find: fix.find, replace: fix.replace })
      }
      if (bad) continue
      if (delta > REVIEW_FIX_CHAR_BUDGET) {
        issues.push(`block ${at}: fixes change ${delta} chars, over the ${REVIEW_FIX_CHAR_BUDGET}-char budget - a review retypes and rejoins, it does not rewrite`)
        continue
      }
      decision.fixes = fixes
    }
    parsed.push(decision)
  }
  if (issues.length > 0) return rejected(issues)
  const merged = await readReviewDecisions(settings)
  for (const decision of parsed) merged.set(decision.index, decision)
  await writeJsonAtomic(reviewPathOf(settings), {
    version: 1,
    decisions: [...merged.values()].sort((a, b) => a.index - b.index),
  })
  const chapters = buildChapters(flat, { splitLevel: settings.splitLevel, fallbackTitle: settings.title })
  const byChapter = chapterFlatIndices(flat, chapters)
  const touched = new Set<string>()
  for (const [chapterId, indices] of byChapter) {
    if (indices.some(index => merged.has(index))) touched.add(chapterId)
  }
  return { ok: true, runId, reviewedBlocks: merged.size, chaptersTouched: touched.size, issues: [] }
}
