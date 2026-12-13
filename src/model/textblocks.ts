/**
 * Rule-based transcription of one page's text layer into blocks.
 *
 * The text-layer path used to hand the model a list of lines with their font
 * sizes and let it merge paragraphs and name headings. That is the last place a
 * model was required, and it is also the place where the answer is already in
 * the file: a typeset page says its own structure through the face size, the
 * gap between lines, the indent of a first line and the margins it keeps. This
 * module reads exactly those four signals and writes the blocks itself.
 *
 * It is deliberately conservative. A wrong guess is visible and cheap to fix in
 * the cache; a lost line is not. So the rules only separate what the geometry
 * really shows: a size jump is a heading, a gap or an indent starts a paragraph,
 * a line above the first body line is a running head, and a bare number in the
 * outer margin is a folio. Everything else stays in the paragraph it came from.
 *
 * Without per-line boxes (some mupdf builds omit them) it degrades to one
 * paragraph per structured-text block: coarser, but never lossier.
 */

import type { Block } from './blocks.js'
import type { PageTextLine } from './prompt.js'

/** One structured-text block from the PDF layer, as this module reads it. */
export interface TextLayerBlock {
  lines: readonly PageTextLine[]
  /** Largest size in the block, used when the lines carry none. */
  size?: number
}

/** What the rules produced for one page. */
export interface TextLayerResult {
  blocks: Block[]
  /** Lines removed as page furniture (running head, folio, footer). */
  dropped: number
  /** True when the page had per-line boxes and the rules actually ran. */
  measured: boolean
}

/** A line after normalisation: text collapsed, size and box resolved. */
interface Line {
  text: string
  size: number
  x: number
  y: number
  w: number
  h: number
  /** Index of the structured-text block the line came from. */
  group: number
  /** True when x/y/w/h came from the build rather than from a block fallback. */
  exact: boolean
}

/** Folio shapes this pipeline has seen: `12`, `131b`, `24b*`, `1b`. */
const FOLIO = /^\d{1,4}[a-z*]?$/i

/** A line that ends a sentence, so an indent after it starts a new paragraph. */
const TERMINAL = /[。！？!?…；;：:”"』」）)]$/

/**
 * A section number that opens a line: `一、`, `（三）`, `第4章`.
 *
 * Chinese typesetting sets section headings in the body size, separated from the
 * prose only by the number itself. That makes the number the one signal left, so
 * a short line that opens with one is a heading; a long line that merely starts
 * that way is a paragraph and stays one.
 */
const NUMBERED = /^(?:[一二三四五六七八九十百]+[、.]|[（(][一二三四五六七八九十百]+[）)]|第[一二三四五六七八九十百零〇\d]+[章节篇部回讲])/

/** Characters that carry no space when two lines are joined. */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/

/** A line this much smaller than body text may be a footnote. */
const FOOTNOTE_RATIO = 0.92
/** Lines within this share of the body size count as body text when framing. */
const BODY_TOLERANCE = 0.08
/** Size ratio at which a line stops being body text and becomes a heading. */
const HEADING_RATIO = 1.15
/** A vertical gap wider than this share of the line height starts a paragraph. */
const GAP_RATIO = 0.6
/** A first-line indent wider than this many characters starts a paragraph. */
const INDENT_CHARS = 1.2

/**
 * Turn one page's text layer into blocks.
 *
 * @param blocks - the page's structured-text blocks, in reading order.
 * @returns blocks ready for `normalizeBlock`, plus what was dropped and whether
 *   the geometric rules ran.
 */
export function blocksFromTextLayer(blocks: readonly TextLayerBlock[]): TextLayerResult {
  const lines = collect(blocks)
  if (lines.length === 0) return { blocks: [], dropped: 0, measured: false }

  const sized = lines.filter(line => line.size > 0)
  const body = sized.length > 0 ? weightedMedian(sized) : 0
  const exact = lines.filter(line => line.exact)
  // Two is enough to trust the boxes on a short page, and a page whose layer
  // carries them at all carries them on every line.
  const measured = exact.length >= Math.max(2, Math.ceil(lines.length * 0.6))

  const frame = measured ? frameOf(exact, body) : null
  const left = frame === null ? 0 : medianOf(exact.filter(line => line.text.length >= 12).map(line => line.x), frame.left)

  const kinds = lines.map(line => classify(line, body, frame, left))
  const dropped = kinds.filter(kind => kind === 'header' || kind === 'footer' || kind === 'page-number').length
  const result = build(lines, kinds, body, measured)
  return { blocks: result, dropped, measured }
}

/* -------------------------------------------------------------------------- */
/* Reading the layer                                                          */
/* -------------------------------------------------------------------------- */

/** Flatten the layer's blocks into lines, resolving each line's size and box. */
function collect(blocks: readonly TextLayerBlock[]): Line[] {
  const out: Line[] = []
  blocks.forEach((block, group) => {
    const fallback = typeof block.size === 'number' && block.size > 0 ? block.size : 0
    for (const line of block.lines) {
      const text = String(line.text ?? '').replace(/\s+/g, ' ').trim()
      if (text === '') continue
      const size = typeof line.size === 'number' && line.size > 0 ? line.size : fallback
      const exact = typeof line.x === 'number' && typeof line.y === 'number'
        && typeof line.w === 'number' && typeof line.h === 'number'
        && Number.isFinite(line.x) && Number.isFinite(line.y)
        && (line.w as number) > 0 && (line.h as number) > 0
      out.push({
        text,
        size,
        x: exact ? line.x as number : 0,
        y: exact ? line.y as number : 0,
        w: exact ? line.w as number : 0,
        h: exact ? line.h as number : 0,
        group,
        exact,
      })
    }
  })
  return out
}

/** Median font size, weighted by characters: body text outvotes a heading. */
function weightedMedian(lines: readonly Line[]): number {
  const pairs = lines.map(line => ({ size: line.size, weight: Math.max(1, line.text.length) }))
    .sort((a, b) => a.size - b.size)
  const total = pairs.reduce((sum, pair) => sum + pair.weight, 0)
  let seen = 0
  for (const pair of pairs) {
    seen += pair.weight
    if (seen * 2 >= total) return pair.size
  }
  return pairs[pairs.length - 1]?.size ?? 0
}

/** Median of numbers, or `fallback` when the list is empty. */
function medianOf(values: readonly number[], fallback: number): number {
  if (values.length === 0) return fallback
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/**
 * The page's body frame: the top and bottom of the lines actually set in body
 * size, plus the body's left edge.
 *
 * Measured over body-size lines only, because the frame is what tells furniture
 * apart from content: a running head sits *above* the body's first line, a folio
 * *below* its last. Including a display title in the frame would move the top
 * edge up to the title and turn the running head into body text.
 */
function frameOf(lines: readonly Line[], body: number): { top: number; bottom: number; left: number } | null {
  const bodyLines = body > 0
    ? lines.filter(line => Math.abs(line.size - body) <= body * BODY_TOLERANCE)
    : []
  const pool = bodyLines.length > 0 ? bodyLines : lines
  if (pool.length === 0) return null
  const top = Math.min(...pool.map(line => line.y))
  const bottom = Math.max(...pool.map(line => line.y + line.h))
  if (!(bottom > top)) return null
  return { top, bottom, left: Math.min(...pool.map(line => line.x)) }
}

/* -------------------------------------------------------------------------- */
/* Classification                                                             */
/* -------------------------------------------------------------------------- */

type Kind = 'body' | 'heading' | 'footnote' | 'header' | 'footer' | 'page-number'

/** Name the role of one line from its size, its position and its text. */
function classify(line: Line, body: number, frame: { top: number; bottom: number; left: number } | null, left: number): Kind {
  const size = line.size > 0 ? line.size : body
  if (frame === null) {
    // No geometry: only a bare number is safe to call furniture, and only
    // because a body line that is just a number is not prose.
    return FOLIO.test(line.text) ? 'page-number' : size >= body * HEADING_RATIO && body > 0 ? 'heading' : 'body'
  }
  const folio = FOLIO.test(line.text)
  // Above the body's first line: a running head, or a display line if it is set
  // larger than the body (a chapter title must survive as a heading).
  if (line.y + line.h <= frame.top - 0.5) {
    if (folio) return 'page-number'
    if (body <= 0 || size <= body * 1.05) return 'header'
    return 'heading'
  }
  // Below the body's last line: a folio, a footnote, or a footer. A chapter-end
  // display line set larger than body text is not furniture either.
  if (line.y >= frame.bottom - 0.5) {
    if (folio) return 'page-number'
    if (body > 0 && size <= body * FOOTNOTE_RATIO) return 'footnote'
    if (body > 0 && size <= body * 1.05) return 'footer'
  }
  if (body > 0 && size >= body * HEADING_RATIO) return 'heading'
  // A numbered heading carries no size jump; the number and a short line are all
  // it has, and a body-size line of prose is far longer than this.
  if (body > 0 && line.text.length <= 30 && NUMBERED.test(line.text)) return 'heading'
  return 'body'
}

/** Heading level from how much larger than body text the line is set. */
function headingLevel(size: number, body: number): string {
  if (body <= 0) return 'h3'
  const ratio = size / body
  if (ratio >= 1.6) return 'h1'
  if (ratio >= 1.35) return 'h2'
  return 'h3'
}

/* -------------------------------------------------------------------------- */
/* Building blocks                                                            */
/* -------------------------------------------------------------------------- */

/** Join two lines of one paragraph, keeping CJK text free of stray spaces. */
function joinText(left: string, right: string): string {
  if (left === '') return right
  if (right === '') return left
  if (CJK.test(left[left.length - 1]) || CJK.test(right[0])) return left + right
  if (/[-–—]$/.test(left)) return left + right
  return `${left} ${right}`
}

/** Walk the classified lines in order and fold them into blocks. */
function build(lines: readonly Line[], kinds: readonly Kind[], body: number, measured: boolean): Block[] {
  const blocks: Block[] = []
  // The pending block lives in an object: a plain `let` assigned from a nested
  // helper loses its narrowing to TypeScript's control-flow analysis.
  const state: { current: Block | null } = { current: null }
  let previous: Line | null = null
  const tables = measured ? detectTables(lines) : new Map<number, TableSpan>()

  const flush = (): void => {
    if (state.current !== null && state.current.text !== '') blocks.push(state.current)
    state.current = null
  }

  let index = 0
  while (index < lines.length) {
    const table = tables.get(index)
    if (table !== undefined) {
      flush()
      blocks.push({ type: 'table', text: table.text, continues: false })
      previous = null
      index = table.end + 1
      continue
    }
    const line = lines[index]
    const kind = kinds[index]
    if (kind === 'header' || kind === 'footer' || kind === 'page-number') {
      previous = null
      index += 1
      continue
    }
    const size = line.size > 0 ? line.size : body
    const startsNew = state.current === null || previous === null
      || startsParagraph(previous, line, state.current.type, measured)

    if (kind === 'heading') {
      const level = headingLevel(size, body)
      if (!startsNew && state.current !== null && state.current.type === level) {
        state.current.text = joinText(state.current.text, line.text)
      } else {
        flush()
        state.current = { type: level, text: line.text, continues: false }
      }
      previous = line
      index += 1
      continue
    }

    if (kind === 'footnote') {
      if (!startsNew && state.current !== null && state.current.type === 'footnote') {
        state.current.text = joinText(state.current.text, line.text)
      } else {
        flush()
        state.current = { type: 'footnote', text: line.text, continues: false }
      }
      previous = line
      index += 1
      continue
    }

    if (startsNew || state.current === null || state.current.type !== 'p') {
      flush()
      state.current = { type: 'p', text: line.text, continues: false }
    } else {
      state.current.text = joinText(state.current.text, line.text)
    }
    previous = line
    index += 1
  }
  flush()
  return blocks
}

/** One grid of cells read as a table: which lines it spans and its pipe text. */
interface TableSpan {
  /** Index of the table's last line; the first is the map key. */
  end: number
  text: string
}

/**
 * Find grids of cell lines and turn them into pipe tables.
 *
 * A text layer has no table object: a table arrives as several short lines that
 * share a baseline, one per cell. That is a shape prose cannot produce, so a run
 * of consecutive rows with the same number of columns (at least three, which
 * also keeps a two-column index page from being mistaken for a table) becomes a
 * `table` block. Reading order is preserved by construction: only consecutive
 * lines are ever grouped.
 */
function detectTables(lines: readonly Line[]): Map<number, TableSpan> {
  const rows = rowsOf(lines)
  const tables = new Map<number, TableSpan>()
  let at = 0
  while (at < rows.length) {
    const first = rows[at]
    if (first.cells.length < 3) {
      at += 1
      continue
    }
    let end = at
    while (end + 1 < rows.length && sameShape(rows[end], rows[end + 1])) end += 1
    if (end > at) {
      const picked = rows.slice(at, end + 1)
      tables.set(first.start, { end: picked[picked.length - 1].end, text: pipeText(picked) })
    }
    at = end + 1
  }
  return tables
}

/** A baseline group: consecutive lines that sit on the same row. */
interface Row {
  /** Index of the row's first line. */
  start: number
  /** Index of the row's last line. */
  end: number
  cells: readonly Line[]
}

/** Group consecutive lines that share a baseline into candidate rows. */
function rowsOf(lines: readonly Line[]): Row[] {
  const rows: Row[] = []
  let index = 0
  while (index < lines.length) {
    if (!lines[index].exact) {
      index += 1
      continue
    }
    const start = index
    const anchor = lines[index].y
    const height = lines[index].h
    const cells: Line[] = [lines[index]]
    index += 1
    while (index < lines.length && lines[index].exact && Math.abs(lines[index].y - anchor) <= Math.max(2, height * 0.4)) {
      cells.push(lines[index])
      index += 1
    }
    if (cells.length < 2) continue
    cells.sort((a, b) => a.x - b.x)
    // Cells must not overlap: a long line that merely wrapped is one cell.
    const disjoint = cells.every((cell, position) => position === 0 || cell.x >= cells[position - 1].x + cells[position - 1].w - 2)
    if (!disjoint) continue
    rows.push({ start, end: index - 1, cells })
  }
  return rows
}

/** Whether two rows can belong to the same grid: same width and adjacent. */
function sameShape(left: Row, right: Row): boolean {
  if (right.start !== left.end + 1) return false
  return Math.abs(left.cells.length - right.cells.length) <= 1
}

/** Render rows as the pipe table the EPUB renderer expects. */
function pipeText(rows: readonly Row[]): string {
  const columns = Math.max(...rows.map(row => row.cells.length))
  const lines = rows.map((row) => {
    const cells = row.cells.map(cell => cell.text.replace(/\|/g, '\\|'))
    while (cells.length < columns) cells.push('')
    return `| ${cells.join(' | ')} |`
  })
  const separator = `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`
  return [lines[0], separator, ...lines.slice(1)].join('\n')
}

/**
 * Whether `line` begins a new paragraph after `previous`.
 *
 * With boxes this is the honest version: a size change, a gap wider than half a
 * line, or a first-line indent after a finished sentence. Without boxes it falls
 * back to block boundaries (a new structured-text block is a new paragraph) and
 * to a size change.
 */
function startsParagraph(previous: Line, line: Line, currentType: string, measured: boolean): boolean {
  if (currentType !== 'p' && currentType !== 'footnote') return true
  const previousSize = previous.size > 0 ? previous.size : line.size
  const lineSize = line.size > 0 ? line.size : previousSize
  if (Math.abs(lineSize - previousSize) > Math.max(0.5, previousSize * 0.08)) return true
  if (!measured) return line.group !== previous.group
  const gap = line.y - (previous.y + previous.h)
  if (gap > GAP_RATIO * (previous.h > 0 ? previous.h : lineSize)) return true
  const indent = line.x - previous.x
  return indent > INDENT_CHARS * lineSize && TERMINAL.test(previous.text)
}
