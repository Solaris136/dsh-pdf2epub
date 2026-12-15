/**
 * The book-level plumbing the page service and its regression suites share.
 *
 * The *service* (`src/service/service.ts`) owns a run: it opens the PDF, decides
 * which pages are in scope, asks the agent for each page's blocks, caches what
 * came back and assembles the EPUB. This module holds the parts of that
 * machinery that are about the book rather than about one page, and that more
 * than one caller needs:
 *
 *   - the page cache ({@link writePageEntry} / {@link readPageEntry}) and the
 *     rule for what may be cached at all ({@link pageCacheable});
 *   - the page selection ({@link resolvePageSelection} / {@link parsePageList});
 *   - the artifact layout ({@link prepareBookDirectory}) and the fingerprints
 *     that decide which cached pages a run may reuse ({@link inputFingerprint},
 *     {@link settingsFingerprint});
 *   - the report builder ({@link buildReport}) the service writes beside the
 *     book, and the small helpers it shares with the assembly driver in `test/`
 *     ({@link figureWarning}, {@link textLinesOf}, {@link pageTail});
 *   - `errorText` and the cover/label helpers.
 *
 * ONE BOOK, ONE DIRECTORY. Every artifact of one book lands in a directory named
 * after the input file, `<outputDir>/<pdf file name>/`: the EPUB and its two JSON
 * sidecars beside the per-page cache under `pages/` and the cropped pictures under
 * `images/`. `outputDir` defaults to the PDF's own directory, so by default the
 * folder sits next to the book it was produced from. The page cache used to live
 * in a dot-prefixed `<outputDir>/.pdf2epub-<inputKey>/` whose name carried the
 * input fingerprint; the directory is now the file name, so that isolation moved
 * into the cached payload itself - see {@link readCache}.
 *
 * A failed page is deliberately never cached: a poisoned entry would be replayed
 * as an answer on every later run, leaving the book silently short a page. The
 * one deliberate exception is a page that is *visually blank*: the empty block
 * list really is the answer there, so it is cached with `blank: true` and a
 * rerun pays nothing for it - see {@link pageCacheable}.
 *
 * A run may cover a page selection instead of the whole document, which is how a
 * 700-page book is transcribed in batches without ever touching the PDF: the
 * selection decides which pages are in scope, but it is deliberately NOT part of
 * the cache key, so the pages of one batch are reused by every later batch and by
 * the final whole-book run. Copying or renaming the PDF to "split" it would
 * change the input fingerprint and throw that away - see {@link inputFingerprint}.
 */

/* -------------------------------------------------------------------------- */
/* Local submodule cache stamp                                                */
/* -------------------------------------------------------------------------- */

/**
 * Version stamp carried by every local import below.
 *
 * WHY THIS EXISTS: Node's ESM cache is process-wide and keyed by URL, and a
 * plugin reload (`plugin_manager set_plugin` false then true) re-evaluates only
 * the entry module. `index.ts` busts its own import of the service by appending
 * the module's mtime to the specifier (`loadService`), so an edited service is
 * re-evaluated; the static imports
 * written here are resolved by URL like any other module, and without a query
 * they keep the identity they were given on the FIRST load. A re-evaluated
 * pipeline would therefore still hold the submodules from that first load:
 * editing `model/assemble.js`, `epub/build.js` or `host/bridge.js` and reloading
 * the plugin changed nothing, and a conversion kept replaying the old assembly
 * code. Stamping these specifiers gives each revision of the pipeline its own
 * submodule identity, which is what makes a reload reach one level down.
 *
 * WHEN TO BUMP: whenever a file under `src/model/`, `src/epub/`, `src/pdf/` or
 * `src/host/` changes - this file excepted. A forgotten bump is invisible: a
 * long-lived process keeps the previous copy of the edited module.
 *
 * The value is applied to the dynamic imports below at run time, so it is named
 * once instead of being repeated as a literal in every specifier. Bump this
 * constant and every load below follows it - one number, one graph.
 *
 * SCOPE: only the imports written in this file are stamped. A module reached
 * through another one (`model/blocks.js` via `model/gate.js`, `epub/css.js` via
 * `epub/build.js`) keeps the plain URL its importer uses, so changing one of
 * those still wants a stamp in that importer, or a real host restart.
 *
 * This is a development / hot-reload convenience, not a shipping mechanism:
 * every reloaded revision stays in the ESM cache for the life of the process,
 * so a release still has to be verified after restarting the host.
 */
const LOCAL_MODULE_VERSION = 15

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

/* Type-only imports: erased at compile time, so they add no runtime edge. */
import type { Chapter, FlattenResult, PageBlock } from './model/assemble.js'
import type { NormalizedBlock } from './model/blocks.js'
import type { PageCandidate, PageSnapshot } from './model/gate.js'
import type { PageTextLine, PromptPreviousTail, TranscriptionPrompt } from './model/prompt.js'
import type { Ledger } from './model/usage.js'
import type { PdfBlock, PdfHandle, RenderedPage } from './pdf/index.js'
import type { ModelRoute } from './types/host.js'
import type { ConversionSpec, FootnotePlacement } from './types/plugin.js'

/* -------------------------------------------------------------------------- */
/* Versioned local imports                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Load one submodule through the cache-busting query a plugin reload relies on.
 *
 * TypeScript cannot resolve a specifier that carries a query string, so the
 * static `import { x } from './x.js?v=13'` of the JS becomes a typed dynamic
 * import: the same URL - and therefore the same module identity - at run time,
 * with the module's own namespace type as the annotation. The awaits below stay
 * in the JS's import order, so the graph is evaluated in the same order.
 */
async function loadVersioned<T>(specifier: string): Promise<T> {
  return (await import(`${specifier}?v=${LOCAL_MODULE_VERSION}`)) as T
}

/* Every `?v=` below must equal LOCAL_MODULE_VERSION, defined above. */
const { buildEpub } = await loadVersioned<typeof import('./epub/build.js')>('./epub/build.js')
const { openPdf, assessTextLayer } = await loadVersioned<typeof import('./pdf/index.js')>('./pdf/index.js')
const { DROP_TYPES, parsePageJson, plainBlock, countableCharacters } = await loadVersioned<typeof import('./model/blocks.js')>('./model/blocks.js')
const { transcriptionPrompt, textTranscriptionPrompt, retryNote } = await loadVersioned<typeof import('./model/prompt.js')>('./model/prompt.js')
const { checkPage, needsCrossReview, resolvePageRecord } = await loadVersioned<typeof import('./model/gate.js')>('./model/gate.js')
const { buildChapters, flattenPages, renderChapterHtml, stripIllegalXml } = await loadVersioned<typeof import('./model/assemble.js')>('./model/assemble.js')
const { addUsage, emptyLedger, estimateTokens, mergeLedger, normalizeUsage } = await loadVersioned<typeof import('./model/usage.js')>('./model/usage.js')

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Bumped whenever the prompt or the block schema changes, to invalidate caches.
 * 2: table and list blocks keep their rows, and the page record carries the
 * finish kind and the sent image size, so every page-2 cache entry is stale.
 * 3: `figure` blocks carry a page-normalised `bbox` and the page record carries
 * the cropped image (`figures`), so a page cached before figures were extracted
 * would silently rebuild a book without its plates.
 * 4: four rules were added to the system prompt - page footnotes (`footnote`,
 * marker kept at the start of the text, cross-page continuation flagged), in-text
 * note marks kept verbatim, page numbers that sit in the middle of the outer
 * margin (and the folio form `131b`) typed as `page-number`, and running heads
 * typed as `header` while a chapter's opening page is explicitly declared to
 * carry none. A page transcribed under prompt 3 classified the same ink as plain
 * `p` (footnote text flowed into the body) and could only be fixed by asking the
 * model again, so every page-3 entry is stale.
 * 5 is deliberately NOT used: the text-layer path added an input, not a rule. Its
 * prompt is new, so no cached page was produced under it and none can be stale,
 * while bumping would have invalidated every cached page of every existing book
 * and made a re-assembly re-pay for all of them. The image prompt is
 * byte-identical to version 4.
 */
export const PROMPT_VERSION = 4

/** Hard ceiling on pages, so a mis-specified input cannot run forever. */
export const MAX_PAGES = 5000

/**
 * Long edge of the cover image, in pixels.
 *
 * A shelf thumbnail is shown at a fraction of a screen, so a page rendered at the
 * transcription DPI (1241x1814 for an A4 scan) is several times more pixels than
 * a cover can use. 1400 keeps the title on a scanned cover crisp without making
 * every book pay for a full-resolution page bitmap.
 */
const COVER_LONG_EDGE = 1400

/** Where the cover image lives inside the EPUB (relative to OEBPS). */
const COVER_HREF = 'images/cover.png'

/**
 * Render DPI for a cropped figure. One notch above the page render: the box is
 * small, so the extra pixels are cheap and the illustration reads better on a
 * high-DPI screen. `cropRegion` still caps the long edge at 1600px.
 */
export const FIGURE_DPI = 200

/**
 * Highest render DPI that can still reach the model.
 *
 * The attachment store normalises an image to at most 2048×2048 pixels and the
 * provider's vision budget projects one page to roughly 1092×1540 pixels, so an
 * A4 page rendered above ~150 DPI is downsampled back to the same visible
 * resolution: the extra DPI only costs render time and upload bytes.
 */
export const MAX_EFFECTIVE_DPI = 150

/**
 * How much of one model reply a failed page keeps for the report.
 *
 * Enough to see whether the model refused, rambled, or emitted something that
 * merely looks like JSON; not enough to turn a failed 500-page run's report into
 * a copy of the book. Truncation is marked with an ellipsis.
 */
const RAW_EXCERPT_CHARS = 400

/**
 * Warning that only a report written for a run which produced no book carries.
 *
 * That report is the run's only artifact, so it has to say so itself: a reader
 * who opens it later - without the thrown error in hand - must not mistake it
 * for the report of a book with an empty chapter.
 */
const NO_BOOK_TEXT_WARNING =
  'no EPUB was written: the conversion produced no book text, so this report exists for diagnostics only'

/**
 * Share of a page that must carry ink for "the model returned no blocks" to be a
 * failure rather than a correct answer.
 *
 * A truly blank page (a verso left empty by the printer, a divider) is what the
 * model says it is, and the measured ink of one is 0.000. The threshold is
 * deliberately far above zero and just
 * as deliberately tiny: 0.5% of a 36-dpi A4 page is ~630 pixels, which is more
 * than a stray speck of dust and less than one line of body text (a page with two
 * lines of 24pt text measures ~1.9%). A page whose ink stays below it is blank;
 * anything above it is a page the model failed to read, and keeps the failure
 * behaviour it always had.
 */
export const BLANK_PAGE_INK_RATIO = 0.005

/* -------------------------------------------------------------------------- */
/* The shapes this module passes around                                       */
/* -------------------------------------------------------------------------- */

/**
 * Failure class of one attempt, as `transcribeOnce()` tags it: the call failed
 * (`transport`), the reply never became JSON (`unparsable`), or the answer was
 * crowded out by reasoning (`reasoning-budget`).
 */
export type FailureKind = 'transport' | 'unparsable' | 'reasoning-budget'

/**
 * The `page.failure` classification: an attempt's own tag, the parsed-to-zero
 * blocks case, or the measured-blank exception (see {@link BLANK_PAGE_FAILURE}).
 */
export type PageFailure = FailureKind | 'empty-blocks' | 'blank-page'

/** The intrinsic size the attachment store reported for one page image. */
export interface PageImageSize {
  width: number
  height: number
  /** PNG byte count the store reported, or null when it reported none. */
  bytes: number | null
}

/** One figure whose pixels made it into the archive. */
export interface PageFigure {
  /** Page-normalised [x0, y0, x1, y1] the crop was taken from, when known. */
  bbox: number[] | null
  /** `images/fig-<page>-<n>.png`, relative to OEBPS. */
  href: string
  /** Bytes written for this figure. */
  bytes: number
}

/**
 * A block exactly as a page record stores it: `plainBlock()`'s output plus the
 * figure href the crop writes onto it. The assemble module's `PageBlock` is the
 * shape `flattenPages()` consumes, so this one builds on it instead of cloning it.
 */
export interface StoredBlock extends PageBlock {
  /** The model's own uncertainty notes; stripped again by `plainBlock()`. */
  uncertain?: string[]
}

/**
 * One transcribed page, as written to the resume cache and folded into the
 * report.
 *
 * `blank` is optional because an entry written before the blank-page rule (or by
 * hand, as the legacy-layout fixture does) carries no such key; everything the
 * pipeline itself writes sets it. The other fields are always written by the
 * page service, and replayed as they are on a cache hit.
 */
export interface PageRecord {
  /** 1-based document page number. */
  page: number
  /** `text-layer`, `vlm+text-layer` or `vlm`: which input this page came from. */
  source: string
  /** Countable characters of the kept block list. */
  chars: number
  /** Whitespace-stripped length of the page's text layer. */
  baselineChars: number
  /** Kept text vs baseline ratio, or null when it cannot be computed. */
  ratio: number | null
  ok: boolean
  reviewed: boolean
  agreement: number | null
  degraded: boolean
  issues: string[]
  failure: PageFailure | null
  /** True only for a measured blank page; absent on older cache entries. */
  blank?: boolean
  error: string | null
  raw: string
  notes: string
  models: string[]
  finishKind: string | null
  truncated: boolean
  reasoningChars: number
  image: PageImageSize | null
  blocks: StoredBlock[]
  figures: PageFigure[]
  /** Wall-clock milliseconds spent on the page. */
  ms: number
}

/** One page as `transcribeOnce()` hands it to the candidate list. */
export interface AttemptPage extends PageSnapshot {
  blocks: NormalizedBlock[]
  notes: string
  raw: string
  /**
   * Failure text, set on the two hand-built failure records. A reply that parsed
   * cleanly carries no key at all, exactly as the JS's spread of `parsePageJson()`
   * left it - the caller reads it with a `typeof` guard.
   */
  error?: string | null
  failureKind: FailureKind | null
  finishKind: string | null
  truncated: boolean
  reasoningChars: number
}

/** One reported page of a page selection. */
export interface PageSelectionInfo {
  /** The `pages` expression as the caller wrote it, or null when none was given. */
  pages: string | null
  /** The `excludePages` expression as the caller wrote it, or null. */
  excludePages: string | null
  /** The 1-based pages this run converts. */
  resolved: number[]
}



/**
 * Cover render seam: page 1 at one DPI.
 *
 * The real renderer is synchronous and the seam is awaited anyway, so a test may
 * hand back either shape - exactly what the JS tolerated.
 */
export type RenderCover = (dpi: number) => RenderedPage | Promise<RenderedPage>

/**
 * Ink seam: the share of a page that carries ink.
 *
 * Awaited on purpose: the real seam is synchronous, a test's may not be.
 */
export type PageInkRatio = (pageIndex: number) => number | Promise<number>

/** One picture embedded in the EPUB, in the shape `buildEpub()` takes. */
export interface FigureAsset {
  href: string
  mediaType: string
  data: Uint8Array
}

/** The page-1 render that becomes the EPUB cover. */
export interface CoverImage {
  href: string
  mediaType: string
  data: Uint8Array
  width: number
  height: number
}


/** What one conversion spent, with the cache-reused spend kept apart. */
export interface RunTokens extends Ledger {
  /** True when at least one call had to be estimated (always a boolean here). */
  estimated: boolean
  /** Historical spend of the pages a cache hit saved this run from paying again. */
  reused: Ledger
}





/** The per-page token accounting the report shows. */
export interface ReportPageTokens {
  page: number
  chars: number
  models: string[]
  /** True when this page cost nothing in this run; its spend is in `reused`. */
  cached: boolean
}

/** Token totals as the report writes them: the run's own spend plus the page breakdown. */
export interface ReportTokens extends RunTokens {
  byPage: ReportPageTokens[]
}

/** One page's entry in the report. */
export interface ReportPage {
  page: number
  source: string
  chars: number
  baselineChars: number
  ratio: number | null
  ok: boolean
  reviewed: boolean
  degraded: boolean
  agreement: number | null
  models: string[]
  finishKind: string | null
  truncated: boolean
  reasoningChars: number
  image: PageImageSize | null
  issues: string[]
  figures: PageFigure[]
  failure: PageFailure | null
  blank: boolean
  error: string | null
  /** Only attached to a page that produced no book text (see {@link reportPage}). */
  raw?: string
  ms: number
}

/** The run counters the report shows. */
export interface ReportStats {
  pagesTranscribed: number
  pagesFromTextLayer: number
  pagesCrossReviewed: number
  pagesDegraded: number
  pagesFailed: number
  pagesBlank: number
  pagesEmpty: number
  pagesUnparsable: number
  pagesTransportFailed: number
  pagesReasoningBudget: number
  blocks: number
  blocksDropped: number
  demotedHeadings: number
  headingsAsProse: number
  blocksJoined: number
  blocksRejectedJoins: number
  chapters: number
  figuresExtracted: number
}

/** The machine-readable report `<book>.report.json` carries. */
export interface Report {
  schema: string
  generatedAt: string
  input: string
  /** The three artifact paths; both EPUB and chapter list are null when nothing was written. */
  outputs: { epub: string | null; report: string; book: string | null }
  bookJsonPath: string | null
  book: {
    title: string
    author?: string
    publisher?: string
    language: string
    /** Pages in the DOCUMENT, not in this run. */
    pages: number
    /** Pages this run covered, so a batch cannot read as a short book. */
    pagesSelected: number
    chapters: number
    cover: boolean
    /** Absolute directory this book's artifacts live in. */
    directory: string
    /** The sanitised name both the directory and the three files carry. */
    outputName: string
    /** True when that directory is the PDF's own (the default). */
    alongsideInput: boolean
  }
  selection: PageSelectionInfo | null
  models: { primary: string; reviewers: string[] }
  stats: ReportStats
  tokens: ReportTokens
  rendering: { requestedDpi: number; effectiveDpi: number; maxEffectiveDpi: number; note: string }
  timing: { totalMs: number }
  warnings: string[]
  limitations: { images: string; layout: string; cover: string; selection: string }
  pages: ReportPage[]
}

/* -------------------------------------------------------------------------- */
/* Run one conversion                                                         */
/* -------------------------------------------------------------------------- */
/* -------------------------------------------------------------------------- */
/* One page                                                                   */
/* -------------------------------------------------------------------------- */


/** What one page contributed besides the record itself. */
interface TranscribeOutcome {
  page: PageRecord
  ledger: Ledger
  furniture: string[]
  assets: FigureAsset[]
  warnings: string[]
  /**
   * Why this page's own text layer was declined, when it had one and the run did
   * not read it. Null for a page with no layer at all (a scan) and for a page the
   * text path did handle, so only the interesting case reaches the report.
   */
  layerRefusal: string | null
}

/**
 * The page's text-layer lines, as the text-only prompt prints them.
 *
 * Lines, not blocks, on purpose: mupdf groups text blocks by proximity and on a
 * real page folds a chapter title into the paragraph under it, so a block-level
 * feed would hand the model one run-on line whose single size is the largest in
 * the block - and the heading/body distinction, the only thing the layer still
 * knows, would be gone. Per line, the title keeps its size and the body keeps
 * its own.
 *
 * Empty lines are dropped rather than sent as blanks: the prompt's
 * one-line-per-entry shape is what tells the model where a paragraph ends.
 *
 * @param blocks - the page's structured-text blocks.
 * @returns one entry per non-empty line, with the size that line was set in.
 */
export function textLinesOf(blocks: readonly PdfBlock[]): PageTextLine[] {
  const out: PageTextLine[] = []
  for (const block of blocks) {
    const lines: ReadonlyArray<{ text: string; size?: number; x?: number; y?: number; w?: number; h?: number }>
      = Array.isArray(block.lines) && block.lines.length > 0
      ? block.lines
      : [block]
    for (const line of lines) {
      const text = line.text.trim()
      if (text === '') continue
      const entry: PageTextLine = typeof line.size === 'number' && line.size > 0 ? { text, size: line.size } : { text }
      // Per-line boxes when the build reports them; a block that omits them still
      // has a block box, which is the best grouping hint left.
      const box = geometryOf(line) ?? geometryOf(block)
      if (box !== null) {
        entry.x = box.x
        entry.y = box.y
        entry.w = box.w
        entry.h = box.h
      }
      out.push(entry)
    }
  }
  return out
}

/** A finite geometry box, or null when the source carries none. */
function geometryOf(source: { x?: number; y?: number; w?: number; h?: number }): { x: number; y: number; w: number; h: number } | null {
  const numbers = [source.x, source.y, source.w, source.h]
  if (!numbers.every(value => typeof value === 'number' && Number.isFinite(value))) return null
  const [x, y, w, h] = numbers as [number, number, number, number]
  if (w <= 0 || h <= 0) return null
  return { x, y, w, h }
}

/**
 * The intrinsic size the attachment store reported for one page image.
 *
 * `attachment` is the store's opaque `ImageAttachmentRef`; only the two
 * dimensions are read, and only when both arrived as numbers. A text-layer page
 * sent no image at all, so it reports null and the report says so.
 *
 * @param block - the image content block, or null when none was sent.
 * @returns the size, or null when there is nothing to report.
 */
function imageSizeOf(block: { type: 'image'; attachment: unknown } | null): PageImageSize | null {
  if (block === null) return null
  const ref: { width?: unknown; height?: unknown; bytes?: unknown } =
    block.attachment !== null && typeof block.attachment === 'object'
      ? block.attachment as { width?: unknown; height?: unknown; bytes?: unknown }
      : {}
  return typeof ref.width === 'number' && typeof ref.height === 'number'
    ? { width: ref.width, height: ref.height, bytes: typeof ref.bytes === 'number' ? ref.bytes : null }
    : null
}


/**
 * Transcribe one page, including retries, cross-review and figure extraction.
 *
 * @param args - page job; `previousTail` is the tail of the page before this one,
 *   when it is known, and `pageInkRatio` is consulted only for a page whose reply
 *   carried no blocks at all.
 * @returns the page record, its token spend, and the figure assets/warnings the
 *   page contributed.
 */



/**
 * Crop every figure the kept page asked for and attach it to the page record.
 *
 * This is deliberately best-effort. The text of the page is already decided and
 * validated by the time it runs, so a bad model box, an out-of-bounds region or
 * a renderer error must cost the picture only: the figure keeps its caption and
 * the run records one warning. Failing the page instead would trade a whole page
 * of recovered text for one illustration.
 *
 * Numbering is per page and follows document order (`fig-<page>-<n>.png`), so a
 * resumed run and a fresh one produce the same href for the same figure.
 */



/**
 * Rebuild the figure assets of a page served from the resume cache.
 *
 * The cache stores `{ bbox, href, bytes }`, not the bitmap: a cache hit sends no
 * model call, but the EPUB still needs the pixels. The box is re-cropped from
 * the same page instead of reading `images/fig-...png` back from disk. The
 * directory now belongs to this book, but re-cropping is still what keeps the
 * rebuild independent of it: the PNG may have been deleted by hand, may have been
 * evicted with the rest of the book directory, or may carry a different DPI after
 * a settings change. Cropping is deterministic, so the rebuilt EPUB is
 * byte-identical to the one the first run wrote, and a bootstrap-only cache hit
 * still costs no model call. If the crop fails, the figure falls back to
 * caption-only (with a warning and its image link removed, so the chapter cannot
 * point at a file the archive does not contain).
 */

/**
 * One human-readable sentence about a figure that fell back to caption-only.
 *
 * Shared by the legacy pipeline and the page service so both produce the same
 * warning line.
 *
 * @param page - 1-based page number.
 * @param label - figure number, or its href when restoring from cache.
 * @param error - what the cropper threw.
 * @returns warning line for `report.warnings`.
 */
export function figureWarning(page: number, label: number | string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error)
  return `page ${page}: figure ${label} could not be cropped from the page image `
    + `(${reason.slice(0, 200)}); its caption is kept without the illustration`
}

/* -------------------------------------------------------------------------- */
/* One model call                                                             */
/* -------------------------------------------------------------------------- */



/**
 * One model call plus parse, recording its spend in the caller's ledger.
 *
 * The ledger is shared by every attempt on a page; a private one here would be
 * thrown away by the caller and the run's token total would stay at zero.
 *
 * Every request carries the run's `sessionId`, because the routing header it
 * feeds is mandatory rather than optional: `opencode-go` rejects a call that
 * arrives without `x-opencode-session` with `400 MissingSessionID`, and the
 * provider uses that id both to route the request and to keep a prompt-prefix
 * cache. What the id has to be is *stable and opaque*, not *a real DSH Session*:
 * a caller-supplied Session id is used when there is one (the tool path forwards
 * the calling Agent's own id), and otherwise the book's derived
 * `pdf2epub-<bookId>` plays the same role for every page of the run — see
 * {@link resolveSessionId}. One id per book is the point: a per-page or random
 * value would route every page as a new conversation and lose the cached prefix
 * each page's prompt reuses.
 *
 * @returns the parsed page and its spend. The page carries `failureKind`
 *   (`'transport'`, `'unparsable'`, `'reasoning-budget'`, or `null`) so the caller
 *   can classify an empty page without re-parsing the model's reply.
 */

/** Concatenate a page's block text for similarity comparison. */
function pageText(page: AttemptPage): string {
  return page.blocks.map(block => block.text).join('\n')
}

/**
 * The words a page ends on, for the next page's prompt.
 * Furniture is skipped because a header or page number says nothing about how the
 * body continues; blocks with no text are skipped for the same reason.
 *
 * @param page - a transcribed page record.
 * @returns the last block's final 80 characters, or null.
 */
export function pageTail(page: PageRecord | undefined): PromptPreviousTail | null {
  const blocks = page?.blocks
  if (!Array.isArray(blocks)) return null
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (DROP_TYPES.has(block.type)) continue
    const text = String(block.text ?? '').trim()
    if (text === '') continue
    return { type: block.type, text: text.slice(-80) }
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */


export interface BuildReportArgs {
  input: string
  epubPath: string | null
  reportPath: string
  bookJsonPath: string | null
  /** Absolute directory this book's artifacts live in. */
  bookDir: string
  /** The sanitised name both the directory and the three files carry. */
  outputName: string
  /** True when `bookDir` sits in the PDF's own directory. */
  alongsideInput: boolean
  title: string
  author: string | undefined
  publisher: string | undefined
  language: string
  pdf: Pick<PdfHandle, 'pageCount'>
  /** Every page slot of the run; unselected pages are holes. */
  pages: Array<PageRecord | undefined>
  flattened: FlattenResult
  chapters: readonly Chapter[]
  tokens: RunTokens
  cachedPages: ReadonlySet<number>
  startedAt: number
  primaryRoute: ModelRoute
  reviewRoutes: readonly ModelRoute[]
  requestedDpi: number
  dpi: number
  /** Figures actually embedded (see `stats.figuresExtracted`). */
  figuresExtracted?: number
  /** Figures that fell back to caption-only. */
  figureWarnings?: string[]
  /** Pages whose own text layer was declined, summarised per reason. */
  layerWarnings?: string[]
  /** Warnings about where the artifacts live (legacy page-cache migration, a cover that could not be written next to the book). */
  pathWarnings?: string[]
  /** Resolved page selection, or null for a whole-book run. */
  selection?: PageSelectionInfo | null
  /** True when a cover image was embedded. */
  cover?: boolean
  /** The size the cover render produced. */
  coverSize?: { width: number | null; height: number | null } | null
  /** Why the requested cover is missing, when it is. */
  coverWarning?: string | null
  /** True for the report of a run that produced no book text. */
  failed?: boolean
  /** Extra warning lines a caller owns (the page service records one here). */
  extraWarnings?: string[]
}

/**
 * Build the machine-readable report.
 *
 * `tokens` is the run's own spend (with `reused` alongside it); `byPage` is
 * derived here because the per-page cached flag only exists at run level.
 *
 * `stats.pagesFailed` is not "the call threw": it counts every page that
 * contributed no book text (no blocks, an `error`, or furniture only), and the
 * same predicate gates the page cache. That is why the warning can promise that
 * a plain re-run retries them - a failed page was never written to the cache.
 * The one exception is a measured blank page (`blank-page`): it contributes no
 * text either, but that is the right answer for the page, so it is counted in
 * `stats.pagesBlank` instead, stays out of `pagesFailed`/`pagesDegraded`, and is
 * cached (see {@link pageCacheable}).
 *
 * The same builder serves the diagnostic report written for a run that produced
 * no book at all (`failed: true`, `chapters: []`): same keys, same page entries,
 * so a reader can diff a failure against a success, and 0 chapters instead of
 * the placeholder chapter `buildChapters()` would otherwise hand back. `outputs`
 * and `bookJsonPath` are null there because neither file was written.
 *
 * @returns the report object, ready to serialise.
 */
export function buildReport(args: BuildReportArgs): Report {
  const { input, epubPath, reportPath, bookJsonPath, bookDir, outputName, alongsideInput, title, author, publisher, language, pdf, pages, flattened, chapters, tokens, cachedPages, startedAt, primaryRoute, reviewRoutes, requestedDpi, dpi, failed = false } = args
  // The JS took "an integer or nothing" here; the `typeof` guard is that check,
  // typed so the number the report carries is never `undefined`.
  const figuresExtracted = typeof args.figuresExtracted === 'number' && Number.isInteger(args.figuresExtracted)
    ? args.figuresExtracted
    : 0
  const figureWarnings: string[] = Array.isArray(args.figureWarnings) ? args.figureWarnings : []
  const pathWarnings: string[] = Array.isArray(args.pathWarnings) ? args.pathWarnings : []
  const layerWarnings: string[] = Array.isArray(args.layerWarnings) ? args.layerWarnings : []
  const selection = args.selection ?? null
  const cover = args.cover === true
  const coverSize = args.coverSize ?? null
  const coverWarning = typeof args.coverWarning === 'string' && args.coverWarning !== '' ? args.coverWarning : null
  const list = pages.filter((page): page is PageRecord => page !== undefined)
  // A blank page is not a failed page: it has no book text, but the emptiness is
  // a fact about the book, not something the conversion got wrong. It is counted
  // on its own (`stats.pagesBlank`) and kept out of every failure count and
  // warning, so a run that hit three real blank pages reports no failure at all.
  const blankPages = list.filter(page => isBlankPage(page))
  const failedPages = list.filter(page => !isBlankPage(page) && !pageCacheable(page))
  // One count per failure class: the four causes have different fixes, so the
  // report must not fold them into `pagesFailed` alone. Their sum can stay below
  // `pagesFailed` - a reply that is nothing but page furniture fails without
  // being any of the four (see `failureCounts()`).
  const counts = failureCounts(failedPages)
  const failureWarning = pagesFailedWarning(failedPages)
  const reasoningWarning = reasoningBudgetWarning(counts)
  return {
    schema: 'dsh-pdf2epub/report@1',
    generatedAt: new Date().toISOString(),
    input,
    outputs: { epub: epubPath, report: reportPath, book: bookJsonPath },
    bookJsonPath,
    // `pages` stays the size of the DOCUMENT and `pagesSelected` says how much of
    // it this run covered, so a 40-page batch of a 765-page book reads
    // "pages 765, pagesSelected 40" instead of pretending the book is 40 pages.
    book: {
      title,
      author,
      // Absent when neither the request nor the PDF had one; `JSON.stringify`
      // drops the key, so a report on a book without a publisher has no field to
      // misread as "unknown publisher".
      ...(publisher === undefined ? {} : { publisher }),
      language,
      pages: pdf.pageCount,
      pagesSelected: selection === null ? pdf.pageCount : selection.resolved.length,
      chapters: chapters.length,
      cover,
      // Where the artifacts are, so a caller does not have to re-derive the
      // sanitised directory name from the input path. `outputName` is the name the
      // directory AND the three files carry; `alongsideInput` says whether that
      // directory is the PDF's own (the default) or a caller-chosen `outputDir`.
      directory: bookDir,
      outputName,
      alongsideInput,
    },
    // The selection is echoed so a batched report can be matched to the request
    // that produced it; null means "the whole document".
    selection,
    models: {
      primary: `${primaryRoute.provider}/${primaryRoute.model}`,
      reviewers: reviewRoutes.map(route => `${route.provider}/${route.model}`),
    },
    stats: {
      pagesTranscribed: list.length,
      // Pages read from the PDF's own text layer, i.e. those that cost no page
      // render at all. A page whose layer was refused (an OCR overlay, no font
      // evidence, unreadable glyphs) is `vlm+text-layer` and is deliberately not
      // counted here: it was transcribed from the image, which is the thing this
      // number describes saving.
      pagesFromTextLayer: list.filter(page => page.source === 'text-layer').length,
      pagesCrossReviewed: list.filter(page => page.reviewed).length,
      pagesDegraded: list.filter(page => page.degraded).length,
      pagesFailed: failedPages.length,
      // Pages that are *visually blank* (measured ink below the threshold) and
      // whose empty answer was therefore accepted. They count here and nowhere
      // else: not in `pagesFailed`, not in `pagesDegraded`, not in `pagesEmpty`,
      // and they do not produce the "produced no text" warning.
      pagesBlank: blankPages.length,
      // How the pages that produced no text split up: parsed to zero blocks
      // (`pagesEmpty`), parsed to something that is not JSON (`pagesUnparsable`),
      // never answered at all (`pagesTransportFailed`), or answered only with
      // reasoning (`pagesReasoningBudget`). A blank page is none of these.
      pagesEmpty: counts['empty-blocks'],
      pagesUnparsable: counts.unparsable,
      pagesTransportFailed: counts.transport,
      // The call worked and the model really produced tokens, but all of them
      // went to reasoning: a token-budget problem, not a provider or prompt one.
      pagesReasoningBudget: counts['reasoning-budget'],
      blocks: flattened.blocks.length,
      blocksDropped: flattened.dropped,
      // `h1`/`h2` blocks that were not chapter titles after all: running heads the
      // model typed as headings, and repeated chapter-level titles (see
      // `flattenPages`). They are part of `blocksDropped` too; this number exists
      // so a QC pass can see the defect was recognised instead of silently losing
      // structure.
      demotedHeadings: flattened.demotedHeadings,
      // Headings that were really the rest of the paragraph above - one sentence
      // printed across a page break, whose second half the model set apart and
      // reported as an `h2`/`h3` (`…他真是` | `一个勇士！`). They were sewn back
      // into that paragraph, so the book has neither a broken sentence nor a bold
      // fragment standing in it. Not part of `blocksDropped`: the text is kept.
      headingsAsProse: flattened.proseHeadings,
      blocksJoined: flattened.joined,
      blocksRejectedJoins: flattened.rejectedJoins,
      chapters: chapters.length,
      // Pictures, not figure blocks: a figure the model boxed and the renderer
      // cropped, whose bytes are in the archive. Caption-only figures (no bbox,
      // rejected bbox, or a failed crop) are not counted.
      figuresExtracted,
    },
    tokens: {
      ...tokens,
      byPage: list.map(page => ({
        page: page.page,
        chars: page.chars,
        models: page.models,
        // True when this page cost nothing in this run; its spend is in `reused`.
        cached: cachedPages.has(page.page),
      })),
    },
    rendering: {
      requestedDpi,
      effectiveDpi: dpi,
      maxEffectiveDpi: MAX_EFFECTIVE_DPI,
      note: 'above the effective ceiling the provider projection downsamples the page, so extra DPI changes nothing the model sees',
    },
    timing: { totalMs: Date.now() - startedAt },
    // Empty unless a page ended up with nothing to contribute. A `completed`
    // conversion is still true - the book was written - so the honest signal is
    // this list plus `stats.pagesFailed` and the per-page `error`, not a status
    // code the report does not own. A report written for a run that produced no
    // book says so in its own words as well: it is the run's only artifact.
    warnings: [
      ...(failureWarning === null ? [] : [failureWarning]),
      ...(reasoningWarning === null ? [] : [reasoningWarning]),
      ...figureWarnings,
      // Pages that HAD a text layer the pipeline declined to read: the run paid
      // for their images, and without this line nothing would say why the cheap
      // path did not engage (see `assessTextLayer`).
      ...layerWarnings,
      // Where the files went: a legacy page cache that could not be moved, or a
      // cover that could not be written beside the book. Neither costs a page.
      ...pathWarnings,
      ...(coverWarning === null ? [] : [coverWarning]),
      ...(failed === true ? [NO_BOOK_TEXT_WARNING] : []),
      ...(Array.isArray(args.extraWarnings) ? args.extraWarnings : []),
    ],
    limitations: {
      images: 'figures are cropped from the page bitmap when the model supplies a usable bbox; '
        + 'a figure without one keeps its caption only, and the page bitmap itself is never embedded',
      layout: `one book, one directory: the EPUB, its two JSON sidecars, the page cache under pages/ and `
        + `the pictures under images/ all live in ${bookDir}`,
      cover: cover
        // The report states the size the renderer actually produced: the 1400px
        // target is a request, and the page box plus whole-DPI rounding decide
        // the number that lands in the archive (1403px is one DPI step away from
        // 1390px). Claiming the target here would contradict the file.
        ? `the cover is page 1 of the PDF rendered as a PNG ${coverSizeText(coverSize)}`
          + ' (the target is 1400px on its long edge; the page box and whole-DPI rounding decide the '
          + 'exact size); it is not a page of the text'
        : 'no cover image is embedded, so a shelf view shows the placeholder of the reader',
      selection: selection === null
        ? 'this run covered the whole document'
        : 'this run covered a page selection: the pages outside it are neither transcribed nor embedded, '
          + 'but their page cache entries are untouched and a later run reuses them',
    },
    pages: list.map(page => reportPage(page)),
  }
}

/**
 * One page's entry in the report.
 *
 * `error` says what happened; `failure` says which family it belongs to; `raw` is
 * the opening of the model's own reply. `raw` is attached only when the page
 * produced no book text - on a healthy page it would be a second copy of the
 * book, and the report is meant to describe the run, not archive it.
 * `reasoningChars` is kept for every page: on a page whose answer was crowded out
 * by thinking it is the only surviving measure of what the model did spend the
 * budget on, and on a normal page it says whether thinking ran at all.
 *
 * @param page - page record.
 * @returns report entry.
 */
function reportPage(page: PageRecord): ReportPage {
  const failure = page.failure ?? null
  const error = page.error ?? null
  return {
    page: page.page,
    source: page.source,
    chars: page.chars,
    baselineChars: page.baselineChars,
    ratio: page.ratio === null ? null : Number(page.ratio.toFixed(3)),
    ok: page.ok,
    reviewed: page.reviewed,
    degraded: page.degraded,
    agreement: page.agreement === null ? null : Number(page.agreement.toFixed(3)),
    models: page.models,
    finishKind: page.finishKind,
    truncated: page.truncated,
    reasoningChars: Number.isInteger(page.reasoningChars) ? page.reasoningChars : 0,
    image: page.image,
    issues: page.issues,
    // `{ bbox, href, bytes }` per embedded picture; empty for a caption-only
    // figure, so the report says whether the plate made it into the book.
    figures: Array.isArray(page.figures) ? page.figures : [],
    // One of `empty-blocks` / `unparsable` / `transport` / `reasoning-budget` /
    // `blank-page`; null for a normal page.
    failure,
    // True for a page that is visually blank: the model's empty answer was
    // correct, `ok` is true and the page is cached. False everywhere else.
    blank: page.blank === true,
    // The failure text, so a reader can tell "the model was rate limited" from
    // "the page really is blank"; null when the page came back normally.
    error,
    ...(error === null && failure === null ? {} : { raw: page.raw ?? '' }),
    ms: page.ms,
  }
}



/** Failure counts by class, with `other` for a page none of the four explain. */
interface FailureCounts {
  'empty-blocks': number
  unparsable: number
  transport: number
  'reasoning-budget': number
  other: number
}

/**
 * Count failed pages by failure class.
 *
 * `other` covers a page that produced no book text without being one of the four
 * classes - a reply consisting only of page furniture, or blocks whose text is
 * empty - so the counts always add up to `pagesFailed`.
 *
 * @param failedPages - pages that produced no book text.
 * @returns counts.
 */
function failureCounts(failedPages: readonly { failure?: PageFailure | null }[]): FailureCounts {
  const counts: FailureCounts = { 'empty-blocks': 0, unparsable: 0, transport: 0, 'reasoning-budget': 0, other: 0 }
  for (const page of failedPages) {
    const failure = page?.failure
    if (failure === 'empty-blocks' || failure === 'unparsable' || failure === 'transport' || failure === 'reasoning-budget') {
      counts[failure] += 1
    } else {
      counts.other += 1
    }
  }
  return counts
}



/**
 * One human-readable sentence about the pages that produced no text, or null.
 * Page numbers are capped so a broken 400-page run cannot produce a novel.
 *
 * The classification clause is what makes this sentence actionable: "6 pages
 * produced no text: 6 returned empty blocks" points at the scan or the prompt,
 * "6 returned unparsable JSON" points at the model or the schema, "6 failed
 * with a transport error" points at the provider, and "6 ran out of output budget
 * on reasoning" points at the token budget - which {@link reasoningBudgetWarning}
 * then spells out, because that one is a setting rather than a fault.
 *
 * @param failedPages - failed page records, in page order.
 * @returns warning text, or null when every page produced text.
 */
function pagesFailedWarning(failedPages: readonly PageRecord[]): string | null {
  if (failedPages.length === 0) return null
  const listed = failedPages.slice(0, 10).map(page => page.page).join(', ')
  const numbers = failedPages.length > 10 ? `${listed}, …` : listed
  const noun = failedPages.length === 1 ? 'page' : 'pages'
  return `${failedPages.length} ${noun} produced no text${failureBreakdown(failedPages)} (page ${numbers}); `
    + 'failed pages are not cached, so running this conversion again retries them'
}

/**
 * A second sentence for a run whose failures were caused by the thinking budget,
 * or null when none were.
 *
 * The summary already says how many pages ran out of budget on reasoning; this
 * says what to do about it. It is worth its own line because the fix is a setting
 * rather than a bug hunt: on a route that cannot disable thinking, `maxTokens` is
 * the only lever the settings expose, and without this sentence a reader would go
 * looking for a scan or prompt problem instead. It only ever appears when such a
 * page exists, so a healthy run's `warnings` stays empty.
 *
 * @param counts - failure counts of the run.
 * @returns warning text, or null when no page lost its answer to reasoning.
 */
function reasoningBudgetWarning(counts: FailureCounts): string | null {
  const pages = counts['reasoning-budget']
  if (pages === 0) return null
  const noun = pages === 1 ? 'page' : 'pages'
  return `${pages} ${noun} returned no text because the reasoning phase left nothing for the answer; `
    + 'this model cannot disable reasoning, so raise maxTokens in the advanced settings'
}

/**
 * The classification clause of {@link pagesFailedWarning}, including its colon:
 * `": 3 returned empty blocks, 2 returned unparsable JSON, 1 failed with a
 * transport error"`, or `''` when nothing was classified.
 *
 * "Transport" rather than "HTTP" on purpose: the class covers a 429, an aborted
 * stream, a network error and an empty answer alike, and naming one of those
 * causes for all of them would send the reader looking in the wrong place.
 *
 * @param failedPages - failed page records.
 * @returns clause to append, or the empty string.
 */
function failureBreakdown(failedPages: readonly PageRecord[]): string {
  const counts = failureCounts(failedPages)
  const parts: string[] = []
  if (counts['empty-blocks'] > 0) parts.push(`${counts['empty-blocks']} returned empty blocks`)
  if (counts.unparsable > 0) parts.push(`${counts.unparsable} returned unparsable JSON`)
  if (counts.transport > 0) parts.push(`${counts.transport} failed with a transport error`)
  if (counts['reasoning-budget'] > 0) parts.push(`${counts['reasoning-budget']} ran out of output budget on reasoning`)
  if (counts.other > 0) parts.push(`${counts.other} returned no usable blocks`)
  return parts.length === 0 ? '' : `: ${parts.join(', ')}`
}

/**
 * True when a page is a measured blank page.
 *
 * The flag is written when the page is stored and survives in the page cache, so a
 * cached blank page is recognised on every later run without measuring anything
 * again.
 *
 * @param page - a page record.
 * @returns true only for a page explicitly marked blank.
 */
export function isBlankPage(page: unknown): boolean {
  return page !== null && typeof page === 'object' && (page as { blank?: unknown }).blank === true
}

/**
 * `DROP_TYPES.has(block.type)` for a block whose `type` may be anything.
 *
 * The JS called `.has()` with whatever the reply carried; a non-string is not a
 * member of the set, which is what this guard says.
 */
function blockIsFurniture(block: { type?: unknown }): boolean {
  const type = block.type
  return typeof type === 'string' && DROP_TYPES.has(type)
}

/** The slice of a page record {@link pageHasBookText} reads. */
interface PageTextProbe {
  blocks?: unknown
  error?: unknown
}

/**
 * True when a page produced book text, which is the condition for writing its
 * resume-cache entry - see {@link pageCacheable} for the blank-page exception.
 *
 * All three parts are load-bearing: an empty block list is a failed call; an
 * `error` marks a failed or cancelled call; and a page consisting only of page
 * furniture contributes no book text because `flattenPages()` drops those
 * blocks, so caching it would still leave a hole in the next run's book.
 *
 * @param page - a page record (untrusted when it comes back from the cache).
 * @returns true when the page may enter the book.
 */
export function pageHasBookText(page: unknown): boolean {
  if (page === null || typeof page !== 'object') return false
  const probe = page as PageTextProbe
  const blocks: unknown[] = Array.isArray(probe.blocks) ? probe.blocks : []
  if (blocks.length === 0) return false
  if (typeof probe.error === 'string' && probe.error !== '') return false
  return blocks.some(block => block !== null && typeof block === 'object'
    && !blockIsFurniture(block as { type?: unknown })
    && String((block as { text?: unknown }).text ?? '').trim() !== '')
}

/**
 * True when a page may be written to the resume cache.
 *
 * This is {@link pageHasBookText} plus two exceptions. The blank-page fix
 * needs: a measured blank page is cached with `blocks: []` and `blank: true`,
 * because that empty list is the correct answer and re-transcribing it on every
 * run is pure cost. The exception cannot be used to smuggle a failure in: the
 * record must still carry no `error` and must really have zero blocks, so a page
 * that came back with a truncated reply or a 429 is still never cached. The
 * second exception is the plate page of an illustrated book: no prose at all,
 * but a figure that was actually cropped (`figures` with an `href`) is book
 * content, and dropping the page would lose the picture *and* block assembly
 * forever, since no transcription of it can ever produce prose.
 *
 * @param page - a page record.
 * @returns true when the page may enter the cache.
 */
export function pageCacheable(page: unknown): boolean {
  if (isBlankPage(page)) {
    const record = page as { error?: unknown; blocks?: unknown }
    return (record.error ?? null) === null && Array.isArray(record.blocks) && record.blocks.length === 0
  }
  const record = page as { error?: unknown; figures?: unknown }
  if ((record.error ?? null) === null && Array.isArray(record.figures)
    && record.figures.some(figure => figure !== null && typeof figure === 'object'
      && typeof (figure as { href?: unknown }).href === 'string' && (figure as { href: string }).href !== '')) {
    return true
  }
  return pageHasBookText(page)
}

/**
 * The first readable metadata value, with XML-illegal code points removed.
 *
 * The order the callers pass is the priority order: the caller's own request,
 * then the PDF's own metadata, then the file name. A blank value is treated as
 * absent, so an empty string handed to the tool does not shadow a real title.
 *
 * @param candidates - values in priority order.
 * @returns the first cleaned, non-empty value, or `''`.
 */
export function firstMetadataText(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const text = stripIllegalXml(candidate).trim()
    if (text !== '') return text
  }
  return ''
}

/* -------------------------------------------------------------------------- */
/* Page selection                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Characters a hand-typed page expression may use for "and" and for a range.
 *
 * The expression is typed by a human on a Chinese keyboard, so the full-width
 * comma, the ideographic comma and the several dashes a Chinese IME produces are
 * all accepted as their ASCII equivalents. Normalising them here (instead of
 * rejecting them) keeps the error messages about real mistakes.
 */
const PAGE_EXPRESSION_SEPARATORS = /[，、;；]/g
const PAGE_EXPRESSION_DASHES = /[–—－~～﹣]/g

/** Full-width digits a Chinese IME produces, mapped back to ASCII. */
function asciiDigits(value: string): string {
  return value.replace(/[\uff10-\uff19]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
}

/**
 * Parse one page expression such as `"1-5,31-35,73"`.
 *
 * Grammar: comma-separated tokens, each either a single 1-based page number or an
 * inclusive `first-last` range. The result is sorted ascending and de-duplicated,
 * so `"3,1-2,2"` is exactly `[1, 2, 3]` and a caller cannot accidentally make the
 * pipeline transcribe a page twice.
 *
 * @param expression - the `pages` / `excludePages` value.
 * @param pageCount - pages in the document, for the bounds check.
 * @param optionName - option name, used in every error message.
 * @returns ascending, unique, in-range 1-based page numbers.
 * @throws {Error} on bad syntax, a reversed range, an out-of-range page or an empty expression.
 */
export function parsePageList(expression: unknown, pageCount: number, optionName: string): number[] {
  const source = String(expression ?? '')
  const text = asciiDigits(source.replace(PAGE_EXPRESSION_SEPARATORS, ',').replace(PAGE_EXPRESSION_DASHES, '-')).trim()
  if (text === '') {
    throw new Error(`pdf2epub: "${optionName}" is empty; give pages as "1-5,31-35,73", or omit the option to use every page`)
  }
  const pages = new Set<number>()
  for (const rawToken of text.split(',')) {
    const token = rawToken.trim()
    if (token === '') {
      throw new Error(`pdf2epub: "${optionName}" has an empty entry in ${JSON.stringify(source)}; `
        + 'pages are separated by single commas, as in "1-5,31-35,73"')
    }
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(token)
    const singleMatch = rangeMatch === null ? /^(\d+)$/.exec(token) : null
    // The two exec results are checked together, exactly as in the JS: a token
    // that reaches the next line matched one of the two shapes.
    const match = rangeMatch ?? singleMatch
    if (match === null) {
      throw new Error(`pdf2epub: "${optionName}" cannot read ${JSON.stringify(token)} from ${JSON.stringify(source)}; `
        + 'each entry must be a page number ("73") or an inclusive range ("31-35")')
    }
    const first = Number(rangeMatch === null ? match[1] : rangeMatch[1])
    const last = Number(rangeMatch === null ? match[1] : rangeMatch[2])
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) {
      throw new Error(`pdf2epub: "${optionName}" uses ${JSON.stringify(token)}, which is not a usable page number`)
    }
    if (first < 1 || last < 1) {
      throw new Error(`pdf2epub: "${optionName}" uses ${JSON.stringify(token)}, but page numbers start at 1`)
    }
    if (first > last) {
      throw new Error(`pdf2epub: "${optionName}" names the range ${JSON.stringify(token)}, which runs backwards; `
        + 'write the first page of the range first ("5-9", not "9-5")')
    }
    if (last > pageCount) {
      throw new Error(`pdf2epub: "${optionName}" names page ${last} of ${JSON.stringify(token)}, `
        + `but this document has ${pageCount} page${pageCount === 1 ? '' : 's'} (1-${pageCount})`)
    }
    for (let page = first; page <= last; page += 1) pages.add(page)
  }
  return [...pages].sort((left, right) => left - right)
}

export interface PageSelection {
  /** 0-based indices into the document. */
  indices: number[]
  /** The same pages, 1-based. */
  pages: number[]
  /** What the report echoes, or null for a whole-book run. */
  info: PageSelectionInfo | null
}

/**
 * The pages one run converts, as 0-based indices plus what the report says.
 *
 * `pages` narrows the run to a subset; `excludePages` is subtracted from whatever
 * that subset is (or from the whole document when `pages` is absent). The
 * resolved set is never empty: an expression that removes every page is a caller
 * error rather than a run that silently writes an empty book.
 *
 * This is the batching seam, and it deliberately does not touch the cache: the
 * page directory is still keyed by the whole book plus the page number (see
 * {@link settingsFingerprint}), so a batch and the final whole-book run share
 * every page they have in common.
 *
 * @param spec - run request.
 * @param pageCount - pages in the document.
 * @returns 0-based indices, the same pages 1-based, and the report's description
 *   of the selection (null for a whole-book run).
 * @throws {Error} when an expression is malformed or the selection is empty.
 */
export function resolvePageSelection(spec: ConversionSpec, pageCount: number): PageSelection {
  const requested = spec.pages === undefined ? null : parsePageList(spec.pages, pageCount, 'pages')
  const excluded = spec.excludePages === undefined ? null : parsePageList(spec.excludePages, pageCount, 'excludePages')
  const removed = new Set<number>(excluded ?? [])
  const chosen = (requested ?? range(1, pageCount + 1)).filter(page => !removed.has(page))
  if (chosen.length === 0) {
    const detail = requested === null
      ? `"excludePages" removes every page of this ${pageCount}-page document`
      : `"excludePages" removes all ${requested.length} page(s) named by "pages"`
    throw new Error(`pdf2epub: the page selection is empty: ${detail}`)
  }
  return {
    indices: chosen.map(page => page - 1),
    pages: chosen,
    // A whole-book run reports no selection at all, so a reader can tell "the
    // book has 765 pages and all of them were converted" from "40 of 765".
    info: requested === null && excluded === null
      ? null
      : {
        pages: requested === null ? null : String(spec.pages),
        excludePages: excluded === null ? null : String(spec.excludePages),
        resolved: chosen,
      },
  }
}

/* -------------------------------------------------------------------------- */
/* Cover image                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Render page 1 as the EPUB cover image.
 *
 * The page bitmap is the only picture this plugin can produce - the renderer
 * emits PNG and nothing else - so the cover is a PNG whose long edge lands as
 * close to {@link COVER_LONG_EDGE} as a whole DPI can get. The DPI that gets
 * there is derived from the page box (points are 1/72 inch) instead of rendering
 * at the transcription DPI and downscaling, which would need an image library
 * this package does not have.
 *
 * Whole-DPI rounding is what makes the target unreachable exactly: an A4 page is
 * 1403px tall at 120 DPI and 1391px at 119, so the loop below renders once more
 * at the neighbouring DPI and keeps that result only when it is closer to the
 * target *and* does not overshoot it. The size that was kept is returned so the
 * report can state it instead of repeating the target.
 *
 * @param pdf - open PDF handle.
 * @param renderPage - page-1 renderer (`pdf.renderPage(0, ...)`, or the caller's seam).
 * @returns asset for `buildEpub`, plus the rendered size.
 * @throws {Error} when page 1 cannot be rendered (the caller turns that into a warning).
 */
export async function renderCoverImage(pdf: Pick<PdfHandle, 'info'>, renderPage: RenderCover): Promise<CoverImage> {
  const info = pdf.info()
  const longEdgePoints = Math.max(Number(info?.pageWidth) || 0, Number(info?.pageHeight) || 0)
  if (longEdgePoints <= 0) throw new Error('page 1 has no usable page box')
  const target = Math.max(1, Math.round((COVER_LONG_EDGE * 72) / longEdgePoints))
  let rendered: RenderedPage = await renderPage(target)
  let longEdge = Math.max(rendered.width, rendered.height)
  if (longEdge > 0 && longEdge !== COVER_LONG_EDGE) {
    // One neighbour only: ceil when the render came out short, floor when it
    // overshot. A second render costs one page bitmap, and the result is kept
    // only if it is the better of the two - inside the target if either is, and
    // closer to it otherwise.
    const ratio = COVER_LONG_EDGE / longEdge
    const candidate = Math.max(1, ratio > 1 ? Math.ceil(target * ratio) : Math.floor(target * ratio))
    if (candidate !== target) {
      const retry = await renderPage(candidate)
      const retryEdge = Math.max(retry.width, retry.height)
      if (isBetterCoverEdge(retryEdge, longEdge)) {
        rendered = retry
        longEdge = retryEdge
      }
    }
  }
  if (!(rendered.png instanceof Uint8Array) || rendered.png.length === 0) {
    throw new Error('the renderer produced no PNG bytes for page 1')
  }
  return {
    href: COVER_HREF,
    mediaType: 'image/png',
    data: rendered.png,
    width: Number(rendered.width) || 0,
    height: Number(rendered.height) || 0,
  }
}

/**
 * `dcterms:modified` for one run: the caller's value, or the input file's mtime.
 *
 * The fallback is deliberately not `Date.now()`. Reproducibility is a contract of
 * this module (`build.js` fixes the zip mtime for the same reason): rebuilding a
 * book from its page cache is supposed to produce the same archive, and a wall
 * clock would make every rerun differ in one metadata field. The input file's own
 * modification time is a real date, is stable for as long as the source is, and
 * is what the book was produced from. `buildEpub` still rejects anything that is
 * not a usable date, so a bad `spec.modified` fails loudly at the edge.
 *
 * @param explicit - `spec.modified`, when the caller supplied one (`Date` or ISO 8601).
 * @param info - `stat` result for the input file.
 * @returns `YYYY-MM-DDThh:mm:ssZ`.
 */
export function resolveModified(explicit: unknown, info: { mtimeMs?: number } | null): string {
  const asIso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (explicit instanceof Date && !Number.isNaN(explicit.getTime())) return asIso(explicit)
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const mtimeMs = info?.mtimeMs
  const mtime = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) ? mtimeMs : Date.now()
  return asIso(new Date(Math.trunc(mtime / 1000) * 1000))
}

/**
 * The cover size as the report states it, e.g. `960×1390px`.
 * @param size - rendered cover size.
 * @returns a human-readable size, or a phrase when the size is unknown.
 */
function coverSizeText(size: { width: number | null; height: number | null } | null): string {
  const width = Number(size?.width)
  const height = Number(size?.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'on page 1 of the PDF'
  }
  return `${Math.trunc(width)}×${Math.trunc(height)}px`
}

/**
 * Whether `candidate` is a better cover long edge than `current`.
 *
 * The 1400px target is a ceiling first and a goal second: a size above
 * {@link COVER_LONG_EDGE} loses to any size below it, and between two sizes on
 * the same side of the target the one nearer it wins. Whole-DPI rounding puts
 * 1403 and 1391 one DPI apart on the same A4 page, so both sides have to be
 * compared, not just the overshoot.
 *
 * @param candidate - long edge of the retry.
 * @param current - long edge of the first render.
 * @returns true when the retry should replace the first render.
 */
function isBetterCoverEdge(candidate: number, current: number): boolean {
  if (!(candidate > 0)) return false
  if (!(current > 0)) return true
  const candidateInside = candidate <= COVER_LONG_EDGE
  const currentInside = current <= COVER_LONG_EDGE
  if (candidateInside !== currentInside) return candidateInside
  return candidateInside ? candidate > current : candidate < current
}

/* -------------------------------------------------------------------------- */
/* Fingerprints                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Fingerprint of the input file: absolute path, size and mtime.
 *
 * A content hash of the whole book would be more exact but costs a full read on
 * every run, which is heavier than the transcription it protects; size+mtime is
 * enough to make "a different file now sits at this path" a different cache
 * entry, and that is the stale-cache failure this guards against. The value is
 * written into every cache entry as `input` and compared on the way back in (see
 * `cacheProblem()`), which is where the separation between two books lives now
 * that the directory is named after the file instead of after this hash.
 *
 * @param inputPath - resolved absolute input path.
 * @param info - `stat` result for the input.
 * @returns 12 hex characters, safe as a path segment.
 */
export function inputFingerprint(inputPath: string, info: { size?: number; mtimeMs?: number } | null): string {
  const rawSize = info?.size
  const rawMtime = info?.mtimeMs
  const size = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : 0
  const mtime = typeof rawMtime === 'number' && Number.isFinite(rawMtime) ? Math.trunc(rawMtime) : 0
  return createHash('sha256').update(`${inputPath}\u0000${size}\u0000${mtime}`).digest('hex').slice(0, 12)
}

/**
 * Fingerprint of the settings that produced a page: effective DPI and the
 * primary route. `PROMPT_VERSION` and the input fingerprint are part of the same
 * conceptual key, but both are enforced by `readCache()`'s payload check instead
 * of the directory name, so bumping one heals every stale entry in place rather
 * than orphaning a directory per version.
 *
 * The page selection (`pages` / `excludePages`) is deliberately NOT part of this
 * key. An entry means "page N of this book, produced with these settings", which
 * is just as true when the page came out of a 40-page batch as when it came out of
 * the final whole-book run - and that is the whole point of batching a 700-page
 * scan. Folding the selection in would make every batch a cold start, and the user
 * would then be tempted to split the PDF instead, which changes
 * {@link inputFingerprint} and throws the entire cache away.
 *
 * @param dpi - effective render DPI.
 * @param route - primary model route.
 * @returns directory-safe settings segment, for example `100-fake_model`.
 */
export function settingsFingerprint(dpi: number, route: ModelRoute): string {
  // A model-free run says so in the directory name: no route took part in the
  // text, so mixing it with a model's cache would misreport where pages came from.
  if (route.provider === 'ocr' && route.model === 'ocr') return `${dpi}-ocr`
  return `${dpi}-${safeSegment(`${route.provider}/${route.model}`)}`
}

/**
 * Make an arbitrary string usable as one path segment on every platform.
 * Two routes that sanitise to the same segment cannot silently share entries:
 * the payload records the exact model, and `readCache()` treats the mismatch as
 * a miss (and deletes the entry).
 */
function safeSegment(value: unknown): string {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48)
  return cleaned === '' ? 'model' : cleaned
}

/* -------------------------------------------------------------------------- */
/* The book's output directory                                                */
/* -------------------------------------------------------------------------- */

/**
 * Longest book directory name, counted in characters rather than bytes.
 *
 * The name is the input file's own stem, and a real book's file name is long: a
 * `巴布尔回忆录 (（印）巴布尔著, 巴布爾 (Babur, Emperor of Hindustan etc.)…` is
 * one file, and a tight cap would cut away the part a human recognises. 100 is
 * the budget that still fits: the deepest path this plugin builds is
 * `<bookDir>/pages/<dpi>-<provider>_<model>/00001.json`, roughly 50 more
 * characters, so this plus that stays inside Windows' 260-character MAX_PATH for
 * any sane output directory. Counted in code points, not bytes - a byte budget
 * would cut a Chinese title at about 33 characters - and never in the middle of a
 * surrogate pair, which is why the cut uses `[...value]`.
 */
const MAX_BOOK_DIR_CHARS = 100

/**
 * Characters Windows forbids in a file or directory name.
 *
 * `\ / : * ? " < > |` are the illegal ones, and the C0 controls (plus DEL and the
 * C1 range) are rejected as well. They are all replaced with `_` rather than
 * dropped, so `A/B` and `A B` cannot collapse onto one directory by accident.
 */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g

/** Names Windows reserves for devices, whether or not an extension follows them. */
const WINDOWS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/**
 * The directory one book's artifacts live in, derived from the input file's name.
 *
 * WHY THE FILE NAME AND NOT THE TITLE: a title can come from the caller on one
 * run and from the PDF's own metadata (`/Title`) on the next, so a directory named
 * after it moves under the same input file - a resumed run would miss the cache
 * that was right there. The file name is stable, predictable, and already means
 * "this book" to the person who saved it, so `<outputDir>/<pdf file name>/` is a
 * directory a user can point at and recognise.
 *
 * The rules are Windows': illegal characters and control characters become `_`,
 * trailing dots and spaces are dropped (Windows cannot keep them), a reserved
 * device name gets a `_` inside its stem, and the whole name is capped at
 * {@link MAX_BOOK_DIR_CHARS} characters with the head kept. A name that sanitises
 * to nothing at all becomes `book`, which is the one case where the result does
 * not describe the input.
 *
 * @param fileNameStem - the input file's name WITHOUT its extension, as
 *   `path.basename(inputPath, path.extname(inputPath))` produces it. The caller
 *   strips the extension, not this function: a stem may legitimately contain dots
 *   (`第1卷.上册`), so guessing where an extension starts would corrupt it.
 * @returns a directory name that is legal on Windows and never empty.
 */
export function bookDirectoryName(fileNameStem: string): string {
  const safe = sanitizeDirectoryName(fileNameStem)
  // Only reachable when the input file is named entirely out of dots and spaces
  // (`...`), or when the caller passes something empty. A directory still has to
  // exist, so the name falls back to a constant rather than throwing.
  return safe === '' ? 'book' : safe
}

/**
 * One candidate directory name, sanitised for Windows, or `''` when nothing
 * usable is left.
 *
 * @param value - raw file name stem.
 * @returns the sanitised name, possibly empty.
 */
function sanitizeDirectoryName(value: unknown): string {
  const replaced = String(value ?? '').replace(ILLEGAL_NAME_CHARS, '_')
  const cut = truncateDirectoryName(stripTrailingDotsAndSpaces(replaced))
  const dot = cut.indexOf('.')
  const stem = dot === -1 ? cut : cut.slice(0, dot)
  if (!WINDOWS_DEVICE_NAME.test(stem)) return cut
  // A device name is reserved before the first dot - `CON.txt` opens the console -
  // so the underscore has to land inside the stem: `CON.txt_` would still be the
  // device. For a name without a dot that is literally "append `_` at the end".
  const tail = dot === -1 ? '' : cut.slice(dot)
  return truncateDirectoryName(`${stem}_${tail}`)
}

/**
 * Drop the trailing dots and spaces Windows silently refuses to keep in a name.
 * @param value - candidate name.
 * @returns the name without a trailing run of `.` or ` `.
 */
function stripTrailingDotsAndSpaces(value: string): string {
  return value.replace(/[. ]+$/, '')
}

/**
 * Cut a name to {@link MAX_BOOK_DIR_CHARS} characters and re-strip its tail.
 *
 * The head is kept, because a title leads: the person looking for
 * `巴布尔回忆录 (（印）巴布尔著…` has to still see `巴布尔回忆录`. Cutting can land
 * on a dot or a space, which Windows would then strip on its own, so the tail rule
 * runs once more after the cut.
 *
 * @param value - sanitised candidate name.
 * @returns the name, at most {@link MAX_BOOK_DIR_CHARS} characters.
 */
function truncateDirectoryName(value: string): string {
  const characters = [...value]
  if (characters.length <= MAX_BOOK_DIR_CHARS) return value
  return stripTrailingDotsAndSpaces(characters.slice(0, MAX_BOOK_DIR_CHARS).join(''))
}


/** Whether `target` exists and is a directory. */
async function isDirectory(target: string): Promise<boolean> {
  const info = await stat(target).catch(() => null)
  return info !== null && info.isDirectory()
}


export interface PrepareBookDirectoryArgs {
  /** Absolute directory this book's artifacts live in. */
  bookDir: string
  /** This run's page-cache directory (`<bookDir>/pages/<settings>`). */
  pageDir: string
  /** `<bookDir>/images`. */
  imagesDir: string
  /** `<outputDir>/.pdf2epub-<inputKey>/pages`, the old layout's cache. */
  legacyPagesDir: string
}

/**
 * Create the book's output directory and seed it from the layout this release
 * replaces.
 *
 * Three cases, and the reason they are told apart:
 *
 * 1. `bookDir` already exists - a resumed run. It is reused exactly as it is: its
 *    `pages/` holds the cache this run is supposed to hit, and there is nothing
 *    to migrate into a directory that is already serving this book.
 * 2. `bookDir` is new and an old `<outputDir>/.pdf2epub-<inputKey>/pages/` exists.
 *    The page cache is moved in, best effort. This is a one-time bridge from the
 *    layout where the cache sat in a dot-prefixed directory whose name carried the
 *    input fingerprint.
 * 3. `bookDir` is new and there is nothing to migrate - just three `mkdir`s.
 *
 * The migration is deliberately best effort: an unwritable or cross-volume old
 * directory must cost a cache rebuild, never the conversion. Whatever happens is
 * returned as one warning line for the report, so a user who wonders why a run paid
 * for pages it already had an answer to can read what went wrong.
 *
 * Only `pages/` is migrated. The old `images/` lived directly in the output
 * directory and was shared by every book converted there, so copying out of it
 * could attach another book's illustrations to this one; figures are re-cropped
 * from the pages instead, which is deterministic (see `restoreCachedFigures`).
 *
 * @returns one report warning line, or null when there was nothing to say.
 */
export async function prepareBookDirectory(args: PrepareBookDirectoryArgs): Promise<string | null> {
  const { bookDir, pageDir, imagesDir, legacyPagesDir } = args
  const resumed = await isDirectory(bookDir)
  await mkdir(bookDir, { recursive: true })
  // The migration has to run before `pageDir` exists: it moves the old `pages/`
  // into place as a whole directory, which a rename cannot do onto an existing one.
  const warning = resumed ? null : await migrateLegacyPages(legacyPagesDir, path.join(bookDir, 'pages'))
  await mkdir(pageDir, { recursive: true })
  await mkdir(imagesDir, { recursive: true })
  return warning
}

/**
 * Move the page cache of the previous layout into the book's own directory.
 *
 * `rename` first (same volume, one atomic step, keeps mtimes), then a recursive
 * copy plus a delete for the case `rename` cannot serve - a cross-volume move,
 * where Windows answers EXDEV. Every failure is folded into the returned warning:
 * a conversion must never fail because a cache it could rebuild would not move.
 *
 * @param legacyPagesDir - old `<outputDir>/.pdf2epub-<inputKey>/pages`; may not exist.
 * @param targetPagesDir - `<bookDir>/pages`; does not exist yet.
 * @returns a warning line describing what happened, or null when there was nothing to migrate.
 */
export async function migrateLegacyPages(legacyPagesDir: string, targetPagesDir: string): Promise<string | null> {
  if (!(await isDirectory(legacyPagesDir))) return null
  const legacyRoot = path.dirname(legacyPagesDir)
  try {
    await rename(legacyPagesDir, targetPagesDir)
    // Removes the old `.pdf2epub-<inputKey>` wrapper only when the move left it
    // empty; anything else in there stays exactly where it was.
    await rmdir(legacyRoot).catch(() => {})
    return `moved the page cache written by the previous layout (${legacyPagesDir}) `
      + `into ${targetPagesDir}`
  } catch (renameError) {
    const firstReason = errorText(renameError)
    try {
      await cp(legacyPagesDir, targetPagesDir, { recursive: true, force: true })
      await rm(legacyPagesDir, { recursive: true, force: true })
      await rmdir(legacyRoot).catch(() => {})
      return `moved the page cache written by the previous layout (${legacyPagesDir}) `
        + `into ${targetPagesDir} by copying it, because it could not be renamed `
        + `(${firstReason.slice(0, 200)})`
    } catch (copyError) {
      return `the page cache written by the previous layout (${legacyPagesDir}) could not be moved `
        + `into ${targetPagesDir} (${errorText(copyError).slice(0, 200)}); this run starts from a cold `
        + 'cache and the old directory is left in place'
    }
  }
}

/** The message of a thrown value, for a warning line. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* -------------------------------------------------------------------------- */
/* The page cache                                                             */
/* -------------------------------------------------------------------------- */

/** What identifies one page's cache entry: its directory, the input and the settings. */
export interface PageCache {
  dir: string
  inputKey: string
  dpi: number
  model: string
}

/**
 * One validated cache entry, as `writePageEntry()` stores it.
 *
 * Every field is written by {@link writePageEntry}, so an entry that reaches the
 * caller has all of them; `cacheProblem()` is what proves that.
 */
export interface CacheEntry {
  version: number
  dpi: number
  model: string
  input: string
  page: PageRecord
  ledger: Partial<Ledger>
  furniture?: string[]
}

/** Path of one page's cache entry. */
function cacheFile(dir: string, pageIndex: number): string {
  return path.join(dir, `${String(pageIndex + 1).padStart(5, '0')}.json`)
}


/**
 * Read one page's cache entry, or null when absent or not trustworthy.
 *
 * A missing file is just a cold start. Anything else that fails validation is
 * deleted before returning null (self-healing): a poisoned entry - the
 * `blocks: []` written by an older build, a truncated write, an entry from a
 * different model, DPI or INPUT FILE - must not survive to be rejected again on
 * every run, and deleting it is what lets the page be transcribed and rewritten
 * cleanly.
 *
 * WHERE THE ISOLATION WENT. The page cache directory used to be named after the
 * input fingerprint (`<outputDir>/.pdf2epub-<inputKey>/pages/<settings>/`), so two
 * different PDFs could not share page files even in principle. The directory is
 * now the book's own folder, named after the file, and two different inputs with
 * the same file name (the same book re-downloaded, a corrected scan, another
 * volume with a generic name) land in the SAME folder. What separates them is the
 * fingerprint stored in every payload: `writePageEntry()` stamps each entry with
 * `input: inputKey`, `cacheProblem()` compares it with this run's key, and a
 * mismatch is a miss - and `readCache()` unlinks the file on the way out, so the
 * next run does not read the stale page again before rejecting it.
 *
 * The cost is honest and worth stating: because the cache is now per directory
 * AND per payload rather than per directory name, the first run of a second book
 * with the same file name OVERWRITES the cached pages of the first (the old entry
 * is deleted, then rewritten from the new pages). Re-converting the first book
 * afterwards pays for its pages again. Keeping both would need one directory per
 * input fingerprint inside the book folder - which is exactly the un-findable
 * layout this change removes - so the trade is taken deliberately: the folder a
 * user can find, isolation paid for per file.
 *
 * @returns the validated payload, or null.
 */
async function readCache(cache: PageCache, pageIndex: number): Promise<CacheEntry | null> {
  const target = cacheFile(cache.dir, pageIndex)
  let raw: string
  try {
    raw = await readFile(target, 'utf8')
  } catch {
    return null
  }
  let payload: unknown = null
  try {
    payload = JSON.parse(raw)
  } catch {
    payload = null
  }
  // `cacheProblem()` is the validator for the whole payload; a `null` verdict is
  // the proof that this entry may be replayed as an answer.
  if (cacheProblem(payload, cache, pageIndex) === null) return payload as CacheEntry
  await unlink(target).catch(() => {})
  return null
}

/**
 * Why a cache entry cannot be trusted, or null when it can.
 *
 * `blocks` must be a non-empty array of well-formed blocks: length 0 is exactly
 * what a failed page used to leave behind, so accepting it (as the pre-fix code
 * did) turns one 429 into a permanently blank page. The single exception is a
 * `blank: true` entry with `blocks: []` - a measured blank page, whose empty
 * answer is the content - and it is only accepted when the page really has no
 * blocks and no error, so the relaxation cannot let a failure through. The page
 * number, the input fingerprint, the DPI, the prompt version and the model are
 * checked too, so an entry copied into the wrong directory - or left there by a
 * DIFFERENT PDF that happens to share this file name - is a miss rather than the
 * wrong page.
 *
 * The `input` check is the one that carries the weight now: it is the only thing
 * standing between two books that share a directory name, and `readCache()`
 * deletes the entry it rejects, so the stale file cannot be replayed.
 *
 * @returns a short reason (handy in a debugger), or null.
 */
function cacheProblem(payload: unknown, cache: PageCache, pageIndex: number): string | null {
  if (payload === null || typeof payload !== 'object') return 'not a JSON object'
  const record = payload as Record<string, unknown>
  if (record.version !== PROMPT_VERSION) return `prompt version ${record.version}`
  if (record.model !== cache.model) return `model ${record.model}`
  if (record.dpi !== cache.dpi) return `dpi ${record.dpi}`
  if (record.input !== cache.inputKey) return `input ${record.input}`
  const page = record.page
  if (page === null || typeof page !== 'object') return 'no page record'
  const cachedPage = page as { page?: unknown; error?: unknown; blank?: unknown; blocks?: unknown }
  if (cachedPage.page !== pageIndex + 1) return `page ${cachedPage.page}`
  if (typeof cachedPage.error === 'string' && cachedPage.error !== '') return 'page error'
  // A measured blank page is the one shape whose block list is legitimately
  // empty: `blocks: []` plus `blank: true` is the whole answer, and rejecting it
  // would make a blank page cost a model call on every run. The check stays
  // narrow on purpose - a bare `blocks: []` (an older build's poison) is still
  // rejected and deleted, and a "blank" entry that claims blocks is malformed.
  if (cachedPage.blank === true) {
    return Array.isArray(cachedPage.blocks) && cachedPage.blocks.length === 0 ? null : 'blank page with blocks'
  }
  const blocks: unknown[] = Array.isArray(cachedPage.blocks) ? cachedPage.blocks : []
  if (blocks.length === 0) return 'no blocks'
  const malformed = blocks.some(block => block === null || typeof block !== 'object'
    || typeof (block as { type?: unknown }).type !== 'string'
    || typeof (block as { text?: unknown }).text !== 'string')
  if (malformed) return 'malformed block'
  if (!pageCacheable(page)) return 'no book text'
  return null
}

/* -------------------------------------------------------------------------- */
/* Page-cache seam for the agent-driven page service                          */
/* -------------------------------------------------------------------------- */

/**
 * Write one page entry from the page service.
 *
 * The agent-driven tools (`pdf2epub_submit`) own the page record themselves and
 * have no `TranscribeOutcome`; this writes the same payload the cache reader
 * validates, so every page of a book stays an interchangeable cache hit.
 *
 * @param cache - cache identity (directory, input fingerprint, dpi, model).
 * @param pageIndex - 0-based page index.
 * @param page - the validated page record.
 * @param ledger - spend recorded for the page (zeros in service mode).
 * @param furniture - furniture hints the page contributed.
 */
export async function writePageEntry(
  cache: PageCache,
  pageIndex: number,
  page: PageRecord,
  ledger: Partial<Ledger>,
  furniture: string[],
): Promise<void> {
  const payload = {
    version: PROMPT_VERSION,
    dpi: cache.dpi,
    model: cache.model,
    input: cache.inputKey,
    page,
    ledger,
    furniture,
  }
  await writeFile(cacheFile(cache.dir, pageIndex), JSON.stringify(payload))
}

/**
 * Read one page entry from the page service, with the same validation (and the
 * same self-healing unlink) the cache reader always applies.
 *
 * @param cache - cache identity.
 * @param pageIndex - 0-based page index.
 * @returns the validated entry, or null.
 */
export async function readPageEntry(cache: PageCache, pageIndex: number): Promise<CacheEntry | null> {
  return readCache(cache, pageIndex)
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/** Inclusive-exclusive integer range. */
function range(start: number, end: number): number[] {
  const out: number[] = []
  for (let value = start; value < end; value += 1) out.push(value)
  return out
}


/** Clamp a numeric option into range, falling back to the default when unusable. */
function clamp(value: number | undefined, min: number, max: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, Math.round(number)))
}


/** Derive a stable UUID-shaped identifier from the book hash. */
export function bookIdToUuid(hex: string): string {
  const body = (hex + '0'.repeat(32)).slice(0, 32)
  return `${body.slice(0, 8)}-${body.slice(8, 12)}-4${body.slice(13, 16)}-8${body.slice(17, 20)}-${body.slice(20, 32)}`
}
