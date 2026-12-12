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
 * The page cache format is shared with `runConversion` (`src/pipeline.ts`), so a
 * page transcribed by the old one-shot tool and a page transcribed by a subagent
 * are interchangeable cache hits.
 */

import { createHash } from 'node:crypto'
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { buildEpub } from '../epub/build.js'
import { parseRoute } from '../host/bridge.js'
import { buildChapters, flattenPages, renderChapterHtml, type Chapter } from '../model/assemble.js'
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

/**
 * Resolve the route `begin` was asked for.
 *
 * @param options - call arguments.
 * @param config - plugin settings.
 * @returns parsed route.
 * @throws when no route was configured or its shape is not `provider/model`.
 */
function resolveModel(options: BeginOptions, config: ResolvedConfig): ResolvedModel {
  const label = String(options.model ?? config.primaryModel ?? '').trim()
  if (label === '') {
    throw new Error('pdf2epub_begin: "model" is required (provider/model); set it per call, or primaryModel in the plugin settings')
  }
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
  const requestedDpi = clamp(options.dpi ?? config.dpi, 72, 300, 150)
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
    const language = options.language ?? config.language ?? 'zh-CN'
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
    if (host.llm?.resolveModelInfo !== undefined) {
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
      textLayer: options.textLayer ?? config.textLayer,
      splitLevel: clamp(options.splitLevel ?? config.splitLevel, 1, 6, 2),
      footnotePlacement: options.footnotePlacement ?? config.footnotePlacement,
      footnoteLinks: options.footnoteLinks ?? config.footnoteLinks,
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
      ocr: beginOcr(config),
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
 * @param segment - when 2..8, also cut the pending pages into slices that size
 *   (a slice is one `pdf2epub_page` / `pdf2epub_submit` batch, i.e. one subagent's
 *   whole work).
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
  const slice = Number.isInteger(segment) && segment >= 2 ? Math.min(8, segment) : 0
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
  mode: 'none' | 'text' | 'image'
  prompt?: string
  image?: { attachment: unknown; width: number; height: number; bytes: number }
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
        note: 'text-layer page: no page image is attached; transcribe the lines in the prompt',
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
  blocks: unknown[]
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
  const primary = (Array.isArray(options.blocks) ? options.blocks : []).map((block, index) => normalizeBlock(block, index))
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
    const source = textOnly ? 'text-layer' : baseline.hasText ? 'vlm+text-layer' : 'vlm'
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
      failure: blank ? 'blank-page' : hasBookText ? null : 'empty-blocks',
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
  blocks: unknown[]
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
export async function assemble(
  _host: ServiceHost,
  _config: ResolvedConfig,
  runId: string,
): Promise<AssembleResult> {
  const settings = await readRun(runId)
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
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `${missing.length} selected page(s) are not cached yet; transcribe them (or start a run that excludes them) before assembling`,
      missingPages: missing.slice(0, 100),
      missingTotal: missing.length,
    }
  }

  const records = pages.filter((record): record is PageRecord => record !== undefined)
  const flattened = flattenPages(records.map(record => ({ page: record.page, blocks: record.blocks })))
  if (flattened.blocks.length === 0) {
    return {
      ok: false,
      reason: 'no book text produced: every cached page came back empty or was page furniture only',
    }
  }
  const chapters: Chapter[] = buildChapters(flattened.blocks, {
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
    // Figures are re-cropped from the same boxes, exactly as the pipeline's
    // cache-hit path does: the cache stores geometry, not pixels, and cropping is
    // deterministic, so the archive is reproducible.
    const assets: FigureAsset[] = []
    const figureWarnings: string[] = []
    for (const record of records) {
      for (const figure of record.figures ?? []) {
        if (!Array.isArray(figure.bbox)) continue
        let data: Uint8Array | null = null
        try {
          const cropped = await pdf.cropRegion(record.page - 1, figure.bbox, { dpi: FIGURE_DPI })
          if (!(cropped?.png instanceof Uint8Array) || cropped.png.length === 0) {
            throw new Error('cropRegion returned no PNG bytes')
          }
          data = cropped.png
        } catch (error) {
          figureWarnings.push(figureWarning(record.page, figure.href, error))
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
      primaryRoute: parseRoute(settings.model),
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
    await writeJsonAtomic(reportPath, report)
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
