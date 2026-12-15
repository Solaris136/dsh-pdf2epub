/**
 * PDF reader built on mupdf 1.28.6 (WASM, ESM-only package).
 *
 * Confirmed API (from node_modules/mupdf/dist/mupdf.d.ts + runtime probe):
 *   mupdf.Document.openDocument(buf|path, magic?) -> Document; doc.countPages(): number
 *   doc.getMetaData(mupdf.Document.META_INFO_TITLE | META_INFO_AUTHOR): string|null
 *   doc.loadPage(i): Page; page.getBounds(): [x0,y0,x1,y1]
 *   page.toPixmap(mupdf.Matrix.scale(s,s), mupdf.ColorSpace.DeviceRGB, false): Pixmap
 *   page.run(mupdf.DrawDevice(matrix, pixmap), matrix): void
 *   new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [x0,y0,x1,y1], alpha): Pixmap
 *   mupdf.Matrix.concat(one, two): Matrix   (applies `one` first, then `two`)
 *   pixmap.asPNG(): Uint8Array; pixmap.getWidth()/getHeight()
 *   pixmap.getStride() / getNumberOfComponents() / getAlpha() / getPixels(): Uint8ClampedArray
 *   page.toPixmap(m, mupdf.ColorSpace.DeviceGray, false): Pixmap  (1 byte per pixel)
 *   page.toStructuredText('preserve-whitespace'): StructuredText; st.asJSON(1); st.asText()
 * Note: WASM initialises synchronously on `import`, so no initWasm() call is needed.
 */

import fs from 'node:fs';
import type { Stats } from 'node:fs';
import * as mupdf from 'mupdf';

/** `[x0, y0, x1, y1]` as a plain tuple: the normalised rect shape used below. */
type RectValues = [number, number, number, number];

/** Normalised box: origin at the page image's top-left, in page points. */
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Page-0 size in points; `0` stands in for "bounds unreadable". */
interface PageBoxSize {
  pageWidth: number;
  pageHeight: number;
}

/** One rendered bitmap before the public result shape is built. */
interface RenderedBitmap {
  png: Uint8Array;
  width: number;
  height: number;
  effectiveDpi: number;
}

/** Page geometry and document metadata, exactly as `handle.info()` reports it. */
export interface PdfMetadata {
  /** `info:Title`, absent when the PDF carries none (or an empty one). */
  title?: string;
  /** `info:Author`, same fallback. */
  author?: string;
  /** Page width in points (page 0's media box); `0` when the bounds could not be read. */
  pageWidth: number;
  /** Page height in points, same fallback. */
  pageHeight: number;
}

/** Render options shared by {@link PdfHandle.renderPage} and {@link PdfHandle.cropRegion}. */
export interface RenderOptions {
  /** Requested DPI; a non-finite or non-positive value falls back to the method default. */
  dpi?: number;
}

/** PNG bytes and pixel size, the shape every crop returns. */
export interface RenderedPage {
  png: Uint8Array;
  width: number;
  height: number;
}

/** A full-page render also reports the DPI it actually used after the long-edge cap. */
export interface RenderedPageWithDpi extends RenderedPage {
  dpi: number;
}

/** One line of structured text, with the face and size it was set in. */
export interface PdfLine {
  text: string;
  /** Font size in points, when the build reports one. */
  size?: number;
  /** Font name, when the build reports one. */
  font?: string;
  /**
   * The line's box in page points, when the build reports one.
   *
   * A page whose text layer is read without a model has no picture to look at:
   * the only typographic signal left is the face, the size and where the line
   * sits. `y` gaps split paragraphs, `x` indents mark a new one, and the outer
   * margins are where running heads and folios live. Optional because some
   * builds omit it; a mapper must degrade to block-level boxes when absent.
   */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

/** One structured-text block: its text and its box in page points. */
export interface PdfBlock {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** stext block type; `'text'` when the mupdf build omits it. */
  type: string;
  /**
   * The block's lines, in reading order; `text` is these joined.
   *
   * The text-layer path needs LINE granularity, not block granularity: mupdf
   * groups by proximity, and on a real page it happily folds an 18pt chapter
   * title into the paragraph under it - the block then reports one size (the
   * largest) and the only typographic signal the layer still had is gone. Read
   * per line, the title keeps its 18pt and the body keeps its 10pt, which is
   * what the text-only prompt turns back into `h1` and `p`.
   */
  lines: PdfLine[];
  /**
   * Font name most of the block's lines are set in, when the build reports one.
   *
   * It is how a text layer tells a typeset page from a scan: a page a publisher
   * typeset names the faces its designer chose (`SimSun`, `MinionPro-Regular`),
   * while the invisible layer an OCR pass drops on top of a scan is set in one
   * synthetic face - Tesseract writes `GlyphLessFont`. See
   * {@link assessTextLayer} for the decision this feeds.
   */
  font?: string;
  /**
   * Largest font size in the block, in points, when the build reports one.
   *
   * A block-level summary for callers that only need one number; the honest
   * per-line facts live in {@link lines}.
   */
  size?: number;
}

/** `extractPageText` result: the page text plus how many blocks produced it. */
export interface PageText {
  text: string;
  blockCount: number;
}

/** `extractPageTextDetailed` result, adding the blocks and the scan gate. */
export interface PageTextDetailed {
  text: string;
  blocks: PdfBlock[];
  hasText: boolean;
}

/**
 * Handle over one open PDF.
 *
 * `info()` — not a `metadata` field — is the runtime accessor the JS exposes and
 * the pipeline calls. `renderPage` is synchronous on the mupdf side and returns
 * its result directly (`await`ing it is harmless); `cropRegion` is `async` and
 * rejects instead of throwing.
 */
export interface PdfHandle {
  /** Path exactly as it was passed to {@link openPdf}. */
  filePath: string;
  /** Pages in the document, fixed at open time. */
  pageCount: number;
  /** Title/author metadata and page-0 size; the page box is cached after first use. */
  info(): PdfMetadata;
  /** Render a whole page to PNG, capped at {@link MAX_LONG_EDGE} on the long edge. */
  renderPage(pageIndex: number, options?: RenderOptions): RenderedPageWithDpi;
  /** Render a normalised `[x0,y0,x1,y1]` sub-rectangle, capped at {@link MAX_CROP_LONG_EDGE}. */
  cropRegion(pageIndex: number, bbox: readonly number[], options?: RenderOptions): Promise<RenderedPage>;
  /** Share of non-paper-white samples on a coarse render, in `0..1`. */
  pageInkRatio(pageIndex: number): number;
  /** Whole-page text plus the number of stext blocks, without the scan gate. */
  extractPageText(pageIndex: number): PageText;
  /** Whole-page text, the blocks themselves and the `MIN_TEXT_CHARS` gate. */
  extractPageTextDetailed(pageIndex: number): PageTextDetailed;
  /** Destroy the underlying document; idempotent. */
  close(): void;
}

/** Hard cap on the longest rendered edge (px); larger pages are re-rendered down. */
const MAX_LONG_EDGE = 2200;
/**
 * Hard cap on the longest edge of a cropped figure (px). An illustration is
 * shown at a fraction of the page width, so full-page resolution would only
 * bloat the EPUB without adding visible detail.
 */
const MAX_CROP_LONG_EDGE = 1600;
/** Default render DPI for a cropped figure: one notch above the page render. */
const DEFAULT_FIGURE_DPI = 200;
/** Below this many non-whitespace chars a page is treated as a scan (image only). */
const MIN_TEXT_CHARS = 20;
/**
 * Font names that mark a *synthetic* text layer.
 *
 * A scanned page that was run through OCR carries an invisible text layer so the
 * PDF becomes selectable. That layer is not the book's own text: it is whatever
 * the OCR engine guessed, set in a face the engine had to invent, because there
 * is no font in the file to describe it. Tesseract names it `GlyphLessFont`;
 * other engines reach for `OCR`, `NotDef` or `Hidden`. {@link assessTextLayer}
 * refuses to read from such a layer: the image those letters came from is the
 * better source, and it is exactly what the page's own scan still holds.
 */
const SYNTHETIC_FACE_RE = /glyphless|tesseract|ocr|notdef|notdefglyph|hidden/i;
/**
 * Share of a text layer that may be control or private-use code points before
 * the layer is called broken.
 *
 * This is the missing-`/ToUnicode` failure: the extractor gets bytes back but no
 * way to name them, and every glyph arrives as U+E000..U+F8FF or a C0 control.
 * Such a layer is complete-looking and worthless - a model told to transcribe
 * faithfully would copy the garbage into the book - so it must be rejected on
 * the layer's own evidence, not on the model's answer.
 */
const UNREADABLE_CHAR_SHARE = 0.02;
/** Structured-text extraction options; keeps intra-line spacing intact. */
const STEXT_OPTIONS = 'preserve-whitespace';
/**
 * Render DPI for {@link PdfHandle.pageInkRatio}.
 *
 * The question that measurement answers is only "is anything printed on this
 * page at all", so a coarse render is enough and a full-resolution one would
 * make a blank-page check cost as much as the transcription render. At 36 dpi an
 * A4 page is about 298x421 pixels (~125k), which is cheap to sample and still
 * resolves a line of body text as a visible share of the page.
 */
const INK_DPI = 36;
/**
 * A sample darker than this on any colour channel is ink, not paper.
 *
 * Slightly below pure white on purpose: anti-aliased glyph edges and a JPEG
 * scan's paper tone land between the two, and a page that is *nearly* white is
 * blank for this purpose. The caller decides how much ink makes a page non-blank
 * (see `BLANK_PAGE_INK_RATIO` in `src/pipeline.js`).
 */
const INK_WHITE_CUTOFF = 250;

const { DeviceGray, DeviceRGB } = mupdf.ColorSpace;

const CJK_RE =
  /[\u2E80-\u2EFF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u3190-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

/**
 * Render a thrown value the way the JS's `err?.message ?? err` did: an `Error`
 * (or any object carrying a non-nullish `message`) contributes that message,
 * everything else is stringified. A blanket
 * `error instanceof Error ? error.message : String(error)` would drop the
 * message of a non-`Error` throwable, so this keeps the exact text.
 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (message !== undefined && message !== null) return String(message);
  }
  return String(error);
}

/** Best-effort destroy for WASM-backed Userdata objects (never throws). */
function destroy(value: unknown): void {
  if (!value) return;
  // `value` may be `undefined` from a failed construction, so the only reliable
  // test is the JS's own: does whatever we got back have a `destroy` function?
  const target = value as { destroy?: () => void };
  try {
    if (typeof target.destroy === 'function') target.destroy();
  } catch {
    /* ignore teardown errors: they must never mask the real failure */
  }
}

/** Copy a WASM-returned typed array into plain JS memory before the owner is freed. */
function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  // mupdf hands back typed arrays; the JS also tolerated a missing value, which
  // this empty fallback keeps out of the PNG path.
  const fallback: unknown = value ?? [];
  return new Uint8Array(fallback as ArrayLike<number>);
}

/** Rect may be [x0,y0,x1,y1] or {x0,y0,x1,y1}: normalise to numbers. */
function rectValues(rect: unknown): RectValues {
  if (!rect) return [0, 0, 0, 0];
  if (Array.isArray(rect) || ArrayBuffer.isView(rect)) {
    // Both shapes are indexable at runtime (the JS read rect[0..3] directly);
    // `ArrayBufferView` does not carry an index signature, hence the cast.
    const values = rect as unknown as ArrayLike<number>;
    return [Number(values[0]) || 0, Number(values[1]) || 0, Number(values[2]) || 0, Number(values[3]) || 0];
  }
  const record = rect as Record<string, unknown>;
  // `(record.x as number) + (record.w as number)` is a compile-time cast only:
  // at runtime it is still JavaScript's `+`, exactly as the JS wrote it.
  return [
    Number(record.x0 ?? record.x ?? record.left) || 0,
    Number(record.y0 ?? record.y ?? record.top) || 0,
    // The JS wrote `x1 ?? (x + w) ?? right`; the third operand is unreachable
    // there (an arithmetic result is never nullish), and removing it would be a
    // behaviour change, so the transpiled line keeps the original expression.
    // @ts-expect-error TS2881: the third `??` operand is dead code kept from the JS.
    Number(record.x1 ?? ((record.x as number) + (record.w as number)) ?? record.right) || 0,
    // @ts-expect-error TS2881: the third `??` operand is dead code kept from the JS.
    Number(record.y1 ?? ((record.y as number) + (record.h as number)) ?? record.bottom) || 0,
  ];
}

/** bbox from asJSON may be [x0,y0,x1,y1] or {x,y,w,h}: normalise to {x,y,w,h}. */
function bboxToBox(bbox: unknown): Box {
  if (!bbox) return { x: 0, y: 0, w: 0, h: 0 };
  if (Array.isArray(bbox) || ArrayBuffer.isView(bbox)) {
    const [x0, y0, x1, y1] = rectValues(bbox);
    return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }
  const record = bbox as Record<string, unknown>;
  const x = Number(record.x ?? record.left) || 0;
  const y = Number(record.y ?? record.top) || 0;
  const w = Number(record.w ?? record.width);
  const h = Number(record.h ?? record.height);
  if (Number.isFinite(w) && Number.isFinite(h)) return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  const [x1, y1] = [Number(record.x1 ?? record.right), Number(record.y1 ?? record.bottom)];
  return { x, y, w: Math.max(0, (Number.isFinite(x1) ? x1 : x) - x), h: Math.max(0, (Number.isFinite(y1) ? y1 : y) - y) };
}

/**
 * Join two text segments taken from consecutive lines of the same block.
 * CJK adjacency: concat with no space. Everything else (Latin words, digits,
 * punctuation): one space. A trailing hyphen before a lowercase letter is a soft
 * hyphen and is removed.
 */
function joinText(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  if (/\s$/.test(left) || /^\s/.test(right)) return left + right;
  const l = left[left.length - 1];
  const r = right[0];
  if ((l === '-' || l === '\u2010' || l === '\u00AD') && /[a-z]/.test(r)) {
    return left.slice(0, -1) + right;
  }
  if (CJK_RE.test(l) || CJK_RE.test(r)) return left + right;
  return `${left} ${right}`;
}

/** Collapse whitespace inside one line, but keep single spaces between words. */
function cleanLine(text: unknown): string {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[ \t\u00A0]+/g, ' ')
    .trim();
}

/**
 * Read one stext `chars` entry: mupdf builds emit either the bare character or a
 * `{ c }` record, and the JS accepted both.
 */
function charValue(char: unknown): string {
  if (typeof char === 'string') return char;
  if (!char || typeof char !== 'object') return '';
  const value = (char as { c?: unknown }).c;
  return value === undefined || value === null ? '' : String(value);
}

/** Extract the plain text of a JSON line/specimen node, whichever node shape it uses. */
function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const record = node as Record<string, unknown>;
  if (typeof record.text === 'string' && record.text) return record.text;
  if (Array.isArray(record.spans)) return record.spans.map(nodeText).join('');
  if (Array.isArray(record.chars)) return record.chars.map(charValue).join('');
  return '';
}

/** Turn one stext JSON block into { text, box, type, lines, font, size }. */
function blockFromJson(block: unknown): PdfBlock {
  const record: Record<string, unknown> = block && typeof block === 'object' ? (block as Record<string, unknown>) : {};
  const box = bboxToBox(record.bbox);
  const type = typeof record.type === 'string' ? record.type : 'text';
  let text = '';
  const outLines: PdfLine[] = [];
  // Block-level summaries of line-level facts, kept for callers that want one
  // number: the face most lines use, and the largest size in the block. They are
  // summaries, not truth - mupdf may fold a heading into the paragraph under it,
  // which is why `lines` carries the per-line face and size the text path reads.
  const faces = new Map<string, number>();
  let size = 0;
  const lines = Array.isArray(record.lines) ? record.lines : [];
  for (const line of lines) {
    const lineRecord = line && typeof line === 'object' ? (line as Record<string, unknown>) : undefined;
    const spans = lineRecord?.spans;
    // `line.spans[0]` is the JS's fallback when the line itself carries no text.
    const firstSpan = Array.isArray(spans) ? spans[0] : undefined;
    const lineText = cleanLine(nodeText(line) || nodeText(firstSpan));
    if (!lineText) continue;
    text = joinText(text, lineText);
    const face = nodeFont(lineRecord) ?? (Array.isArray(spans) ? firstLineFont(spans) : null);
    const entry: PdfLine = { text: lineText };
    // mupdf writes the line box as `bbox: [x0, y0, x1, y1]`; a build that omits
    // it leaves the four fields undefined rather than zero, so the mapper can
    // tell "no geometry" from "a line at the origin".
    const lineBox = bboxToBox(lineRecord?.bbox);
    if (lineBox.w > 0 && lineBox.h > 0) {
      entry.x = lineBox.x;
      entry.y = lineBox.y;
      entry.w = lineBox.w;
      entry.h = lineBox.h;
    }
    if (face !== null) {
      if (face.name !== '') {
        faces.set(face.name, (faces.get(face.name) ?? 0) + 1);
        entry.font = face.name;
      }
      if (face.size > 0) {
        entry.size = face.size;
        if (face.size > size) size = face.size;
      }
    }
    outLines.push(entry);
  }
  if (!text) {
    text = cleanLine(nodeText(block));
    if (text !== '') outLines.push({ text });
  }
  const out: PdfBlock = { text, ...box, type, lines: outLines };
  const dominant = dominantFace(faces);
  if (dominant !== '') out.font = dominant;
  if (size > 0) out.size = size;
  return out;
}

/**
 * Read the font a line (or span) is set in.
 *
 * mupdf's stext JSON carries a `font` object per line - `{ name, family, weight,
 * style, size }` - and a build may instead put `fontName` / `size` directly on
 * the node. Both shapes are accepted; a node with neither reports null rather
 * than a zero-size guess, so "this build says nothing" stays distinguishable from
 * "this build says 0pt".
 */
function nodeFont(node: Record<string, unknown> | undefined): { name: string; size: number } | null {
  if (node === undefined) return null;
  const font = node.font;
  const record = font !== null && typeof font === 'object' ? (font as Record<string, unknown>) : undefined;
  const name = typeof record?.name === 'string'
    ? record.name
    : typeof node.fontName === 'string' ? node.fontName : '';
  const raw = record?.size ?? node.size;
  const size = Number(raw);
  const valid = Number.isFinite(size) && size > 0;
  if (name === '' && !valid) return null;
  return { name, size: valid ? size : 0 };
}

/** Font of the first span that reports one, for a build that hangs the face there. */
function firstLineFont(spans: readonly unknown[]): { name: string; size: number } | null {
  for (const span of spans) {
    const record = span !== null && typeof span === 'object' ? (span as Record<string, unknown>) : undefined;
    const face = nodeFont(record);
    if (face !== null) return face;
  }
  return null;
}

/** The face used by most lines, or `''` when no line reported one. */
function dominantFace(faces: ReadonlyMap<string, number>): string {
  let best = '';
  let count = 0;
  for (const [name, seen] of faces) {
    if (seen > count) { best = name; count = seen; }
  }
  return best;
}

/** Parse stext JSON defensively; hierarchical block shapes differ between mupdf builds. */
function blocksFromStructuredText(stext: mupdf.StructuredText): PdfBlock[] {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stext.asJSON(1));
  } catch {
    parsed = null;
  }
  const shape = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const blockList = shape ? shape.blocks : undefined;
  const raw: unknown[] = Array.isArray(blockList) ? blockList : Array.isArray(parsed) ? parsed : [];
  const blocks: PdfBlock[] = [];
  for (const block of raw) {
    const entry = blockFromJson(block);
    if (entry.text || entry.type === 'image') blocks.push(entry);
  }
  if (!blocks.length) {
    // The optional call survives from the JS: older builds may lack `asText`.
    const fallback = cleanLine(String(stext.asText?.() ?? ''));
    if (fallback) blocks.push({ text: fallback, x: 0, y: 0, w: 0, h: 0, type: 'text', lines: [{ text: fallback }] });
  }
  return blocks;
}

/** Join blocks in reading order into the page's plain text (one line per block). */
function joinBlocks(blocks: readonly PdfBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.text) parts.push(b.text);
  }
  return parts.join('\n');
}

function countSignificant(text: unknown): number {
  return String(text ?? '').replace(/\s+/g, '').length;
}

/** What one page's text layer is worth as a substitute for the page image. */
export interface TextLayerAssessment {
  /** True when the extracted text can stand in for rendering the page. */
  usable: boolean;
  /** Why the layer cannot be trusted, or null when it can. */
  reason: string | null;
  /** Distinct font names found on the page, in first-seen order. */
  fonts: string[];
  /** Distinct font sizes found on the page, ascending. */
  sizes: number[];
}

/**
 * Decide whether a page's text layer can replace the page image.
 *
 * The pipeline transcribes either from a rendered page or, when the PDF carries
 * a real text layer, from that text - the image is then pure cost, about a third
 * of one page's billed tokens. That substitution is only safe when the layer
 * really is the page's text, so this answers one question with evidence the layer
 * itself carries:
 *
 * - a layer whose face is synthetic (`GlyphLessFont`) came out of an OCR run over
 *   a scan: the text is a guess about an image the pipeline still has;
 * - a layer with no font information at all cannot be judged, and an unjudged
 *   layer is not worth a page of book;
 * - a layer full of private-use or control code points lost its `/ToUnicode`
 *   map: it has glyphs but no characters, and copying it would print garbage.
 *
 * The positive evidence is deliberately thin (`>= 20` significant characters,
 * a named face, readable code points): a typeset page of a book passes all
 * three with room to spare, and every check that fails leaves the page on the
 * image path it has always used, so an unknown build or an odd PDF costs money
 * rather than quality.
 *
 * @param blocks - the page's structured-text blocks, fonts included.
 * @param text - the page's joined text layer.
 * @returns the verdict, its reason, and the fonts/sizes found (for the report).
 */
export function assessTextLayer(blocks: readonly PdfBlock[], text: string): TextLayerAssessment {
  const fonts: string[] = [];
  const sizes: number[] = [];
  for (const block of blocks) {
    // Line granularity: a block can mix faces and sizes (mupdf folds a heading
    // into the paragraph under it), and it is the lines that decide whether the
    // page came out of a typesetter or an OCR engine.
    const lines: readonly PdfLine[] = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : [block];
    for (const line of lines) {
      if (typeof line.font === 'string' && line.font !== '' && !fonts.includes(line.font)) fonts.push(line.font);
      if (typeof line.size === 'number' && line.size > 0 && !sizes.includes(line.size)) sizes.push(line.size);
    }
  }
  sizes.sort((left, right) => left - right);
  const verdict = (usable: boolean, reason: string | null): TextLayerAssessment => ({ usable, reason, fonts, sizes });

  const significant = countSignificant(text);
  if (significant < MIN_TEXT_CHARS) {
    return verdict(false, `the text layer holds only ${significant} characters, below the ${MIN_TEXT_CHARS}-character floor`);
  }
  const synthetic = fonts.find(name => SYNTHETIC_FACE_RE.test(name));
  if (synthetic !== undefined) {
    return verdict(false, `the text layer is set in "${synthetic}", the synthetic font an OCR pass adds over a scan`);
  }
  if (fonts.length === 0) {
    // No face named means the build cannot say what the letters are - not that
    // they are good. Falling back to the image is the honest answer.
    return verdict(false, 'the text layer names no font, so the extractor cannot vouch for it');
  }
  const stripped = String(text ?? '').replace(/\s+/g, '');
  const unreadable = (stripped.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uE000-\uF8FF\uFFFD]/g) ?? []).length;
  if (unreadable / stripped.length > UNREADABLE_CHAR_SHARE) {
    return verdict(false, `${Math.round((unreadable / stripped.length) * 100)}% of the text layer is control or private-use characters`);
  }
  return verdict(true, null);
}

/**
 * Validate a normalised crop box and return its four corners.
 *
 * The renderer refuses a bad box instead of rendering a guess: a silently
 * clamped region would embed the wrong slice of the page as an illustration,
 * which is worse than the caption-only fallback the pipeline takes when this
 * throws.
 *
 * @param bbox `[x0, y0, x1, y1]`, normalised 0..1 against the page image.
 * @returns the same four numbers.
 * @throws {Error} when the box is not four finite numbers in 0..1 with a positive area.
 */
function cropValues(bbox: unknown): RectValues {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    throw new Error(`cropRegion: bbox must be [x0,y0,x1,y1] (got ${JSON.stringify(bbox)})`);
  }
  // `Array.isArray` narrowed the value to `any[]`; keep the element type `unknown`
  // so the `every` guard below stays the only proof of shape.
  const values: unknown[] = bbox;
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw new Error(`cropRegion: bbox entries must be finite numbers (got ${JSON.stringify(bbox)})`);
  }
  // The guard above proved every entry is a finite number.
  const [x0, y0, x1, y1] = values as RectValues;
  if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1) {
    throw new Error(`cropRegion: bbox must stay inside the page, 0..1 (got ${JSON.stringify(bbox)})`);
  }
  if (x1 <= x0 || y1 <= y0) {
    throw new Error(`cropRegion: bbox has no area (got ${JSON.stringify(bbox)})`);
  }
  return [x0, y0, x1, y1];
}

/**
 * Open a PDF file and return a handle over it.
 * @param filePath absolute or relative path to a .pdf file
 */
export async function openPdf(filePath: string): Promise<PdfHandle> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('openPdf: filePath must be a non-empty string');
  }
  if (!fs.existsSync(filePath)) throw new Error(`PDF not found: ${filePath}`);

  let stat: Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`PDF not found: ${filePath} (${errorText(err)})`);
  }
  if (!stat.isFile()) throw new Error(`PDF not found: ${filePath} (not a regular file)`);

  let data: Buffer;
  try {
    data = fs.readFileSync(filePath);
  } catch (err) {
    throw new Error(`PDF not readable: ${filePath} (${errorText(err)})`);
  }

  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(data, 'application/pdf');
  } catch (err) {
    throw new Error(`Cannot open PDF: ${filePath} (${errorText(err)})`);
  }

  let closed = false;

  try {
    // `needsPassword` is a declared method, but the JS guards on it so an older
    // build without it still opens an unencrypted file.
    if (typeof doc.needsPassword === 'function' && doc.needsPassword()) {
      throw new Error(`PDF is password protected: ${filePath}`);
    }
    const pageCount = Number(doc.countPages()) || 0;
    if (!pageCount) throw new Error(`PDF has no pages: ${filePath}`);

    let boundsCache: PageBoxSize | null = null;

    /** Page size in points from page 0 (media box). */
    function pageBox(): PageBoxSize {
      if (boundsCache) return boundsCache;
      let page: mupdf.Page | undefined;
      let box: PageBoxSize;
      try {
        page = doc.loadPage(0);
        const [x0, y0, x1, y1] = rectValues(page.getBounds());
        box = {
          pageWidth: Math.abs(x1 - x0) || 0,
          pageHeight: Math.abs(y1 - y0) || 0,
        };
      } catch {
        box = { pageWidth: 0, pageHeight: 0 };
      } finally {
        destroy(page);
      }
      boundsCache = box;
      return box;
    }

    function meta(key: string): string | undefined {
      try {
        const value = doc.getMetaData(key);
        return value ? String(value) : undefined;
      } catch {
        return undefined;
      }
    }

    function assertOpen(): void {
      if (closed) throw new Error('PDF handle is closed');
    }

    function assertIndex(index: number): number {
      assertOpen();
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= pageCount) {
        throw new RangeError(`Page index out of range: ${index} (pageCount=${pageCount})`);
      }
      return i;
    }

    /** Load a page and run `fn(page)` with guaranteed teardown. */
    function withPage<T>(index: number, fn: (page: mupdf.Page, pageIndex: number) => T): T {
      const i = assertIndex(index);
      let page: mupdf.Page | undefined;
      try {
        page = doc.loadPage(i);
        return fn(page, i);
      } finally {
        destroy(page);
      }
    }

    function extractPageTextDetailed(index: number): PageTextDetailed {
      return withPage(index, (page) => {
        let stext: mupdf.StructuredText | undefined;
        try {
          stext = page.toStructuredText(STEXT_OPTIONS);
          const blocks = blocksFromStructuredText(stext);
          const text = joinBlocks(blocks);
          return { text, blocks, hasText: countSignificant(text) >= MIN_TEXT_CHARS };
        } finally {
          destroy(stext);
        }
      });
    }

    function extractPageText(index: number): PageText {
      return withPage(index, (page) => {
        let stext: mupdf.StructuredText | undefined;
        try {
          stext = page.toStructuredText(STEXT_OPTIONS);
          const blocks = blocksFromStructuredText(stext);
          const text = joinBlocks(blocks);
          return { text, blockCount: blocks.length };
        } finally {
          destroy(stext);
        }
      });
    }

    function renderPage(index: number, options: RenderOptions = {}): RenderedPageWithDpi {
      const requested = Number(options?.dpi ?? 150);
      const dpi = Number.isFinite(requested) && requested > 0 ? requested : 150;
      return withPage(index, (page) => {
        const render = (scale: number): RenderedBitmap => {
          let pixmap: mupdf.Pixmap | undefined;
          try {
            const matrix = mupdf.Matrix.scale(scale, scale);
            pixmap = page.toPixmap(matrix, DeviceRGB, false);
            const width = pixmap.getWidth();
            const height = pixmap.getHeight();
            const png = toBytes(pixmap.asPNG());
            return { png, width, height, effectiveDpi: scale * 72 };
          } finally {
            destroy(pixmap);
          }
        };

        let scale = dpi / 72;
        let out = render(scale);
        const longest = Math.max(out.width, out.height);
        if (longest > MAX_LONG_EDGE) {
          // Re-render smaller instead of downscaling the bitmap in JS.
          const shrunk = scale * (MAX_LONG_EDGE / longest);
          if (shrunk > 0 && shrunk < scale) {
            scale = shrunk;
            out = render(scale);
          }
        }
        return {
          png: out.png,
          width: out.width,
          height: out.height,
          dpi: Math.round(out.effectiveDpi * 100) / 100,
        };
      });
    }

    /**
     * Render one region of a page, cropped by coordinates instead of by copying
     * pixels out of a full-page bitmap.
     *
     * The model reports a figure box normalised to the page image, with the
     * origin at its top-left. `page.getBounds()` is the page box in points in
     * that same top-left orientation, so the box maps to page points as
     * `rx0 = bx0 + bbox[0] * (bx1 - bx0)` and likewise for y. The render
     * transform must send `(rx0, ry0)` to output pixel `(0, 0)` and
     * `(rx1, ry1)` to `(scale*(rx1-rx0), scale*(ry1-ry0))`, i.e. translate the
     * region origin to zero, then scale. MuPDF matrices are `[a,b,c,d,e,f]`
     * with `x' = a*x + c*y + e`, `y' = b*x + d*y + f`, and
     * `Matrix.concat(one, two)` applies `one` first and then `two` (confirmed
     * against the declared signature in `mupdf.d.ts` and probed at runtime:
     * `concat(translate(10,20), scale(2,3))` is `[2,0,0,3,20,60]`). The matrix
     * is therefore:
     *
     *     Matrix.concat(Matrix.translate(-rx0, -ry0), Matrix.scale(s, s))
     *     = [s, 0, 0, s, -s*rx0, -s*ry0]
     *
     * The pixmap is allocated at exactly the crop size and `DrawDevice` clips
     * drawing to it, so the renderer never allocates (or hands back) a full
     * page bitmap that JS would then have to slice. `DrawDevice` itself is
     * built with the identity matrix on purpose: `page.run(device, matrix)`
     * already maps page space to output pixels, and passing the same matrix to
     * the device applies it twice (a probed 100x100 region then came out at a
     * quarter of the expected fill).
     *
     * @param index 0-based page index.
     * @param bbox normalised crop box.
     * @param options render DPI (default 200, capped by the 1600px long edge).
     * @returns PNG bytes and pixel size.
     * @throws {Error} when the box is invalid, the page cannot be loaded or the render fails.
     */
    async function cropRegion(index: number, bbox: readonly number[], options: RenderOptions = {}): Promise<RenderedPage> {
      const [x0, y0, x1, y1] = cropValues(bbox);
      const requested = Number(options?.dpi ?? DEFAULT_FIGURE_DPI);
      const dpi = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_FIGURE_DPI;
      // Resolve the index before loading anything: an out-of-range page is a
      // RangeError from `withPage`, exactly as `renderPage` reports it.
      return withPage(index, (page) => {
        let pixmap: mupdf.Pixmap | undefined;
        let device: mupdf.DrawDevice | undefined;
        try {
          const [bx0, by0, bx1, by1] = rectValues(page.getBounds());
          const pageWidth = bx1 - bx0;
          const pageHeight = by1 - by0;
          if (!(pageWidth > 0) || !(pageHeight > 0)) {
            throw new Error(`page ${index + 1} has no usable bounds`);
          }
          const rx0 = bx0 + x0 * pageWidth;
          const ry0 = by0 + y0 * pageHeight;
          const regionWidth = (x1 - x0) * pageWidth;
          const regionHeight = (y1 - y0) * pageHeight;

          let scale = dpi / 72;
          let width = Math.max(1, Math.round(regionWidth * scale));
          let height = Math.max(1, Math.round(regionHeight * scale));
          const longest = Math.max(width, height);
          if (longest > MAX_CROP_LONG_EDGE) {
            scale *= MAX_CROP_LONG_EDGE / longest;
            width = Math.max(1, Math.round(regionWidth * scale));
            height = Math.max(1, Math.round(regionHeight * scale));
          }

          const matrix = mupdf.Matrix.concat(
            mupdf.Matrix.translate(-rx0, -ry0),
            mupdf.Matrix.scale(scale, scale),
          );
          pixmap = new mupdf.Pixmap(DeviceRGB, [0, 0, width, height], false);
          // The page image may not cover the whole requested box (margins), so
          // start from a white sheet rather than uninitialised WASM memory.
          pixmap.clear(255);
          device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
          page.run(device, matrix);
          device.close();
          const png = toBytes(pixmap.asPNG());
          if (png.length === 0) throw new Error('renderer produced an empty PNG');
          return { png, width: pixmap.getWidth(), height: pixmap.getHeight() };
        } catch (err) {
          if (err instanceof RangeError) throw err;
          throw new Error(`Cannot crop page ${index + 1} region ${JSON.stringify(bbox)}: ${errorText(err)}`);
        } finally {
          destroy(device);
          destroy(pixmap);
        }
      });
    }

    /**
     * Share of one page's pixels that carry ink, in `0..1`.
     *
     * A vision model that answers a page with zero blocks is either right (the
     * page really is blank) or wrong (a scan it could not read); the pipeline
     * cannot tell the two apart from the reply alone, and treating a truly blank
     * page as a failed page makes every later run pay for it again. This method
     * supplies the missing evidence: it re-renders the page at {@link INK_DPI}
     * and counts the samples that are not paper white. A truly blank page
     * measures 0 (an empty content stream draws nothing, so the pixmap keeps the
     * white MuPDF clears it with), a page with one line of text measures a couple
     * of percent.
     *
     * The pixmap is requested as `DeviceGray`, one byte per pixel: colour is
     * irrelevant to "is there ink", and a grey target lets MuPDF expand whatever
     * the page contains into a well-defined sample. That expansion is also what
     * makes a 1-bit (black/white) image - a common plate or mask in a scanned book
     * - measure correctly: the content stream's 1-bit samples are rendered as 0
     * and 255 in the grey pixmap rather than being read back as packed bits. The
     * generic loop below then covers the one-component grey pixmap as well as the
     * RGB/RGBA shapes a different MuPDF build could hand back.
     *
     * Sampling goes through `Pixmap.getPixels()` (`Uint8ClampedArray`),
     * `getStride()` and `getNumberOfComponents()` as declared in
     * `mupdf.d.ts`; the stride is respected instead of assuming
     * `width * components`, and any alpha component is excluded so a transparent
     * sample cannot be mistaken for dark ink.
     *
     * @param index 0-based page index.
     * @returns ink share in `0..1` (`0` for a page that renders to paper).
     * @throws {RangeError} for an out-of-range page index, like every other reader.
     * @throws {Error} when the page cannot be loaded or rendered.
     */
    function pageInkRatio(index: number): number {
      return withPage(index, (page) => {
        let pixmap: mupdf.Pixmap | undefined;
        try {
          const scale = INK_DPI / 72;
          pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), DeviceGray, false);
          const width = pixmap.getWidth();
          const height = pixmap.getHeight();
          if (!(width > 0) || !(height > 0)) return 0;
          const stride = pixmap.getStride();
          const components = Math.max(1, Number(pixmap.getNumberOfComponents()) || 1);
          const alpha = Number(pixmap.getAlpha()) > 0 ? 1 : 0;
          const channels = Math.max(1, components - alpha);
          const pixels = pixmap.getPixels();
          let ink = 0;
          // Exclude the outermost 2% frame: scan edge lines and platen shadows
          // live there and can alone exceed the blank threshold on an otherwise
          // empty verso (e.g. a 1px black strip down the right edge is ~0.5% of
          // the page). Book text never sits in the outer 2%.
          const marginX = Math.floor(width * 0.02);
          const marginY = Math.floor(height * 0.02);
          const countedWidth = Math.max(1, width - marginX * 2);
          const countedHeight = Math.max(1, height - marginY * 2);
          for (let y = marginY; y < height - marginY; y += 1) {
            const row = y * stride;
            for (let x = marginX; x < width - marginX; x += 1) {
              const at = row + x * components;
              // Ink means "at least one colour channel is not paper white". With
              // the DeviceGray render that is the single sample; the loop also
              // handles the RGB(A) shape defensively.
              for (let channel = 0; channel < Math.min(3, channels); channel += 1) {
                if (pixels[at + channel] < INK_WHITE_CUTOFF) { ink += 1; break; }
              }
            }
          }
          return ink / (countedWidth * countedHeight);
        } finally {
          destroy(pixmap);
        }
      });
    }

    const handle: PdfHandle = {
      filePath,
      pageCount,
      info(): PdfMetadata {
        assertOpen();
        const box = pageBox();
        return {
          title: meta(mupdf.Document.META_INFO_TITLE),
          author: meta(mupdf.Document.META_INFO_AUTHOR),
          pageWidth: box.pageWidth,
          pageHeight: box.pageHeight,
        };
      },
      renderPage,
      pageInkRatio,
      cropRegion,
      extractPageText,
      extractPageTextDetailed,
      close(): void {
        if (closed) return;
        closed = true;
        destroy(doc);
      },
    };

    return handle;
  } catch (err) {
    closed = true;
    destroy(doc);
    throw err;
  }
}

export default openPdf;
