/**
 * EPUB 3.0 assembly for dsh-pdf2epub.
 *
 * Public API:
 *   buildEpub(book)                -> Uint8Array
 *   sanitizeXmlText(value)         -> string     (XML 1.0 code-point scrubber)
 *   validateChapterHtml(html, opt) -> {scripted}
 *
 * The archive layout is fixed:
 *
 *   mimetype                     (first entry, STORED, application/epub+zip)
 *   META-INF/container.xml       (-> OEBPS/content.opf)
 *   OEBPS/content.opf            (EPUB 3 package document, nav + ncx in manifest)
 *   OEBPS/nav.xhtml              (<nav epub:type="toc">, nested by chapter level)
 *   OEBPS/toc.ncx                (EPUB 2 navigation fallback, `<spine toc="ncx">`)
 *   OEBPS/styles/book.css        (DEFAULT_CSS or book.css)
 *   OEBPS/text/<id>.xhtml        (one XHTML5 document per chapter)
 *   OEBPS/<asset path>           (cover image + assets, bytes written verbatim)
 *
 * Reproducibility: `dcterms:modified` falls back to a fixed timestamp and every
 * zip entry gets one fixed, locally-constructed mtime, so two builds of the
 * same book (with an explicit `identifier`) are byte-identical — in any time
 * zone. Only the auto-generated `urn:uuid:` identifier is random, as required
 * by the contract. A caller that wants a *real* modification date (the pipeline
 * does) passes `book.modified` as a `Date` or an ISO 8601 string; the value is
 * kept to the second and normalised to `YYYY-MM-DDThh:mm:ssZ`.
 *
 * Hardening (see docs/review-epub.md):
 *   S1  ZIP_MTIME is built from local date parts, so it encodes the same DOS
 *       timestamp on every host and can never leave 1980..2099.
 *   S2  every XML text node / attribute value is passed through
 *       `sanitizeXmlText`; illegal code points are deleted, never escaped.
 *   M1  `chapter.html` is validated and a bad fragment throws; caller HTML is
 *       still inserted verbatim (no silent rewriting).
 *   M2  hrefs are validated, percent-encoded for the OPF and kept decoded for
 *       the zip entry name, so manifest and archive cannot disagree.
 *   M3  entry names are capped at 200 UTF-8 bytes and Windows device names are
 *       rejected with an explicit error.
 *   M4  `language` must look like a BCP-47 tag.
 *   M5  `coverImage.mediaType` must be an image type.
 *
 * Not written on purpose: META-INF/encryption.xml, META-INF/signatures.xml,
 * any DRM, and any font file (see ./css.js).
 */

import { strToU8, zipSync } from 'fflate'
import type { ZipOptions, Zippable } from 'fflate'

import { DEFAULT_CSS } from './css.js'

/* ------------------------------------------------------------------ *
 * book shape (public)
 * ------------------------------------------------------------------ */

/** One chapter of the book. */
export interface EpubChapter {
  /** Manifest-id and file-name hint; unsafe characters are folded, clashes suffixed. */
  id: string
  /** Chapter title: the nav entry and the document's `<title>`. */
  title: string
  /**
   * XHTML body fragment, inserted verbatim. The caller owns escaping; a
   * fragment with a bare `&` or active content is rejected by
   * `validateChapterHtml`, never rewritten.
   */
  html: string
  /** TOC nesting level: 1 is a top-level entry, 2 nests under the previous one. */
  level: number
}

/** A file shipped beside the chapters (figure, stylesheet, font, media). */
export interface EpubAsset {
  /** Path relative to `OEBPS/`, e.g. `images/figure-1.png`. */
  href: string
  /** Media type; inferred from the href's extension when omitted. */
  mediaType?: string
  /** Bytes, written to the archive verbatim. */
  data: Uint8Array
  /** Manifest-id hint; defaults to `asset-<n>`. */
  id?: string
}

/** The cover picture: a `properties="cover-image"` manifest item plus a cover page. */
export interface EpubCoverImage {
  /** Path relative to `OEBPS/`, e.g. `images/cover.png`. */
  href: string
  /** Media type; must be an `image/*` type. Inferred from the extension when omitted. */
  mediaType?: string
  /** Image bytes, written to the archive verbatim. */
  data: Uint8Array
}

/**
 * A whole book, as `buildEpub()` receives it: metadata, chapters and the
 * optional assets. See `docs/epub-module.md` for the documented shape.
 *
 * Only `title` and `chapters` are required; every other field has a documented
 * default. `null` is accepted wherever the key may be absent, because the
 * pipeline hands over `null` for "no cover" and for absent PDF metadata.
 */
export interface EpubBook {
  /** Book title; XML 1.0 illegal code points are removed. */
  title: string
  /** BCP-47 language tag (`zh-CN`, `en`, `zh-Hant`); defaults to `zh-CN`. */
  language?: string
  /** Author, written as `dc:creator` when a readable value remains. */
  author?: string | null
  /** Publisher, written as `dc:publisher` when a readable value remains. */
  publisher?: string | null
  /** `dc:identifier`; a bare UUID is prefixed with `urn:uuid:`, absent is generated. */
  identifier?: string | null
  /** `dcterms:modified`: a `Date` or `YYYY-MM-DDThh:mm:ssZ`; defaults to 1970. */
  modified?: string | Date | null
  /** Chapters in spine order; at least one is required. */
  chapters: EpubChapter[]
  /** Extra files shipped with the book. */
  assets?: EpubAsset[] | null
  /** Cover picture; without one no cover page and no cover entry are written. */
  coverImage?: EpubCoverImage | null
  /** Stylesheet written to `OEBPS/styles/book.css`; defaults to `DEFAULT_CSS`. */
  css?: string
  /** Accept `<script>`, inline handlers and `javascript:` URLs in chapter html. */
  allowScripts?: boolean
}

/**
 * The object `buildEpub()` takes — the book itself, including the build-time
 * switches (`css`, `allowScripts`). There is no second options argument, so
 * this name is for callers that assemble a build request as one value.
 */
export type EpubBuildOptions = EpubBook

/** Options of {@link validateChapterHtml}. */
export interface ValidateChapterHtmlOptions {
  /**
   * Accept active content instead of throwing; the returned `scripted` flag is
   * then used to add `properties="scripted"` to the manifest item.
   */
  allowScripts?: boolean
  /** Names the fragment in error messages; defaults to `chapter.html`. */
  label?: string
}

/** Value of the uncompressed `mimetype` entry. */
export const EPUB_MIMETYPE: string = 'application/epub+zip'
/**
 * Fallback for `dcterms:modified` when `book.modified` is absent.
 *
 * The fixed epoch, not the wall clock: a build with an explicit `identifier` is
 * byte-reproducible only if every metadata field is, and a caller that wants the
 * real date (the EPUB pipeline passes the source file's mtime) supplies it. The
 * OPF therefore never claims the book was modified in 1970 *unless* the caller
 * asked for no date at all.
 */
export const DEFAULT_MODIFIED: string = '1970-01-01T00:00:00Z'
/** Fallback language when the caller omits it (Chinese-first module). */
export const DEFAULT_LANGUAGE: string = 'zh-CN'
/** Longest zip entry name accepted, in UTF-8 bytes. */
export const MAX_ENTRY_NAME_BYTES: number = 200

/**
 * Fixed DOS-representable mtime for every entry (zip cannot store pre-1980).
 *
 * Built from LOCAL date parts on purpose. fflate encodes the DOS timestamp
 * through the local getters (`getFullYear()`, `getMonth()`, ...) and throws
 * "date not in range 1980-2099" when the local year falls outside 1980..2099:
 *
 *   - `new Date('1980-01-01T00:00:00Z')` is still 1979-12-31 on locally in
 *     every negative-offset zone (the whole Americas), so `buildEpub` threw on
 *     those hosts for every book (review S1);
 *   - `new Date(2000, 0, 1, 0, 0, 0)` reads 2000-01-01T00:00:00 locally in
 *     *every* zone, because the components are local ones, so the DOS fields —
 *     and with them the archive bytes — are identical everywhere as well.
 *
 * 2000 sits 20 years away from both ends of the DOS range, far enough that no
 * UTC offset (or historical local-mean-time offset) can push the local year
 * out of bounds.
 */
export const ZIP_MTIME: Date = createZipMtime()

const OEBPS = 'OEBPS'
const XHTML_TYPE = 'application/xhtml+xml'
const CSS_TYPE = 'text/css'
/**
 * Media type of the EPUB 2 navigation document.
 *
 * `toc.ncx` is not written for EPUB 3 readers — they use `nav.xhtml` and ignore
 * it. It is written for the EPUB 2-era importers that read ONLY the NCX, and
 * that otherwise have to synthesise a chapter list from headings or anchors;
 * when they do that from a chapter that has note anchors, every note can become
 * a "chapter" of its own (see `notes/ts-port/weread-footnotes.md`, H2).
 */
const NCX_TYPE = 'application/x-dtbncx+xml'
/** Namespace of the NCX 2005-1 document. */
const NCX_NS = 'http://www.daisy.org/z3986/2005/ncx/'
const TEXT_DIR = `${OEBPS}/text/`
const STYLESHEET_HREF = 'styles/book.css'
const XHTML_STYLESHEET_HREF = '../styles/book.css'

const XML_DECL = '<?xml version="1.0" encoding="utf-8"?>'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const EPUB_NS = 'http://www.idpf.org/2007/ops'
const OPF_NS = 'http://www.idpf.org/2007/opf'
const DC_NS = 'http://purl.org/dc/elements/1.1/'

/* ------------------------------------------------------------------ *
 * XML 1.0 character classes
 * ------------------------------------------------------------------ */

// XML 1.0 §2.2:  Char ::= #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD]
//                       | [#x10000-#x10FFFF]
// Everything else — the C0 controls except tab/LF/CR, U+FFFE/U+FFFF and lone
// surrogates — cannot appear in a document at all, not even as a character
// reference, so it has to be deleted before serialization (review S2).
const XML_ILLEGAL_BMP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/
const XML_ILLEGAL_BMP_ALL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
// A valid surrogate pair matches as a pair; a stray surrogate matches alone.
const XML_SURROGATE_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g

const BCP47_RE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2}|-\d{3})?$/
const WINDOWS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i
const HREF_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const HREF_CONTROL_RE = /[\u0000-\u001F\u007F]/
// Chapter fragments: active content and bare ampersands (review M1).
const ACTIVE_TAG_RE = /<\s*(script|iframe|object|embed)\b/i
const INLINE_HANDLER_RE = /[\s"'/]on[a-z0-9_-]+\s*=/i
const SCRIPT_URL_RE = /(?:href|src)\s*=\s*["']?\s*javascript:/i
// Attribute checks are scoped to element tags: prose that merely *mentions*
// `onload =` inside a paragraph is text, not an inline handler.
const TAG_SCAN_RE = /<[^>]*>/g
// A character reference (or a predefined entity) matches as a whole; a bare "&"
// matches alone, and so does an entity XML does not predefine (`&nbsp;`), which
// an XHTML content document cannot resolve without a DTD.
const AMP_SCAN_RE = /&(?:(?:amp|lt|gt|quot|apos)|#(?:[0-9]+|x[0-9A-Fa-f]+));|&/g
const NAMED_ENTITY_RE = /^&([A-Za-z][A-Za-z0-9._-]*);/

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EPUB_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

const MEDIA_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.css', 'text/css'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.mp4', 'video/mp4'],
])

/* ------------------------------------------------------------------ *
 * internal shapes
 * ------------------------------------------------------------------ */

/** A book after validation: every default applied, every text node cleaned. */
interface NormalizedBook {
  title: string
  language: string
  author: string | null
  publisher: string | null
  identifier: string
  modified: string
  allowScripts: boolean
  css: string
  chapters: NormalizedChapter[]
  assets: NormalizedAsset[]
  cover: NormalizedCover | null
}

/** One validated chapter, before a manifest id and a file name are claimed. */
interface NormalizedChapter {
  /** Position in `book.chapters`, used for error labels and fallback ids. */
  index: number
  /** Error-message label (`book.chapters[<index>]`); carried for diagnostics. */
  key: string
  /** Folder/manifest id hint, already the fallback when `id` was absent. */
  idHint: string
  title: string
  html: string
  scripted: boolean
  level: number
}

/** One validated asset: zip entry name plus the percent-encoded href. */
interface NormalizedAsset {
  index: number
  idHint: string
  /** Zip entry name, decoded (relative to `OEBPS/`). */
  entry: string
  /** Manifest href, percent-encoded. */
  href: string
  mediaType: string
  data: Uint8Array
}

/** The validated cover picture. */
interface NormalizedCover {
  entry: string
  href: string
  mediaType: string
  data: Uint8Array
}

/** A chapter whose zip path is reserved; the manifest id is claimed later. */
interface ChapterDraft {
  chapter: NormalizedChapter
  path: string
  href: string
  title: string
  level: number
  scripted: boolean
}

/** A chapter plus the manifest id claimed for it. */
interface ChapterPlan extends ChapterDraft {
  /** Manifest id, claimed after the cover items. */
  id: string
}

/** Fields every cover plan shares. */
interface CoverImageBase {
  entry: string
  href: string
  mediaType: string
  data: Uint8Array
  /** Zip entry name (`OEBPS/<entry>`); written only for a dedicated cover. */
  path: string
}

/** A cover image that is not listed in `assets`: it owns its manifest id. */
interface DedicatedCoverImage extends CoverImageBase {
  sharedAsset: false
  id: string
}

/** A cover image that is also an asset: the asset item owns the manifest id. */
interface SharedCoverImage extends CoverImageBase {
  sharedAsset: true
  /** Filled in once the asset plan exists. */
  id: string | null
}

type CoverImagePlan = DedicatedCoverImage | SharedCoverImage

/** The generated cover page document. */
interface CoverPagePlan {
  id: string
  path: string
  href: string
}

/** One asset as the manifest and the archive writer need it. */
interface AssetItem {
  id: string
  href: string
  mediaType: string
  data: Uint8Array
  /** Zip entry name (`OEBPS/<entry>`). */
  path: string
  /** `cover-image` when this asset is also the book's cover image. */
  properties: string
  isCover: boolean
}

/** One manifest item as the OPF writer needs it. */
interface ManifestItem {
  id: string
  href: string
  mediaType: string
  /** `nav`, `cover-image`, `scripted` or the empty string. */
  properties: string
}

/** One spine `itemref`. */
interface SpineRef {
  idref: string
}

/** One TOC node; `children` nests by chapter level. */
interface TocNode {
  href: string
  title: string
  level: number
  children: TocNode[]
}

/** Where the tag-level active-content check matched. */
interface ActiveAttribute {
  kind: 'handler' | 'url'
  index: number
}

/* ------------------------------------------------------------------ *
 * public entry point
 * ------------------------------------------------------------------ */

/**
 * Assemble a complete EPUB 3 archive in memory.
 *
 * `book` is validated before anything is written: a missing title, an empty
 * chapter list, a bad href or a non-image cover throws. See
 * `docs/epub-module.md` for the full shape.
 *
 * Returns the zip bytes.
 */
export function buildEpub(book: EpubBook): Uint8Array {
  const model = normalizeBook(book)

  // Paths that are always generated; assets may not shadow them.
  const reserved = new Set([
    'mimetype',
    'META-INF/container.xml',
    `${OEBPS}/content.opf`,
    `${OEBPS}/nav.xhtml`,
    `${OEBPS}/toc.ncx`,
    `${OEBPS}/${STYLESHEET_HREF}`,
  ])
  const usedIds = new Set(['nav', 'style', 'ncx'])

  // --- chapters: manifest id + text/<stem>.xhtml (verbatim id when safe) ---
  // Ids are claimed after the cover items so that cover-page / cover-image stay
  // stable instead of being bumped by a chapter that happens to want them.
  const chapterDrafts = model.chapters.map((chapter): ChapterDraft => {
    const stem = safeFileStem(chapter.idHint, `chapter-${chapter.index + 1}`)
    const path = claimPath(reserved, `${TEXT_DIR}${stem}.xhtml`)
    assertEntryName(path, `book.chapters[${chapter.index}].id`)
    return {
      chapter,
      path,
      href: path.slice(OEBPS.length + 1),
      title: chapter.title,
      level: chapter.level,
      scripted: chapter.scripted,
    }
  })

  // --- cover image (reuses an asset with the same href, if any) ---
  const cover = model.cover
  const coverSource = cover !== null
    ? model.assets.find((asset) => asset.entry === cover.entry) ?? cover
    : null
  let coverImage: CoverImagePlan | null = null

  if (coverSource !== null) {
    const sharedAsset = coverSource !== cover
    // M5: a `cover-image` manifest item must be an image. The shared-asset
    // branch takes its media type from the asset list, so check it there too.
    if (sharedAsset && !isImageMediaType(coverSource.mediaType)) {
      throw new Error(
        `[pdf2epub/epub] book.coverImage.href "${coverSource.href}" is also listed in book.assets `
          + `with the non-image media type "${coverSource.mediaType}"`,
      )
    }
    const path = `${OEBPS}/${coverSource.entry}`
    if (sharedAsset) {
      coverImage = {
        // filled in once the asset plan exists
        id: null,
        entry: coverSource.entry,
        href: coverSource.href,
        mediaType: coverSource.mediaType,
        data: coverSource.data,
        sharedAsset: true,
        path,
      }
    } else {
      if (reserved.has(path)) {
        throw new Error(
          `[pdf2epub/epub] coverImage.href collides with a generated file: ${coverSource.href}`,
        )
      }
      reserved.add(path)
      coverImage = {
        id: claimId(usedIds, 'cover-image'),
        entry: coverSource.entry,
        href: coverSource.href,
        mediaType: coverSource.mediaType,
        data: coverSource.data,
        sharedAsset: false,
        path,
      }
    }
  }

  // --- optional dedicated cover page ---
  let coverPage: CoverPagePlan | null = null
  if (coverImage !== null) {
    const path = claimPath(reserved, `${TEXT_DIR}cover.xhtml`)
    coverPage = {
      id: claimId(usedIds, 'cover-page'),
      path,
      href: path.slice(OEBPS.length + 1),
    }
  }

  // --- chapter manifest ids ---
  const chapterPlans: ChapterPlan[] = chapterDrafts.map((draft) => ({
    ...draft,
    id: claimId(
      usedIds,
      safeXmlId(draft.chapter.idHint, `chapter-${draft.chapter.index + 1}`),
    ),
  }))

  // --- assets ---
  const assetItems = model.assets.map((asset): AssetItem => {
    const path = `${OEBPS}/${asset.entry}`
    if (reserved.has(path)) {
      throw new Error(
        `[pdf2epub/epub] asset href collides with another generated file: ${asset.href}`,
      )
    }
    reserved.add(path)
    const isCover = coverImage !== null && coverImage.sharedAsset && asset.entry === coverImage.entry
    const item: AssetItem = {
      id: isCover
        ? claimId(usedIds, 'cover-image')
        : claimId(usedIds, safeXmlId(asset.idHint, `asset-${asset.index + 1}`)),
      href: asset.href,
      mediaType: asset.mediaType,
      data: asset.data,
      path,
      properties: isCover ? 'cover-image' : '',
      isCover,
    }
    if (isCover && coverImage !== null) coverImage.id = item.id
    return item
  })

  // --- manifest / spine ---
  // The NCX is listed but never in the spine: EPUB 3 readers ignore it, EPUB 2
  // ones find their navigation through `<spine toc="ncx">`.
  const manifest: ManifestItem[] = [
    { id: 'nav', href: 'nav.xhtml', mediaType: XHTML_TYPE, properties: 'nav' },
    { id: 'ncx', href: 'toc.ncx', mediaType: NCX_TYPE, properties: '' },
    { id: 'style', href: STYLESHEET_HREF, mediaType: CSS_TYPE, properties: '' },
  ]

  if (coverImage !== null && !coverImage.sharedAsset) {
    manifest.push({
      id: coverImage.id,
      href: coverImage.href,
      mediaType: coverImage.mediaType,
      properties: 'cover-image',
    })
  }
  if (coverPage !== null) {
    manifest.push({
      id: coverPage.id,
      href: coverPage.href,
      mediaType: XHTML_TYPE,
      properties: '',
    })
  }
  for (const plan of chapterPlans) {
    // EPUB 3.3 requires scripted documents to say so in the manifest.
    manifest.push({
      id: plan.id,
      href: plan.href,
      mediaType: XHTML_TYPE,
      properties: plan.scripted ? 'scripted' : '',
    })
  }
  for (const asset of assetItems) {
    manifest.push({
      id: asset.id,
      href: asset.href,
      mediaType: asset.mediaType,
      properties: asset.properties,
    })
  }

  const spine: SpineRef[] = []
  if (coverPage !== null) spine.push({ idref: coverPage.id })
  for (const plan of chapterPlans) spine.push({ idref: plan.id })

  // --- documents ---
  const tocTree = buildTocTree(chapterPlans)
  const containerXml = buildContainerXml()
  const contentOpf = buildContentOpf(model, manifest, spine)
  const navXhtml = buildNavXhtml(model, tocTree)
  const tocNcx = buildTocNcx(model, tocTree)

  // --- zip: insertion order is write order, mimetype must come first ---
  const entries: Zippable = {}
  const written = new Set<string>()

  // OCF requires `mimetype` to be the first entry and STORED, hence `level: 0`;
  // the tuple is annotated because this is the only entry that carries options.
  const mimetypeEntry: [Uint8Array, ZipOptions] = [strToU8(EPUB_MIMETYPE), { level: 0 }]
  entries.mimetype = mimetypeEntry
  written.add('mimetype')

  const write = (path: string, bytes: Uint8Array): void => {
    if (written.has(path)) {
      throw new Error(`[pdf2epub/epub] duplicate zip entry: ${path}`)
    }
    if (path.startsWith('/')) {
      throw new Error(`[pdf2epub/epub] zip entry must not be absolute: ${path}`)
    }
    assertEntryName(path, 'buildEpub')
    written.add(path)
    entries[path] = bytes
  }

  write('META-INF/container.xml', strToU8(containerXml))
  write(`${OEBPS}/content.opf`, strToU8(contentOpf))
  write(`${OEBPS}/nav.xhtml`, strToU8(navXhtml))
  write(`${OEBPS}/toc.ncx`, strToU8(tocNcx))
  write(`${OEBPS}/${STYLESHEET_HREF}`, strToU8(model.css))

  if (coverPage !== null && coverImage !== null) {
    write(coverPage.path, strToU8(buildCoverXhtml(model, coverImage)))
  }

  for (const plan of chapterPlans) {
    write(plan.path, strToU8(buildChapterXhtml(model, plan.chapter)))
  }

  if (coverImage !== null && !coverImage.sharedAsset) {
    write(coverImage.path, coverImage.data)
  }
  for (const asset of assetItems) write(asset.path, asset.data)

  return zipSync(entries, { level: 6, mtime: ZIP_MTIME })
}

/* ------------------------------------------------------------------ *
 * XML sanitizing + chapter fragment validation
 * ------------------------------------------------------------------ */

/** `U+0000` style label for a single character. */
function describeCodePoint(char: string): string {
  // `char` is always exactly one code point here (a regexp match); the fallback
  // only exists so the compiler sees a number.
  const code = char.codePointAt(0) ?? 0
  return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
}

/** First XML-1.0-illegal code point in `text`, or null. */
function findIllegalXmlChar(text: string): string | null {
  const bmp = XML_ILLEGAL_BMP_RE.exec(text)
  if (bmp !== null) return bmp[0]
  for (const match of text.matchAll(XML_SURROGATE_RE)) {
    if (match[0].length === 1) return match[0]
  }
  return null
}

/**
 * Delete the code points XML 1.0 forbids (review S2).
 *
 * Deleted, not replaced: `?` or U+FFFD would silently change a book title, and
 * a control character carries no reading value anyway. Exported so the
 * pipeline can clean inputs (PDF metadata, model replies) with the same rules.
 *
 * `value` may be anything: non-strings are stringified and `null` / `undefined`
 * become the empty string, exactly as documented for the JS original.
 *
 * Returns `value` without XML 1.0 illegal code points.
 */
export function sanitizeXmlText(value: unknown): string {
  const text = String(value ?? '')
  if (text === '') return ''
  return text
    .replace(XML_SURROGATE_RE, (match) => (match.length === 2 ? match : ''))
    .replace(XML_ILLEGAL_BMP_ALL_RE, '')
}

/**
 * Validate a caller-supplied XHTML body fragment (review M1).
 *
 * This is a fail-fast check, never a sanitizer: a bad fragment throws instead
 * of being silently rewritten. It rejects what would either break the XML
 * document or become live active content inside the EPUB:
 *
 *   - XML 1.0 illegal code points (the .xhtml would be unparseable);
 *   - a bare `&`, or a named entity XML does not predefine (`&nbsp;`): neither
 *     is resolvable in an XHTML content document, which is XML, not HTML;
 *   - `<script>`, `<iframe>`, `<object>`, `<embed>` and inline `on*=` handlers;
 *   - `javascript:` URLs in `href`/`src`.
 *
 * Attribute checks are scoped to element tags, so prose that merely mentions
 * `onclick =` stays legal (it is text, not a handler).
 *
 * It does NOT check tag balance or nesting: doing that reliably needs a real
 * parser, and a regexp pretending to would reject valid fragments. The caller
 * that generates the markup still owns its well-formedness (see
 * src/model/assemble.js, which escapes every text node).
 *
 * `options.allowScripts: true` accepts active content; the returned `scripted`
 * flag is then used to add `properties="scripted"` to the manifest item.
 *
 * Returns whether the fragment carries active content.
 */
export function validateChapterHtml(
  html: string,
  options: ValidateChapterHtmlOptions = {},
): { scripted: boolean } {
  const label = options.label ?? 'chapter.html'
  const allowScripts = options.allowScripts === true
  const text = typeof html === 'string' ? html : ''

  const illegal = findIllegalXmlChar(text)
  if (illegal !== null) {
    throw new Error(
      `[pdf2epub/epub] ${label} contains ${describeCodePoint(illegal)}, which XML 1.0 forbids; `
        + 'remove it before calling buildEpub (it cannot be represented, not even as an entity)',
    )
  }

  for (const match of text.matchAll(AMP_SCAN_RE)) {
    if (match[0].length > 1) continue // a well-formed reference
    const named = NAMED_ENTITY_RE.exec(text.slice(match.index, match.index + 40))
    if (named !== null) {
      throw new Error(
        `[pdf2epub/epub] ${label} uses ${JSON.stringify(`&${named[1]};`)} at offset ${match.index}, which XML does `
          + 'not predefine: an XHTML content document is XML, so only &amp; &lt; &gt; &quot; &apos; and numeric '
          + 'character references survive a strict parse (use e.g. "&#160;" for a non-breaking space)',
      )
    }
    throw new Error(
      `[pdf2epub/epub] ${label} has a bare "&" at offset ${match.index}: `
        + 'write "&amp;" for a literal ampersand, the fragment must be well-formed XML',
    )
  }

  const tag = ACTIVE_TAG_RE.exec(text)
  const active = findActiveAttribute(text)
  const scripted = tag !== null || active !== null

  if (scripted && !allowScripts) {
    if (tag !== null) {
      throw new Error(
        `[pdf2epub/epub] ${label} embeds <${tag[1].toLowerCase()}> at offset ${tag.index}, which EPUB treats `
          + 'as scripted content; pass allowScripts: true if the reader is meant to run scripts',
      )
    }
    // `scripted` is exactly `tag !== null || active !== null`, so with no tag
    // left it must have been the attribute case.
    if (active !== null) {
      if (active.kind === 'handler') {
        throw new Error(
          `[pdf2epub/epub] ${label} uses an inline event handler at offset ${active.index} `
            + '(<tag on...="...">), which is scripted content; pass allowScripts: true if this is intended',
        )
      }
      throw new Error(
        `[pdf2epub/epub] ${label} points at a javascript: URL at offset ${active.index}; `
          + 'pass allowScripts: true if this is intended',
      )
    }
  }

  return { scripted }
}

/* ------------------------------------------------------------------ *
 * input validation
 * ------------------------------------------------------------------ */

/**
 * Attribute-level active content inside element tags (review M1).
 *
 * Scoped per tag on purpose: a chapter that *talks about* `onclick = 3` inside
 * a paragraph carries ordinary text, not a handler. A tag's own attributes are
 * what the reader would execute.
 */
function findActiveAttribute(text: string): ActiveAttribute | null {
  for (const tag of text.matchAll(TAG_SCAN_RE)) {
    const handler = INLINE_HANDLER_RE.exec(tag[0])
    if (handler !== null) return { kind: 'handler', index: tag.index + handler.index }
    const url = SCRIPT_URL_RE.exec(tag[0])
    if (url !== null) return { kind: 'url', index: tag.index + url.index }
  }
  return null
}

function normalizeBook(input: unknown): NormalizedBook {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('[pdf2epub/epub] buildEpub(book): book must be an object')
  }

  const book = input as Record<string, unknown>
  const allowScripts = book.allowScripts === true
  const title = requireCleanText(book.title, 'book.title')
  const language = normalizeLanguage(book.language)
  const css = typeof book.css === 'string' && book.css.trim() ? book.css : DEFAULT_CSS

  return {
    title,
    language,
    author: optionalCleanText(book.author),
    publisher: optionalCleanText(book.publisher),
    identifier: normalizeIdentifier(book.identifier),
    modified: normalizeModified(book.modified),
    allowScripts,
    css,
    chapters: normalizeChapters(book.chapters, allowScripts),
    assets: normalizeAssets(book.assets),
    cover: normalizeCover(book.coverImage),
  }
}

function requireText(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    throw new TypeError(`[pdf2epub/epub] ${label} must be a non-empty string`)
  }
  return text
}

/** Required text, with XML 1.0 illegal code points removed (review S2). */
function requireCleanText(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`[pdf2epub/epub] ${label} must be a non-empty string`)
  }
  return requireText(sanitizeXmlText(value), label)
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

/** Optional text, cleaned and re-trimmed; null when nothing readable is left. */
function optionalCleanText(value: unknown): string | null {
  const text = optionalText(value)
  if (text === null) return null
  const cleaned = sanitizeXmlText(text).trim()
  return cleaned ? cleaned : null
}

/**
 * `language` must be a BCP-47 tag (review M4): `dc:language` and `xml:lang` are
 * both checked by epubcheck, and `zh_CN` / `Chinese` pass every reader silently
 * while being invalid. No fallback: a wrong tag is the caller's bug.
 */
function normalizeLanguage(value: unknown): string {
  const text = optionalCleanText(value)
  if (text === null) return DEFAULT_LANGUAGE
  if (!BCP47_RE.test(text)) {
    throw new TypeError(
      `[pdf2epub/epub] book.language must be a BCP-47 language tag such as "zh-CN", "en" or `
        + `"zh-Hant" (got "${text}")`,
    )
  }
  return text
}

function normalizeIdentifier(value: unknown): string {
  const text = optionalCleanText(value)
  if (!text) return `urn:uuid:${randomUuid()}`
  return UUID_RE.test(text) ? `urn:uuid:${text}` : text
}

function normalizeModified(value: unknown): string {
  if (value == null || value === '') return DEFAULT_MODIFIED
  if (typeof value === 'string') {
    const text = value.trim()
    if (EPUB_DATE_RE.test(text)) return text
  }
  const date = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(
      '[pdf2epub/epub] book.modified must be a Date or a "YYYY-MM-DDThh:mm:ssZ" string',
    )
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function normalizeChapters(list: unknown, allowScripts: boolean): NormalizedChapter[] {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError('[pdf2epub/epub] book.chapters must be a non-empty array')
  }
  const entries: unknown[] = list
  return entries.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new TypeError(`[pdf2epub/epub] book.chapters[${index}] must be an object`)
    }
    const chapter = raw as Record<string, unknown>
    const title = requireCleanText(chapter.title, `book.chapters[${index}].title`)
    const number = Number(chapter.level)
    const html = typeof chapter.html === 'string' ? chapter.html : ''
    const { scripted } = validateChapterHtml(html, {
      allowScripts,
      label: `book.chapters[${index}].html`,
    })
    return {
      index,
      key: `book.chapters[${index}]`,
      idHint: optionalText(chapter.id) ?? `chapter-${index + 1}`,
      title,
      html,
      scripted,
      level: Number.isFinite(number) ? Math.max(1, Math.trunc(number)) : 1,
    }
  })
}

/**
 * Assets are validated, then de-duplicated by zip entry name (review M2):
 * byte-identical duplicates collapse to one item, and two different payloads
 * claiming the same href are an explicit error instead of a misleading
 * "collides with a generated file".
 */
function normalizeAssets(list: unknown): NormalizedAsset[] {
  if (list == null) return []
  if (!Array.isArray(list)) {
    throw new TypeError('[pdf2epub/epub] book.assets must be an array')
  }
  const entries: unknown[] = list
  const assets: NormalizedAsset[] = []
  const seen = new Map<string, { mediaType: string; data: Uint8Array }>()

  entries.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new TypeError(`[pdf2epub/epub] book.assets[${index}] must be an object`)
    }
    const asset = raw as Record<string, unknown>
    const { entry, href } = normalizeHref(asset.href, `book.assets[${index}].href`)
    const mediaType = resolveMediaType(asset.mediaType, entry, `book.assets[${index}].mediaType`)
    const data = toBytes(asset.data, `book.assets[${index}].data`)

    const prior = seen.get(entry)
    if (prior !== undefined) {
      if (prior.mediaType === mediaType && sameBytes(prior.data, data)) return // exact duplicate
      throw new Error(
        `[pdf2epub/epub] book.assets[${index}].href repeats "${entry}" from an earlier asset with `
          + 'different content or media type; use one entry per href',
      )
    }
    seen.set(entry, { mediaType, data })
    assets.push({
      index,
      idHint: optionalText(asset.id) ?? `asset-${index + 1}`,
      entry,
      href,
      mediaType,
      data,
    })
  })

  return assets
}

function normalizeCover(raw: unknown): NormalizedCover | null {
  if (raw == null) return null
  if (typeof raw !== 'object') {
    throw new TypeError('[pdf2epub/epub] book.coverImage must be an object')
  }
  const cover = raw as Record<string, unknown>
  const { entry, href } = normalizeHref(cover.href, 'book.coverImage.href')
  const mediaType = resolveMediaType(cover.mediaType, entry, 'book.coverImage.mediaType')
  // M5: `properties="cover-image"` is defined for images only (EPUB 3.3 D.6.1).
  if (!isImageMediaType(mediaType)) {
    throw new TypeError(
      `[pdf2epub/epub] book.coverImage.mediaType must be an image media type such as "image/png" `
        + `(got "${mediaType}")`,
    )
  }
  return { entry, href, mediaType, data: toBytes(cover.data, 'book.coverImage.data') }
}

/**
 * Validate an EPUB-internal href and return its two representations:
 *
 *   entry - the zip entry name (decoded, UTF-8), used for the archive;
 *   href  - the percent-encoded relative URL, used in the OPF and in XHTML.
 *
 * OCF says the href is a URL and the container entry is its decoded path, so
 * encoding the href is what keeps `manifest href` and `zip entry` referring to
 * the same file — the review's `images/a#b.png` and `images/封面.png` cases.
 */
function normalizeHref(value: unknown, label: string): { entry: string; href: string } {
  const text = requireText(value, label).replace(/\\/g, '/')
  if (text.startsWith('/') || HREF_SCHEME_RE.test(text)) {
    throw new Error(
      `[pdf2epub/epub] ${label} must be relative to OEBPS (got "${text}")`,
    )
  }
  if (HREF_CONTROL_RE.test(text)) {
    throw new Error(
      `[pdf2epub/epub] ${label} must not contain control characters (got "${clip(text)}")`,
    )
  }
  if (text.includes('#') || text.includes('?')) {
    throw new Error(
      `[pdf2epub/epub] ${label} must not contain "#" or "?" (a manifest href is a plain relative `
        + `path, so it would be read as a fragment/query, got "${text}")`,
    )
  }

  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment.includes('..')) {
      throw new Error(
        `[pdf2epub/epub] ${label} must stay inside OEBPS and must not contain ".." (got "${text}")`,
      )
    }
    segments.push(segment)
  }
  if (segments.length === 0) {
    throw new Error(`[pdf2epub/epub] ${label} must name a file inside OEBPS`)
  }

  const entry = segments.join('/')
  assertEntryName(`${OEBPS}/${entry}`, label)
  const href = segments.map((segment) => encodeURIComponent(segment)).join('/')
  return { entry, href }
}

function resolveMediaType(mediaType: unknown, entryName: string, label: string): string {
  const text = optionalText(mediaType)
  if (text) return text
  const dot = entryName.lastIndexOf('.')
  const guess = dot >= 0 ? MEDIA_BY_EXT.get(entryName.slice(dot).toLowerCase()) : undefined
  if (guess) return guess
  throw new TypeError(`[pdf2epub/epub] ${label} is required for "${entryName}"`)
}

function isImageMediaType(mediaType: string): boolean {
  return /^image\/[a-z0-9.+-]+$/i.test(mediaType)
}

function toBytes(value: unknown, label: string): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new TypeError(`[pdf2epub/epub] ${label} must be a Uint8Array`)
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false
  return true
}

/* ------------------------------------------------------------------ *
 * identifiers, paths
 * ------------------------------------------------------------------ */

function safeXmlId(value: unknown, fallback: string): string {
  let id = String(value ?? '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
  if (!id) id = fallback
  if (!/^[A-Za-z_]/.test(id)) id = `x-${id}`
  return id
}

function safeFileStem(value: unknown, fallback: string): string {
  let stem = String(value ?? '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
  if (!stem) stem = fallback
  if (!/^[A-Za-z0-9_]/.test(stem)) stem = `f-${stem}`
  return stem
}

/**
 * Reject entry names the target platforms cannot unpack (review M3): names
 * longer than 200 UTF-8 bytes break `NAME_MAX`-limited unpackers on extract,
 * and a Windows device name (CON, NUL, COM1, ...) cannot be created at all.
 */
function assertEntryName(name: string, label: string): void {
  const bytes = strToU8(name).length
  if (bytes > MAX_ENTRY_NAME_BYTES) {
    throw new Error(
      `[pdf2epub/epub] ${label}: zip entry name is ${bytes} bytes, above the `
        + `${MAX_ENTRY_NAME_BYTES}-byte limit (${clip(name)})`,
    )
  }
  for (const segment of name.split('/')) {
    if (WINDOWS_DEVICE_RE.test(segment)) {
      throw new Error(
        `[pdf2epub/epub] ${label}: zip entry name uses the Windows reserved device name `
          + `"${segment}", which cannot be unpacked on Windows (${clip(name)})`,
      )
    }
  }
}

function clip(text: string, limit = 80): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function claimId(used: Set<string>, candidate: string): string {
  let id = candidate
  let suffix = 2
  while (used.has(id)) {
    id = `${candidate}-${suffix}`
    suffix += 1
  }
  used.add(id)
  return id
}

/** Reserve `candidate`, or `stem-2.ext` / `stem-3.ext` ... when already taken. */
function claimPath(reserved: Set<string>, candidate: string): string {
  const slash = candidate.lastIndexOf('/')
  const dot = candidate.lastIndexOf('.')
  const hasExt = dot > slash
  const dir = candidate.slice(0, slash + 1)
  const ext = hasExt ? candidate.slice(dot) : ''
  const stem = candidate.slice(dir.length, hasExt ? dot : candidate.length)

  let path = candidate
  let suffix = 2
  while (reserved.has(path)) {
    path = `${dir}${stem}-${suffix}${ext}`
    suffix += 1
  }
  reserved.add(path)
  return path
}

function createZipMtime(): Date {
  const mtime = new Date(2000, 0, 1, 0, 0, 0)
  // Belt and braces: a zone that skipped 2000-01-01T00:00 (there is none) can
  // only shift the hour, never the year, but never hand fflate a date its DOS
  // encoder rejects.
  const year = mtime.getFullYear()
  if (year < 1980 || year > 2099) return new Date(2000, 5, 15, 12, 0, 0)
  return mtime
}

function randomUuid(): string {
  const webCrypto = globalThis.crypto
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/* ------------------------------------------------------------------ *
 * documents
 * ------------------------------------------------------------------ */

/**
 * Escape text for an XML text node or attribute value.
 *
 * Illegal code points are removed *first* and only then are the five XML
 * entities applied, so a control character can never reach the document (review
 * S2) and an already-escaped `&amp;` still round-trips exactly once.
 */
function escapeXml(value: string): string {
  return sanitizeXmlText(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function buildContainerXml(): string {
  return [
    XML_DECL,
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '  <rootfiles>',
    `    <rootfile full-path="${OEBPS}/content.opf" media-type="application/oebps-package+xml" />`,
    '  </rootfiles>',
    '</container>',
    '',
  ].join('\n')
}

function buildContentOpf(model: NormalizedBook, manifest: ManifestItem[], spine: SpineRef[]): string {
  const lines: string[] = [
    XML_DECL,
    `<package xmlns="${OPF_NS}" version="3.0" unique-identifier="pub-id" xml:lang="${escapeXml(model.language)}">`,
    `  <metadata xmlns:dc="${DC_NS}">`,
    `    <dc:identifier id="pub-id">${escapeXml(model.identifier)}</dc:identifier>`,
    `    <dc:title>${escapeXml(model.title)}</dc:title>`,
    `    <dc:language>${escapeXml(model.language)}</dc:language>`,
  ]
  if (model.author) lines.push(`    <dc:creator>${escapeXml(model.author)}</dc:creator>`)
  if (model.publisher) {
    lines.push(`    <dc:publisher>${escapeXml(model.publisher)}</dc:publisher>`)
  }
  lines.push(`    <meta property="dcterms:modified">${model.modified}</meta>`)
  lines.push('  </metadata>', '  <manifest>')

  for (const item of manifest) {
    const properties = item.properties
      ? ` properties="${escapeXml(item.properties)}"`
      : ''
    lines.push(
      `    <item id="${escapeXml(item.id)}" href="${escapeXml(item.href)}" media-type="${escapeXml(item.mediaType)}"${properties} />`,
    )
  }

  // `toc="ncx"` is what an EPUB 2-era reader follows; EPUB 3 ignores it and uses
  // the manifest `nav` document instead.
  lines.push('  </manifest>', '  <spine toc="ncx">')
  for (const ref of spine) lines.push(`    <itemref idref="${escapeXml(ref.idref)}" />`)
  lines.push('  </spine>', '</package>', '')
  return lines.join('\n')
}

function buildTocTree(chapterPlans: ChapterPlan[]): TocNode[] {
  const roots: TocNode[] = []
  const stack: TocNode[] = []

  for (const plan of chapterPlans) {
    const node: TocNode = { href: plan.href, title: plan.title, level: plan.level, children: [] }
    while (stack.length > 0 && stack[stack.length - 1].level >= node.level) stack.pop()
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node)
    } else {
      roots.push(node)
    }
    stack.push(node)
  }
  return roots
}

function renderToc(nodes: TocNode[], depth: number): string {
  const pad = '  '.repeat(depth)
  const lines = [`${pad}<ol>`]
  for (const node of nodes) {
    const head = `${pad}  <li><a href="${escapeXml(node.href)}">${escapeXml(node.title)}</a>`
    if (node.children.length > 0) {
      lines.push(head)
      lines.push(renderToc(node.children, depth + 2))
      lines.push(`${pad}  </li>`)
    } else {
      lines.push(`${head}</li>`)
    }
  }
  lines.push(`${pad}</ol>`)
  return lines.join('\n')
}

function buildNavXhtml(model: NormalizedBook, tocTree: TocNode[]): string {
  const label = /^zh/i.test(model.language) ? '目录' : 'Contents'
  const body = [
    `    <nav epub:type="toc" id="toc">`,
    `      <h1>${escapeXml(label)}</h1>`,
    renderToc(tocTree, 3),
    '    </nav>',
  ]
  return wrapXhtml(model, label, STYLESHEET_HREF, body)
}

/** One NCX nav point: its document-order number and the tree node it maps to. */
interface NcxEntry {
  /** 1-based document-order index, used for both `id` and `playOrder`. */
  number: number
  node: TocNode
}

/**
 * Flatten the toc tree in document order (pre-order), the order in which the nav
 * document lists the same tree.
 */
function flattenTocTree(nodes: readonly TocNode[], out: NcxEntry[]): NcxEntry[] {
  for (const node of nodes) {
    out.push({ number: out.length + 1, node })
    flattenTocTree(node.children, out)
  }
  return out
}

/** Nesting depth of the toc tree; an NCX `dtb:depth` is at least 1. */
function tocDepth(nodes: readonly TocNode[]): number {
  let depth = 0
  for (const node of nodes) depth = Math.max(depth, 1 + tocDepth(node.children))
  return depth
}

/**
 * Serialize the EPUB 2 navigation document (NCX) from the SAME toc tree the nav
 * document uses, so the two cannot drift apart.
 *
 * Deterministic on purpose: every value comes from the model or the tree and no
 * timestamp is written, so two builds of the same book stay byte-identical.
 * `dtb:uid` must equal the OPF `dc:identifier` — Kindle and Adobe Digital
 * Editions match the two when they adopt a book.
 */
function buildTocNcx(model: NormalizedBook, tocTree: TocNode[]): string {
  const lines: string[] = [
    XML_DECL,
    `<ncx xmlns="${NCX_NS}" version="2005-1" xml:lang="${escapeXml(model.language)}">`,
    '  <head>',
    `    <meta name="dtb:uid" content="${escapeXml(model.identifier)}" />`,
    `    <meta name="dtb:depth" content="${Math.max(1, tocDepth(tocTree))}" />`,
    '    <meta name="dtb:totalPageCount" content="0" />',
    '    <meta name="dtb:maxPageNumber" content="0" />',
    '  </head>',
    `  <docTitle><text>${escapeXml(model.title)}</text></docTitle>`,
  ]
  if (model.author) {
    lines.push(`  <docAuthor><text>${escapeXml(model.author)}</text></docAuthor>`)
  }
  lines.push('  <navMap>')
  for (const entry of flattenTocTree(tocTree, [])) {
    lines.push(
      `    <navPoint id="navPoint-${entry.number}" playOrder="${entry.number}">`,
      `      <navLabel><text>${escapeXml(entry.node.title)}</text></navLabel>`,
      `      <content src="${escapeXml(entry.node.href)}" />`,
      '    </navPoint>',
    )
  }
  lines.push('  </navMap>', '</ncx>', '')
  return lines.join('\n')
}

function buildChapterXhtml(model: NormalizedBook, chapter: NormalizedChapter): string {
  const body = chapter.html.trim() ? [chapter.html] : []
  return wrapXhtml(model, chapter.title, XHTML_STYLESHEET_HREF, body)
}

function buildCoverXhtml(model: NormalizedBook, coverImage: CoverImagePlan): string {
  return wrapXhtml(model, model.title, XHTML_STYLESHEET_HREF, [
    '    <div class="cover" epub:type="cover">',
    `      <img src="../${escapeXml(coverImage.href)}" alt="${escapeXml(model.title)}" />`,
    '    </div>',
  ])
}

function wrapXhtml(
  model: NormalizedBook,
  title: string,
  stylesheetHref: string,
  bodyLines: string[],
): string {
  const lang = escapeXml(model.language)
  return [
    XML_DECL,
    '<!DOCTYPE html>',
    `<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${lang}" lang="${lang}">`,
    '  <head>',
    '    <meta charset="utf-8" />',
    `    <title>${escapeXml(title)}</title>`,
    `    <link rel="stylesheet" type="text/css" href="${escapeXml(stylesheetHref)}" />`,
    '  </head>',
    '  <body>',
    ...bodyLines,
    '  </body>',
    '</html>',
    '',
  ].join('\n')
}
