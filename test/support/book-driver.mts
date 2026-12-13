/**
 * Book assembly driver for the e2e suite.
 *
 * The scenarios in `test/e2e.mts` never tested the transcription loop for its own
 * sake: they push canned per-page replies through a fake Host and then assert on
 * the EPUB the book turns into. The whole-book entry that used to sit between
 * those two halves (`runConversion`) is gone from `src/`; what is still shipped is
 * the half the page service runs in `assemble`:
 *
 *     flattenPages -> buildChapters -> renderChapterHtml -> buildEpub
 *
 * plus the report written beside the book. This module is exactly that half, fed
 * from a fake Host, so every assembly and rendering rule the suite pins still
 * fails the suite when it regresses.
 *
 * What deliberately does NOT live here: the page cache, the token ledger, the
 * provider session header and the retry/cross-review machinery. Those belonged to
 * the deleted entry; the page service owns its own equivalents and tests them in
 * `src/service/test.mts`.
 */

import { createHash } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { buildEpub } from '../../src/epub/build.js'
import { buildChapters, flattenPages, renderChapterHtml } from '../../src/model/assemble.js'
import { plainBlock, parsePageJson } from '../../src/model/blocks.js'
import { emptyLedger } from '../../src/model/usage.js'
import { openPdf } from '../../src/pdf/index.js'
import {
  FIGURE_DPI,
  bookDirectoryName,
  bookIdToUuid,
  buildReport,
  errorText,
  figureWarning,
  resolvePageSelection,
  renderCoverImage,
  resolveModified,
  type CoverImage,
  type FigureAsset,
  type PageRecord,
  type Report,
  type StoredBlock,
} from '../../src/pipeline.js'

/** What a scenario asks the driver to build. */
export interface RunBookSpec {
  /** The PDF whose page count and metadata the book is built from. */
  input: string
  /** Parent directory; the book lands in `<outputDir>/<PDF file name>/`. */
  outputDir: string
  title?: string
  author?: string
  publisher?: string
  language?: string
  /** Heading level that opens a new chapter (default 2). */
  splitLevel?: number
  footnotePlacement?: 'chapter' | 'inline'
  footnoteLinks?: boolean
  /** Render page 1 into the package. */
  cover?: boolean
  /** `"1-3"`, `"73,216"` or an explicit list; omitted builds every page. */
  pages?: string | readonly number[]
  /** Same syntax as `pages`; subtracted from it. */
  excludePages?: string
  /** Accepted for call-site compatibility; the driver never renders a page. */
  textLayer?: boolean
}

/** One `runBook` call. */
export interface RunBookOptions {
  /** The fake Host; only `llm.stream` and `llm.resolveModelInfo` are used. */
  host: any
  spec: RunBookSpec
  config: { primaryModel?: string; [key: string]: unknown }
  /** Crop seam override, for the scenario that injects a crop failure. */
  cropRegion?: (pageIndex: number, bbox: readonly number[], options?: { dpi?: number }) => Promise<any>
}

/** What one build produced, in the shape the scenarios assert on. */
export interface RunBookResult {
  epubPath: string
  reportPath: string
  bookJsonPath: string
  bookDir: string
  report: Report
  chapters: Report['book']['chapters']
  /** Page records, indexed from 0; holes where `spec.pages` skipped a page. */
  pages: Array<PageRecord | undefined>
  pageCount: number
}

/** `<provider>/<model>` split the way the Host wants it back. */
function routeOf(route: string): { provider: string; model: string } {
  const text = String(route ?? '')
  const at = text.indexOf('/')
  return at < 0
    ? { provider: 'fake', model: text }
    : { provider: text.slice(0, at), model: text.slice(at + 1) }
}

/**
 * The book id the page service derives from an input path: its absolute path
 * hashed with sha256 and cut to 12 hex characters.
 */
function bookIdOf(file: string): string {
  return createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 12)
}

/**
 * Ask the fake Host for one page and concatenate its text deltas.
 *
 * The only thing the fake Host reads out of a request is the page number the
 * prompt announces as 「第 N 页」, so the driver sends that and nothing else: the
 * canned reply is what the scenario is pinning, not the prompt wording (which
 * `src/model/test.mts` covers).
 */
async function replyOf(host: any, route: { provider: string; model: string }, page: number): Promise<string> {
  const request = {
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: `第 ${page} 页` }] }],
  }
  let text = ''
  const stream = host?.llm?.stream(request)
  if (stream === undefined || stream === null) throw new Error('fake host: llm.stream is missing')
  for await (const event of stream) {
    if (event?.kind === 'text-delta' && typeof event.text === 'string') text += event.text
  }
  return text
}

/**
 * Build one book from canned replies and write it to disk.
 *
 * @param options - fake Host, what to build, and the route to name in the report.
 * @returns the three artifact paths, the report and the assembled chapters.
 */
export async function runBook(options: RunBookOptions): Promise<RunBookResult> {
  const { host, spec } = options
  const route = routeOf(options.config?.primaryModel ?? 'fake/model')
  const startedAt = Date.now()
  const pdf = await openPdf(spec.input)
  try {
    const pageCount = pdf.pageCount
    // The same resolver the page service uses, so `pages`/`excludePages` and the
    // selection block echoed into the report cannot drift from it.
    const selection = resolvePageSelection(
      { input: spec.input, pages: spec.pages as string | undefined, excludePages: spec.excludePages },
      pageCount,
    )

    const pages: Array<PageRecord | undefined> = new Array(pageCount).fill(undefined)
    for (const page of selection.pages) {
      const raw = await replyOf(host, route, page)
      let parsed: ReturnType<typeof parsePageJson>
      try {
        parsed = parsePageJson(raw)
      } catch (error) {
        throw new Error(`page ${page}: the reply is not a page JSON (${errorText(error).slice(0, 200)})`)
      }
      const blocks = parsed.blocks.map(block => plainBlock(block) as StoredBlock)
      const chars = blocks.reduce((total, block) => total + block.text.replace(/\s+/g, '').length, 0)
      pages[page - 1] = {
        page,
        source: 'vlm',
        chars,
        baselineChars: 0,
        ratio: null,
        ok: true,
        reviewed: false,
        agreement: null,
        degraded: false,
        issues: [],
        failure: null,
        blank: false,
        error: null,
        raw: '',
        notes: parsed.notes,
        models: [route.model],
        finishKind: null,
        truncated: false,
        reasoningChars: 0,
        image: null,
        blocks,
        figures: [],
        ms: 0,
      }
    }

    const records = pages.filter((record): record is PageRecord => record !== undefined)

    const stem = path.parse(spec.input).name
    const outputDir = path.resolve(spec.outputDir)
    const bookDir = path.join(outputDir, bookDirectoryName(stem))
    const outputName = bookDirectoryName(stem)
    const imagesDir = path.join(bookDir, 'images')
    await mkdir(imagesDir, { recursive: true })

    // Figures are re-cropped from their boxes at assembly time, exactly as the
    // page service does: the cache stores geometry, not pixels, so the picture in
    // the archive is reproducible. A box that cannot be cropped costs the picture
    // and never the page. This runs BEFORE the chapters are rendered, because the
    // `<img>` src the renderer emits is the `image` href set right here.
    const assets: FigureAsset[] = []
    const figureWarnings: string[] = []
    for (const record of records) {
      let figureNumber = 0
      for (const block of record.blocks) {
        if (block.type !== 'figure') continue
        figureNumber += 1
        if (!Array.isArray(block.bbox)) continue
        const href = `images/fig-${record.page}-${figureNumber}.png`
        try {
          const crop = options.cropRegion
            ?? ((index: number, bbox: readonly number[], settings?: { dpi?: number }) =>
              pdf.cropRegion(index, bbox, settings))
          const cropped = await crop(record.page - 1, block.bbox, { dpi: FIGURE_DPI })
          if (!(cropped?.png instanceof Uint8Array) || cropped.png.length === 0) {
            throw new Error('cropRegion returned no PNG bytes')
          }
          await writeFile(path.join(bookDir, href), cropped.png)
          block.image = href
          record.figures.push({ bbox: [...block.bbox], href, bytes: cropped.png.length })
          assets.push({ href, mediaType: 'image/png', data: cropped.png })
        } catch (error) {
          figureWarnings.push(figureWarning(record.page, figureNumber, error))
        }
      }
    }
    assets.sort((left, right) => (left.href < right.href ? -1 : left.href > right.href ? 1 : 0))

    const flattened = flattenPages(records.map(record => ({ page: record.page, blocks: record.blocks })))
    if (flattened.blocks.length === 0) {
      throw new Error('no book text produced: every page came back empty or was page furniture only')
    }
    const info = pdf.info()
    const title = spec.title ?? info.title ?? path.parse(spec.input).name
    const author = spec.author ?? info.author
    const language = spec.language ?? 'zh-CN'
    const chapters = buildChapters(flattened.blocks, {
      splitLevel: spec.splitLevel,
      fallbackTitle: title,
    })
    const chapterTitles = chapters.map(chapter => chapter.title)
    const epubChapters = chapters.map(chapter => ({
      id: chapter.id,
      title: chapter.title,
      level: chapter.level,
      html: renderChapterHtml(chapter, {
        chapterTitles,
        footnotePlacement: spec.footnotePlacement,
        footnoteLinks: spec.footnoteLinks,
        language,
      }),
    }))

    let coverImage: CoverImage | null = null
    let coverWarning: string | null = null
    if (spec.cover === true) {
      try {
        coverImage = await renderCoverImage(pdf, dpi => pdf.renderPage(0, { dpi }))
        await writeFile(path.join(imagesDir, 'cover.png'), coverImage.data)
      } catch (error) {
        coverWarning = `page 1: the cover image could not be rendered (${errorText(error).slice(0, 200)}); `
          + 'the EPUB is written without a cover'
      }
    }

    const epubPath = path.join(bookDir, `${outputName}.epub`)
    const reportPath = path.join(bookDir, `${outputName}.report.json`)
    const bookJsonPath = path.join(bookDir, `${outputName}.book.json`)
    const epubBytes = buildEpub({
      title,
      language,
      author,
      publisher: spec.publisher,
      identifier: `urn:uuid:${bookIdToUuid(bookIdOf(spec.input))}`,
      modified: resolveModified(undefined, await stat(spec.input)),
      chapters: epubChapters,
      assets,
      coverImage,
    })
    await writeFile(epubPath, epubBytes)
    await writeFile(bookJsonPath, `${JSON.stringify({
      title,
      author,
      language,
      publisher: spec.publisher,
      cover: coverImage !== null,
      chapters: epubChapters,
    }, null, 1)}\n`, 'utf8')

    const tokens = { ...emptyLedger(), estimated: true, reused: emptyLedger() }
    const report = buildReport({
      input: path.resolve(spec.input),
      epubPath,
      reportPath,
      bookJsonPath,
      bookDir,
      outputName,
      alongsideInput: false,
      title,
      author,
      publisher: spec.publisher,
      language,
      pdf,
      pages,
      flattened,
      chapters,
      tokens,
      cachedPages: new Set(selection.pages),
      selection: selection.info,
      startedAt,
      primaryRoute: route,
      reviewRoutes: [],
      requestedDpi: Number(options.config?.dpi ?? 100),
      dpi: Number(options.config?.dpi ?? 100),
      figuresExtracted: assets.length,
      figureWarnings,
      cover: coverImage !== null,
      coverSize: coverImage === null
        ? null
        : { width: Number.isFinite(coverImage.width) ? coverImage.width : null,
            height: Number.isFinite(coverImage.height) ? coverImage.height : null },
      coverWarning,
      extraWarnings: [
        'token usage is not observable when pages are transcribed in agent sessions; '
        + 'the token counters are zero by design, and per-page characters are the only spend proxy',
      ],
    })
    await writeFile(reportPath, `${JSON.stringify(report, null, 1)}\n`, 'utf8')

    return {
      epubPath,
      reportPath,
      bookJsonPath,
      bookDir,
      report,
      chapters: report.book.chapters,
      pages,
      pageCount,
    }
  } finally {
    pdf.close()
  }
}
