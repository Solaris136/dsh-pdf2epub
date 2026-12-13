/**
 * Plugin-level contracts shared by the host entry (`index.ts`), the page
 * service (`src/service/`) and the deterministic assembly pipeline
 * (`src/pipeline.ts`).
 *
 * Type-only module: every import is erased at compile time, so this file adds no
 * runtime edge to the emitted graph.
 */

/** Where a page-bottom footnote goes in the finished book. */
export type FootnotePlacement = 'chapter' | 'inline'

/**
 * A live configuration reference produced by a schemastery `.volatile()` field.
 *
 * Volatile values are read with `get()`; the plain property on the config object
 * is the value captured at parse time and goes stale after an in-place edit.
 */
export interface VolatileRef<T> {
  get(): T
}

/**
 * Plugin configuration after `normalizeConfig` ran: every key present and every
 * numeric key clamped into its range.
 *
 * These are the settings the agent-driven page service still reads. The old
 * in-tool model loop also read `reviewModels`, `maxTokens` and `concurrency`;
 * the main session now chooses reviewer models and subagent counts itself, so
 * those knobs are gone. `src/pipeline.ts` describes its own legacy config
 * shape for the regression suite.
 */
export interface ResolvedConfig {
  /** Default vision model route (`provider/model`) for `pdf2epub_begin`. */
  primaryModel: string
  /** Requested page render DPI, already clamped to 72..300. */
  dpi: number
  /** Heading level that starts a new chapter, clamped to 1..6. */
  splitLevel: number
  /** Language tag written into the EPUB. */
  language: string
  /** Footnote layout for the assembled book. */
  footnotePlacement: FootnotePlacement
  /** Link footnote markers to their notes (and back) in `chapter` mode. */
  footnoteLinks: boolean
  /**
   * Read a page from its PDF text layer instead of its image when the layer
   * holds the book's own text. Off forces every page through the image path.
   */
  textLayer: boolean
  /**
   * AI Studio access token for the PaddleOCR official API, the plugin page's
   * one OCR setting.
   *
   * Declared `.volatile()`: the Settings form only projects volatile fields, and
   * a volatile edit updates the running reference in place instead of remounting
   * the plugin. {@link ocrApiKeyRef} is the live handle; this field is the value
   * captured when the plugin started.
   */
  ocrApiKey?: string
  /** Live handle of {@link ocrApiKey} while it is declared volatile. */
  ocrApiKeyRef?: VolatileRef<string>
  /** Output directory; absent means "beside the PDF". */
  outputDir?: string
}

/**
 * The book a run reads and the page selection it covers.
 *
 * The agent tools take the rest of their arguments through
 * `src/service/service.ts`; only the selection resolver here reads this shape.
 */
export interface ConversionSpec {
  /** PDF path: absolute, or relative to the working directory. */
  input: string
  /** Directory for the EPUB, report and chapter list. */
  outputDir?: string
  /** Primary model route overriding the configured one. */
  model?: string
  /** Reviewer routes overriding the configured ones. */
  reviewModels?: string[]
  /** Page render DPI request (72..300). */
  dpi?: number
  /** Output ceiling per page transcription (512..16000). */
  maxTokens?: number
  /** Pages transcribed at once (1..16). */
  concurrency?: number
  /** Heading level that starts a new chapter (1..6). */
  splitLevel?: number
  /** Page expression, e.g. `"1-5,31-35,73"`. */
  pages?: string
  /** Pages to leave out of the run, same syntax as `pages`. */
  excludePages?: string
  /** Book title overriding the PDF's own metadata. */
  title?: string
  /** Book author overriding the PDF's own metadata. */
  author?: string
  /** Publisher written into the OPF; a PDF carries none. */
  publisher?: string
  /** Language tag for the EPUB, overriding the configured one. */
  language?: string
  /** Render page 1 as the EPUB cover image. */
  cover?: boolean
  /** Footnote layout for this run. */
  footnotePlacement?: FootnotePlacement
  /** Link footnote markers to their notes (and back). */
  footnoteLinks?: boolean
  /** Transcribe pages that carry their own text layer from that text. */
  textLayer?: boolean
  /** Ignore the per-page disk cache and transcribe every selected page again. */
  force?: boolean
  /** ISO 8601 modification timestamp for `dcterms:modified`. */
  modified?: string
  /** Session routing id forwarded to every model call. */
  sessionId?: string
}


