/**
 * Unit tests for the agent-driven page service (`src/service/`).
 *
 * The service is deliberately model-free, so the whole conversion can be driven
 * here with a fake model answer: begin, page, submit, status and assemble run
 * against a hand-built PDF, exactly as the main session would drive them.
 *
 * Run with `node dist-test/src/service/test.mjs` (part of `npm test`).
 */

import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { inputFingerprint, readPageEntry, settingsFingerprint } from '../pipeline.js'
import { parseRoute } from '../host/bridge.js'
import type { ResolvedConfig } from '../types/plugin.js'
import { apply } from '../../index.js'
import { assemble, begin, page, pageMany, reviewChapters, status, submit, submitMany, submitReview } from './service.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const OUT = path.join(ROOT, '.out', 'service-test')

/** One fixture page: text lines, optionally set in a large face to add ink. */
type PageSpec = string[] | { lines: string[]; size?: number }

function pageLines(spec: PageSpec): { lines: string[]; size: number } {
  return Array.isArray(spec) ? { lines: spec, size: 24 } : { lines: spec.lines, size: spec.size ?? 24 }
}

/**
 * Build a valid multi-page PDF by hand (Helvetica, one text line per entry).
 *
 * @param pages - text lines per page; an empty array makes a page with no ink.
 * @returns PDF bytes.
 */
function buildPdf(pages: PageSpec[]): Buffer {
  const pdfString = (value: string): string => `(${value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`
  const fontObject = 3
  const objects = new Map<number, string>([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`],
    [fontObject, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
  ])
  pages.forEach((spec, index) => {
    const { lines, size } = pageLines(spec)
    const pageObject = 4 + index * 2
    const contentObject = pageObject + 1
    const content = lines
      .map((line, row) => `BT /F1 ${size} Tf 72 ${700 - row * (size * 1.2)} Td ${pdfString(line)} Tj ET`)
      .join('\n')
      .concat('\n')
    objects.set(pageObject, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.276 841.89] '
      + `/Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>`)
    objects.set(contentObject, `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`)
  })
  const total = objects.size
  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  let offset = parts[0].length
  const offsets = new Array<number>(total + 1).fill(0)
  for (let number = 1; number <= total; number += 1) {
    const body = Buffer.from(`${number} 0 obj\n${objects.get(number)}\nendobj\n`, 'latin1')
    offsets[number] = offset
    parts.push(body)
    offset += body.length
  }
  const xrefOffset = offset
  let xref = `xref\n0 ${total + 1}\n0000000000 65535 f\r\n`
  for (let number = 1; number <= total; number += 1) {
    xref += `${String(offsets[number]).padStart(10, '0')} 00000 n\r\n`
  }
  xref += `trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(parts)
}

/** A fake Host: attachments and the capability probe, no model calls. */
function fakeHost(modalities: string[] = ['text', 'image']) {
  let saved = 0
  return {
    attachments: {
      async saveImage(input: { data: Uint8Array; mediaType: string }) {
        saved += 1
        return { id: `img-${saved}`, mediaType: input.mediaType, width: 595, height: 842, bytes: input.data.length }
      },
    },
    llm: {
      async resolveModelInfo() {
        return { inputModalities: modalities }
      },
    },
  }
}

const config: ResolvedConfig = {
}

/** Blocks for page N of the fixture book. */
function blocksFor(pageNumber: number): unknown[] {
  if (pageNumber === 1) return [{ type: 'h1', text: 'Chapter One' }, { type: 'p', text: 'Page one text.' }]
  return [{ type: 'p', text: `Page ${pageNumber} text, long enough to be book content.` }]
}

const tests: Array<{ name: string; body: () => Promise<void> }> = []
function test(name: string, body: () => Promise<void>): void {
  tests.push({ name, body })
}

let pdf = ''
let host = fakeHost()

test('begin opens a run and reports every selected page as pending', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  assert.equal(started.pages, 3)
  assert.equal(started.selectedPages, 3)
  assert.equal(started.pendingPages, 3)
  assert.equal(started.cachedPages, 0)
  assert.equal(started.selection, null)
  assert.ok(started.system.image.includes('转录器'))
  assert.ok(started.system.text.includes('文本层'))
  assert.ok(started.runId.startsWith('r1.'))
  const progress = await status(host as never, config, started.runId)
  assert.deepEqual([progress.cached, progress.pending, progress.failed], [0, 3, 0])
  assert.equal(progress.ready, false)
  assert.deepEqual(progress.nextPages, [1, 2, 3])
})

test('begin without a model opens a model-free OCR run', async () => {
  const started = await begin(host as never, config, { input: pdf, outputDir: OUT })
  assert.equal(started.model, 'ocr')
  assert.ok(started.cacheDir.endsWith('150-ocr'))
  assert.equal(started.cachedPages, 0)
  const scanned = await page(host as never, config, started.runId, 2)
  // No image, no prompt: a model-free run has no vision channel, and attaching
  // the page would cost the very tokens the mode exists to save.
  assert.equal(scanned.mode, 'ocr')
  assert.equal(scanned.image, undefined)
  assert.equal(scanned.prompt, undefined)
  assert.ok(scanned.note?.includes('blocksPath'))
  // A trustworthy text layer is transcribed by the rules: the blocks land in a
  // file the caller can submit unchanged, so no model reads the page either.
  const typeset = await page(host as never, config, started.runId, 1)
  assert.equal(typeset.mode, 'auto')
  assert.ok(typeset.blocksPath?.endsWith('00001.json'))
  assert.ok((typeset.chars ?? 0) > 0)
  const accepted = await submit(host as never, config, { runId: started.runId, page: 1, blocksPath: typeset.blocksPath })
  assert.equal(accepted.accepted, true)
})

test('a page with a trustworthy text layer needs no image', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  const first = await page(host as never, config, started.runId, 1)
  assert.equal(first.mode, 'text')
  assert.equal(first.image, undefined)
  assert.ok(first.prompt?.includes('Chapter One'))
})

test('submit caches an accepted page and page() replays it without an image', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  const first = await page(host as never, config, started.runId, 1)
  const accepted = await submit(host as never, config, {
    runId: started.runId,
    page: 1,
    blocks: blocksFor(1),
    image: first.image === undefined ? undefined : { width: first.image.width, height: first.image.height, bytes: first.image.bytes },
  })
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.cached, false)
  assert.deepEqual(accepted.issues, [])

  const again = await page(host as never, config, started.runId, 1)
  assert.equal(again.cached, true)
  assert.equal(again.mode, 'none')
  assert.equal(again.record?.source, 'text-layer')

  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.cached, 1)
  assert.equal(progress.pending, 2)
})

test('pageMany returns a whole segment and submitMany caches it in one call', async () => {
  // Its own book and its own directory: the tests above deliberately leave holes
  // in the shared fixture, and a batch that filled them would hide the defects
  // those tests exist to pin down.
  const batchPdf = path.join(OUT, 'batch-book.pdf')
  await writeFile(batchPdf, buildPdf([['Alpha one'], ['Alpha two'], ['Alpha three']]))
  const started = await begin(host as never, config, {
    input: batchPdf,
    model: 'test/vision',
    outputDir: path.join(OUT, 'batch'),
  })
  const batch = await pageMany(host as never, config, started.runId, [1, 2, 3])
  assert.deepEqual(batch.pages.map(entry => entry.page), [1, 2, 3])
  assert.equal(batch.total, 3)
  assert.deepEqual(batch.pages.map(entry => entry.cached), [false, false, false])

  const submitted = await submitMany(host as never, config, started.runId,
    batch.pages.map(entry => ({ page: entry.page, blocks: blocksFor(entry.page) })))
  assert.equal(submitted.accepted, true)
  assert.equal(submitted.cached, false)
  assert.deepEqual(submitted.results.map(result => result.page), [1, 2, 3])
  assert.ok(submitted.results.every(result => result.accepted))

  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.cached, 3)
  assert.equal(progress.ready, true)

  // A second batch is a pure cache replay: no page is asked for again.
  const replay = await pageMany(host as never, config, started.runId, [1, 2, 3])
  assert.deepEqual(replay.pages.map(entry => entry.cached), [true, true, true])
})

test('submit reads a block list from a file, so the OCR path never re-sends page text', async () => {
  // A scan has no text layer: the layout parser writes the blocks, and the agent
  // only hands over a path. The page record keeps the provenance distinct from
  // an answer a model produced in this conversation.
  const scanPdf = path.join(OUT, 'scan-book.pdf')
  await writeFile(scanPdf, buildPdf([[], []]))
  const started = await begin(host as never, config, {
    input: scanPdf,
    model: 'test/vision',
    outputDir: path.join(OUT, 'scan'),
  })
  const directory = path.join(OUT, 'scan', 'blocks')
  await mkdir(directory, { recursive: true })
  const file = path.join(directory, '00001.json')
  await writeFile(file, JSON.stringify({ page: 1, blocks: blocksFor(1) }))

  const accepted = await submit(host as never, config, { runId: started.runId, page: 1, blocksPath: file })
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.cached, false)
  assert.deepEqual(accepted.issues, [])

  const replay = await page(host as never, config, started.runId, 1)
  assert.equal(replay.cached, true)
  assert.equal(replay.record?.source, 'ocr')

  await assert.rejects(
    () => submit(host as never, config, { runId: started.runId, page: 2, blocksPath: path.join(directory, 'missing.json') }),
    /cannot read blocksPath/,
  )
})

test('redo drops a cached page so a corrected answer replaces the old one', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  const before = await page(host as never, config, started.runId, 1)
  assert.equal(before.cached, true)
  const beforeChars = before.record?.chars ?? 0

  // The cached answer is otherwise final: a plain submit is a no-op.
  const noop = await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  assert.equal(noop.cached, true)

  const again = await page(host as never, config, started.runId, 1, { redo: true })
  assert.equal(again.cached, false)
  assert.equal(again.mode, 'text')

  const corrected = await submit(host as never, config, {
    runId: started.runId,
    page: 1,
    blocks: [{ type: 'h1', text: 'Chapter One' }, { type: 'p', text: 'Page one text, corrected and longer than before.' }],
  })
  assert.equal(corrected.accepted, true)
  assert.equal(corrected.cached, false)

  const after = await page(host as never, config, started.runId, 1)
  assert.equal(after.cached, true)
  assert.ok((after.record?.chars ?? 0) > beforeChars)
})

test('status cuts the pending pages into batch-sized segments for a fan-out', async () => {
  // Own book: the shared fixture has pages cached already, and a segmentation
  // test has to start from a known set of pending pages.
  const segmentPdf = path.join(OUT, 'segment-book.pdf')
  await writeFile(segmentPdf, buildPdf(Array.from({ length: 10 }, (_, index) => [`Page ${index + 1}`])))
  const started = await begin(host as never, config, {
    input: segmentPdf,
    model: 'test/vision',
    outputDir: path.join(OUT, 'segment'),
  })
  const plain = await status(host as never, config, started.runId)
  assert.deepEqual(plain.segments, [])
  const sliced = await status(host as never, config, started.runId, 100, 2)
  assert.deepEqual(sliced.segments.map(entry => entry.pages), [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]])
  assert.deepEqual(sliced.segments.map(entry => [entry.from, entry.to]), [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]])
  // There is no batch cap any more: a segment size above 8 is honoured as
  // given, so 99 over ten pending pages yields one whole-book segment.
  const whole = await status(host as never, config, started.runId, 100, 99)
  assert.deepEqual(whole.segments.map(entry => entry.pages), [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]])
})

test('a rejected page is not cached, is reported failed, and comes back with a retry note', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  const rejected = await submit(host as never, config, { runId: started.runId, page: 2, blocks: [] })
  assert.equal(rejected.accepted, false)
  assert.ok(rejected.issues.length > 0)
  assert.ok((rejected.retryNote ?? '').includes('上一次转录没有通过校验'))

  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.failed, 1)
  assert.deepEqual(progress.failedPages.map(entry => entry.page), [2])
  const again = await page(host as never, config, started.runId, 2)
  assert.equal(again.cached, false)
})

test('an explicitly image-only route is refused at begin', async () => {
  const textOnly = fakeHost(['text'])
  await assert.rejects(
    () => begin(textOnly as never, config, { input: pdf, model: 'test/vision', outputDir: OUT }),
    /does not accept image input/,
  )
})

test('assemble refuses a run with holes, then writes the book when every page is cached', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  const refused = await assemble(host as never, config, started.runId)
  assert.equal(refused.ok, false)
  assert.deepEqual(refused.missingPages, [2, 3])

  for (const pageNumber of [2, 3]) {
    const input = await page(host as never, config, started.runId, pageNumber)
    assert.equal(input.mode, 'image')
    assert.ok(input.image !== undefined, 'an image page must carry an image block')
    const accepted = await submit(host as never, config, {
      runId: started.runId,
      page: pageNumber,
      blocks: blocksFor(pageNumber),
      image: { width: input.image.width, height: input.image.height, bytes: input.image.bytes },
    })
    assert.equal(accepted.accepted, true)
  }
  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.ready, true)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  assert.ok(assembled.epubPath !== undefined)
  assert.ok(assembled.reportPath !== undefined)
  assert.ok(assembled.bookJsonPath !== undefined)
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.schema, 'dsh-pdf2epub/report@1')
  assert.equal(report.book.pages, 3)
  assert.equal(report.stats.pagesFailed, 0)
  assert.equal(report.tokens.estimated, true)
  assert.ok(report.warnings.some((line: string) => line.includes('token usage is not observable')))
  const epub = await readFile(assembled.epubPath as string)
  assert.ok(epub.length > 1000)
  const book = JSON.parse(await readFile(assembled.bookJsonPath as string, 'utf8'))
  assert.ok(book.chapters.length >= 1)
})

test('chapter review retypes, fixes and applies decisions at assembly', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/chapter-review', outputDir: OUT })
  await submit(host as never, config, {
    runId: started.runId,
    page: 1,
    blocks: [
      { type: 'h1', text: '序章' },
      { type: 'p', text: '他用去了儿亿。' },
      { type: 'h2', text: '这不难理解。' },
      { type: 'p', text: '后面的正文。' },
    ],
  })
  for (const pageNumber of [2, 3]) {
    const input = await page(host as never, config, started.runId, pageNumber)
    assert.equal(input.mode, 'image')
    assert.ok(input.image !== undefined, 'an image page must carry an image block')
    const accepted = await submit(host as never, config, {
      runId: started.runId,
      page: pageNumber,
      blocks: blocksFor(pageNumber),
      image: { width: input.image.width, height: input.image.height, bytes: input.image.bytes },
    })
    assert.equal(accepted.accepted, true)
  }
  const review = await reviewChapters(host as never, config, started.runId)
  assert.equal(review.ok, true)
  const chapter = review.chapters.find(candidate => candidate.title === '序章')
  assert.ok(chapter !== undefined, 'review returns the heuristic chapter')
  const typo = chapter.blocks.find(block => block.text.includes('儿亿'))
  const pseudo = chapter.blocks.find(block => block.text === '这不难理解。')
  assert.ok(typo !== undefined && pseudo !== undefined, JSON.stringify(chapter.blocks))
  const rejected = await submitReview(host as never, config, started.runId, [
    { index: typo.index, fixes: [{ find: '不存在', replace: 'x' }] },
  ])
  assert.equal(rejected.ok, false)
  assert.ok(rejected.issues.some(issue => issue.includes('not found')))
  const applied = await submitReview(host as never, config, started.runId, [
    { index: typo.index, fixes: [{ find: '儿亿', replace: '几亿' }] },
    { index: pseudo.index, type: 'p' },
  ])
  assert.equal(applied.ok, true, JSON.stringify(applied.issues))
  assert.ok(applied.reviewedBlocks >= 2)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const book = JSON.parse(await readFile(assembled.bookJsonPath as string, 'utf8'))
  const html = book.chapters.map((entry: { html: string }) => entry.html).join('\n')
  assert.ok(html.includes('用去了几亿。'), html)
  assert.ok(!book.chapters.some((entry: { title: string }) => entry.title === '这不难理解。'))
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.reviewedBlocks, applied.reviewedBlocks)
  assert.ok(Array.isArray(report.suspectedTypos))
})

test('a second begin reuses the page cache without any submit', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', outputDir: OUT })
  assert.equal(started.cachedPages, 3)
  assert.equal(started.pendingPages, 0)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  assert.equal(assembled.chapters, 1)
})

test('a page selection limits what can be transcribed and what enters the book', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/vision', pages: '2-3', outputDir: OUT })
  assert.equal(started.selectedPages, 2)
  await assert.rejects(() => page(host as never, config, started.runId, 1), /not in this run's selection/)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const book = JSON.parse(await readFile(assembled.bookJsonPath as string, 'utf8'))
  const html = book.chapters.map((chapter: { html: string }) => chapter.html).join('\n')
  assert.ok(!html.includes('Page one text.'))
  assert.ok(html.includes('Page 2 text'))
})

test('a review answer is kept as the medoid and reported as cross-reviewed', async () => {
  const started = await begin(host as never, config, { input: pdf, model: 'test/review', outputDir: OUT })
  const accepted = await submit(host as never, config, {
    runId: started.runId,
    page: 1,
    blocks: blocksFor(1),
    reviews: [
      { blocks: blocksFor(1) },
      { blocks: [{ type: 'p', text: 'A different reading of page one.' }] },
    ],
  })
  assert.equal(accepted.accepted, true)
  const info = await stat(pdf)
  const cache = {
    dir: path.join(started.bookDir, 'pages', settingsFingerprint(150, parseRoute('test/review'))),
    inputKey: inputFingerprint(pdf, info),
    dpi: 150,
    model: 'test/review',
  }
  const entry = await readPageEntry(cache, 0)
  assert.ok(entry !== null)
  assert.equal(entry?.page.reviewed, true)
  assert.ok((entry?.page.agreement ?? 0) > 0)
})

test('textLayer:false forces the image path even for a typeset page', async () => {
  const started = await begin(host as never, config, {
    input: pdf, model: 'test/image-only', pages: '1', textLayer: false, outputDir: OUT,
  })
  const first = await page(host as never, config, started.runId, 1)
  assert.equal(first.mode, 'image')
  assert.ok(first.image !== undefined)
})

test('textLayer:false does not replay a page cached from the text layer', async () => {
  const warm = await begin(host as never, config, { input: pdf, model: 'test/switch', pages: '1', outputDir: OUT })
  assert.equal((await page(host as never, config, warm.runId, 1)).mode, 'text')
  await submit(host as never, config, { runId: warm.runId, page: 1, blocks: blocksFor(1) })

  const off = await begin(host as never, config, {
    input: pdf, model: 'test/switch', pages: '1', textLayer: false, outputDir: OUT,
  })
  const pageOff = await page(host as never, config, off.runId, 1)
  assert.equal(pageOff.cached, false)
  assert.equal(pageOff.mode, 'image')
  const progress = await status(host as never, config, off.runId)
  assert.equal(progress.cached, 0)
})

test('a visually blank page is accepted as blank and cached', async () => {
  const blankPdf = path.join(OUT, 'blank.pdf')
  await writeFile(blankPdf, buildPdf([
    ['Chapter One', 'Some real content on the first page.'],
    [],
  ]))
  const started = await begin(host as never, config, { input: blankPdf, model: 'test/vision', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: [{ type: 'h1', text: 'Chapter One' }, { type: 'p', text: 'Some real content on the first page.' }] })
  const blank = await submit(host as never, config, { runId: started.runId, page: 2, blocks: [] })
  assert.equal(blank.accepted, true)
  assert.equal(blank.blank, true)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.stats.pagesBlank, 1)
})

test('a figure with a bbox is cropped and embedded', async () => {
  const figurePdf = path.join(OUT, 'figure.pdf')
  await writeFile(figurePdf, buildPdf([
    ['Chapter One', 'Figure page text.'],
    ['Page two.'],
  ]))
  const started = await begin(host as never, config, { input: figurePdf, model: 'test/figure', outputDir: OUT })
  await submit(host as never, config, {
    runId: started.runId,
    page: 1,
    blocks: [
      { type: 'p', text: 'Figure page text.' },
      { type: 'figure', text: 'Figure 1. A caption.', bbox: [0.1, 0.1, 0.9, 0.5] },
    ],
  })
  await submit(host as never, config, { runId: started.runId, page: 2, blocks: [{ type: 'p', text: 'Page two.' }] })
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.stats.figuresExtracted, 1)
})

test('a figure-only plate page is cached and assembled', async () => {
  // A plate page has no prose to transcribe: it must still enter the cache
  // (with its cropped figure), or assembly can never complete.
  const platePdf = path.join(OUT, 'plate-book.pdf')
  await writeFile(platePdf, buildPdf([
    ['Chapter One', 'Page one text.'],
    [],
  ]))
  const started = await begin(host as never, config, { input: platePdf, model: 'test/plate', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  const plate = await submit(host as never, config, {
    runId: started.runId,
    page: 2,
    blocks: [{ type: 'figure', text: '', bbox: [0, 0, 1, 1] }],
  })
  assert.equal(plate.accepted, true)
  assert.equal(plate.figures, 1)
  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.cached, 2)
  assert.equal(progress.ready, true)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.stats.figuresExtracted, 1)
  assert.equal(report.stats.pagesFailed, 0)
})

test('a box-less figure-only plate page is cached with a full-page crop', async () => {
  // Layout OCR classifies a plate page as one figure with no bbox at all.
  // The whole page is the picture, so submit must synthesize the full-page
  // box or the page never enters the cache and assembly can never complete.
  const platePdf = path.join(OUT, 'plate-boxless.pdf')
  await writeFile(platePdf, buildPdf([
    ['Chapter One', 'Page one text.'],
    [],
  ]))
  const started = await begin(host as never, config, { input: platePdf, model: 'test/plate-boxless', outputDir: OUT })
  await submit(host as never, config, { runId: started.runId, page: 1, blocks: blocksFor(1) })
  const plate = await submit(host as never, config, {
    runId: started.runId,
    page: 2,
    blocks: [{ type: 'figure', text: '' }],
  })
  assert.equal(plate.accepted, true)
  assert.equal(plate.figures, 1)
  const progress = await status(host as never, config, started.runId)
  assert.equal(progress.ready, true)
  const assembled = await assemble(host as never, config, started.runId)
  assert.equal(assembled.ok, true)
  const report = JSON.parse(await readFile(assembled.reportPath as string, 'utf8'))
  assert.equal(report.stats.figuresExtracted, 1)
})

test('the tool layer registers seven tools and drives a whole conversion', async () => {
  const registered: Array<Record<string, any>> = []
  const ctx = {
    attachments: host.attachments,
    llm: host.llm,
    tools: {
      register(definition: Record<string, any>) {
        registered.push(definition)
        return () => {}
      },
    },
    webServer: { register() { return () => {} } },
    connection: {},
    effect(callback: () => unknown) { return callback() },
  }
  apply(ctx as never, config)
  assert.deepEqual(registered.map(tool => tool.name), [
    'pdf2epub_begin', 'pdf2epub_status', 'pdf2epub_page', 'pdf2epub_submit', 'pdf2epub_assemble',
    'pdf2epub_review', 'pdf2epub_review_submit',
  ])
  const byName = new Map(registered.map(tool => [tool.name, tool] as const))
  const start = await byName.get('pdf2epub_begin')!.execute(
    { input: pdf, pages: '1-2', outputDir: OUT }, {},
  ) as any
  const runId = start.runId

  const first = await byName.get('pdf2epub_page')!.execute({ runId, page: 1 }, {}) as any
  const firstContent = byName.get('pdf2epub_page')!.output.render({}, first) as any[]
  assert.equal(firstContent[0].type, 'text')
  const second = await byName.get('pdf2epub_page')!.execute({ runId, page: 2 }, {}) as any
  const secondContent = byName.get('pdf2epub_page')!.output.render({}, second) as any[]
  assert.ok(secondContent[0].type === 'image' || secondContent[0].type === 'text', 'page 2 package is an image block or an OCR-mode note, depending on key presence')

  const submitted = await byName.get('pdf2epub_submit')!.execute(
    { runId, page: 1, blocks: blocksFor(1) }, {},
  ) as any
  assert.equal(submitted.accepted, true)

  // Page 2 arrives the OCR way: a file on disk, no inline blocks. The tool layer
  // has to accept the path without the model-shaped answer next to it.
  const blocksFile = path.join(OUT, 'tool-blocks-2.json')
  await writeFile(blocksFile, JSON.stringify({ blocks: blocksFor(2) }))
  const fromFile = await byName.get('pdf2epub_submit')!.execute(
    { runId, page: 2, blocksPath: blocksFile }, {},
  ) as any
  assert.equal(fromFile.accepted, true)
  const progress = await byName.get('pdf2epub_status')!.execute({ runId }, {}) as any
  assert.equal(progress.cached, 2)
  assert.equal(progress.ready, true)
  const assembled = await byName.get('pdf2epub_assemble')!.execute({ runId }, {}) as any
  assert.equal(assembled.ok, true)

  // There is no per-call page cap any more: the whole 10-page book goes
  // through one page call and one submit call (the old cap was 8).
  const wholePdf = path.join(OUT, 'whole-batch-book.pdf')
  await writeFile(wholePdf, buildPdf([
    ['Chapter One', 'Page one text.'],
    ...Array.from({ length: 9 }, (_, index) => [`Page ${index + 2} text, long enough to be book content.`]),
  ]))
  const wholeStart = await byName.get('pdf2epub_begin')!.execute(
    { input: wholePdf, outputDir: path.join(OUT, 'whole-batch') }, {},
  ) as any
  const wholeRunId = wholeStart.runId
  const wholePages = Array.from({ length: 10 }, (_, index) => index + 1)
  const wholeBatch = await byName.get('pdf2epub_page')!.execute({ runId: wholeRunId, pages: wholePages }, {}) as any
  assert.equal(wholeBatch.total, 10)
  assert.deepEqual(wholeBatch.pages.map((entry: any) => entry.page), wholePages)
  const wholeSubmitted = await byName.get('pdf2epub_submit')!.execute(
    { runId: wholeRunId, pages: wholePages.map((pageNumber: number) => ({ page: pageNumber, blocks: blocksFor(pageNumber) })) }, {},
  ) as any
  assert.equal(wholeSubmitted.accepted, true)
  assert.equal(wholeSubmitted.results.length, 10)
  const wholeProgress = await byName.get('pdf2epub_status')!.execute({ runId: wholeRunId }, {}) as any
  assert.equal(wholeProgress.cached, 10)
  assert.equal(wholeProgress.ready, true)
})

async function main(): Promise<void> {
  await rm(OUT, { recursive: true, force: true })
  await mkdir(OUT, { recursive: true })
  pdf = path.join(OUT, 'book.pdf')
  await writeFile(pdf, buildPdf([
    ['Chapter One', 'Page one text.'],
    // Ten huge glyphs: plenty of ink for the blank-page measure, but below the
    // 20-character floor, so the page still takes the image path.
    { lines: ['MMMMMMMMMM'], size: 220 },
    { lines: ['NNNNNNNNNN'], size: 220 },
  ]))
  let failed = 0
  for (const { name, body } of tests) {
    try {
      await body()
      console.log(`PASS  ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL  ${name}`)
      console.error(error)
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} service tests passed`)
  if (failed > 0) process.exitCode = 1
}

await main()
