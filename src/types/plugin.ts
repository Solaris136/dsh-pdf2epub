/**
 * Plugin-level contracts shared by the host entry (`index.ts`), the HTTP/job
 * layer (`host/server.ts`) and the conversion pipeline (`pipeline.ts`).
 *
 * Type-only module: every import is erased at compile time, so this file adds no
 * runtime edge to the emitted graph.
 */

/** Where a page-bottom footnote goes in the finished book. */
export type FootnotePlacement = 'chapter' | 'inline'

/**
 * Plugin configuration after {@link NormalizeConfig} ran: every key present and
 * every numeric key clamped into its range.
 */
export interface ResolvedConfig {
  /** Vision model route (`provider/model`) used for transcription. */
  primaryModel: string
  /** Extra model routes that cross-review weak pages. */
  reviewModels: string[]
  /** Requested page render DPI, already clamped to 72..300. */
  dpi: number
  /** Output ceiling for one page transcription, clamped to 512..16000. */
  maxTokens: number
  /** Pages transcribed at once, clamped to 1..16. */
  concurrency: number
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
  /** Output directory; absent means "beside the PDF". */
  outputDir?: string
}

/**
 * One conversion request: the shared shape the model tool, `POST /run` and a
 * direct `runConversion()` caller all produce.
 *
 * Every key except `input` is optional; the pipeline falls back to the plugin
 * configuration and then to its own defaults, and treats `undefined` as absent.
 * `sessionId` and `modified` are added by higher layers (the tool executor and
 * the pipeline's own metadata resolution respectively).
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
  /**
   * Transcribe pages that carry their own text layer from that text, without
   * rendering or uploading the page image. Defaults to on; `false` forces the
   * image path, which is the escape hatch for a book whose layer is wrong in
   * ways the automatic check cannot see (a bad OCR layer that reads plausibly).
   */
  textLayer?: boolean
  /** Ignore the per-page disk cache and transcribe every selected page again. */
  force?: boolean
  /** ISO 8601 modification timestamp for `dcterms:modified` (pipeline detail). */
  modified?: string
  /** Session routing id forwarded to every model call. */
  sessionId?: string
}

/** Token counts as the canonical tool value reports them. */
export interface TokenTotals {
  input: number
  output: number
  total: number
}

/**
 * One progress event emitted by the pipeline (`runConversion`'s `onProgress`).
 *
 * The pipeline only emits the phases below; the job layer additionally stores
 * `queued`/`failed`/`cancelled` in its own record. Every field is optional
 * because each phase carries its own subset.
 */
export interface ConversionProgressEvent {
  /** Wall-clock time the event was produced (`Date.now()`). */
  at: number
  /** `start` | `page` | `assemble` | `done`. */
  phase: string
  /** Pages in the PDF (`start`). */
  pages?: number
  /** Pages covered by this run (`start`). */
  selectedPages?: number
  /** Output directory for this run (`start`). */
  outputDir?: string
  /** Per-book directory the artifacts are written to (`start`). */
  bookDir?: string
  /** 1-based page number being reported (`page`). */
  page?: number
  /** Page's position inside the selected batch (`page`). */
  position?: number
  /** Pages in the selected batch (`page`). */
  selectedTotal?: number
  /** Page verdict: `cached` | `ok` | `reviewed` | `degraded` (`page`). */
  status?: string
  /** Characters produced for the page (`page`). */
  chars?: number
  /** Milliseconds spent on the page (`page`). */
  ms?: number
  /** Running token total (`page`/`done`). */
  tokens?: number
  /** Absolute EPUB path (`done`). */
  epubPath?: string
  /** Absolute report path (`done`). */
  reportPath?: string
}

/** What `runConversion` resolves to; the host layer projects it onto the tool value. */
export interface PipelineResult {
  /** Absolute path of the written EPUB. */
  epubPath: string
  /** Absolute path of the JSON report. */
  reportPath: string
  /** Absolute path of the JSON chapter list. */
  bookJsonPath: string
  /** The report object as written (shape owned by the pipeline). */
  report: unknown
}

/** Canonical conversion value declared by the `pdf2epub` tool's output schema. */
export interface CanonicalConversion {
  ok: true
  epubPath: string
  reportPath: string
  bookJsonPath: string
  /** Pages in the PDF. */
  pages: number
  /** Chapters assembled into the EPUB. */
  chapters: number
  /** This run's own spend (cache reuse is reported separately upstream). */
  tokens: TokenTotals
  /** Pages kept in the book but flagged degraded. */
  degradedPages: number
}
