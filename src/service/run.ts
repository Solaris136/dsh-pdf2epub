/**
 * Durable state of one agent-driven conversion run.
 *
 * The page service has no process to own a conversion: the main session decides
 * which pages to send to which subagents, and those tool calls can arrive in any
 * order, from any process lifetime. A run record is therefore the only durable
 * statement of "which pages belong to THIS conversion, with which model and
 * settings". It is written once by `pdf2epub_begin` and never mutated; per-page
 * outcomes live in their own files so two subagents finishing at the same time
 * cannot lose each other's write.
 *
 * Everything is plain JSON under `<bookDir>/runs/<runId>/`:
 *
 * ```text
 * runs/<runId>/run.json          settings, selection, prompts (immutable)
 * runs/<runId>/pages/00001.json  one page's outcome (last submit wins)
 * ```
 *
 * `runId` is self-describing - a base64url of the absolute `run.json` path - so
 * every tool can resolve a run from the token alone, without a registry and
 * without the caller having to remember an output directory.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { PageSelectionInfo } from '../pipeline.js'
import type { FootnotePlacement } from '../types/plugin.js'

/** Prefix of every run token. Bumping it invalidates tokens from older layouts. */
const RUN_TOKEN_PREFIX = 'r1.'

/** On-disk schema of a run record. */
export const RUN_VERSION = 1

/** One conversion run's immutable settings. */
export interface RunSettings {
  version: typeof RUN_VERSION
  /** Self-describing token every tool call carries. */
  id: string
  /** Absolute path of the PDF. */
  input: string
  /** `sha256(absolute path \0 size \0 mtime)` prefix, the cache identity. */
  inputKey: string
  /** Stable path hash used for `dc:identifier` and the fallback session id. */
  bookId: string
  outputDir: string
  bookDir: string
  outputName: string
  /** True when `bookDir` sits in the PDF's own directory. */
  alongsideInput: boolean
  title: string
  author?: string
  publisher?: string
  language: string
  /** `dcterms:modified`, resolved from the input file at begin time. */
  modified: string
  requestedDpi: number
  dpi: number
  /** `provider/model` the caller chose for transcription. */
  model: string
  /** Pages in the PDF. */
  pages: number
  /** 1-based pages this run covers, in document order. */
  selection: number[]
  selectionInfo: PageSelectionInfo | null
  /** Cache directory (`<bookDir>/pages/<dpi>-<provider>_<model>`). */
  pageDir: string
  imagesDir: string
  /** Directory holding `run.json` and `pages/`. */
  runDir: string
  /** Deterministic running-head hints collected from the text layer at begin. */
  furniture: string[]
  textLayer: boolean
  splitLevel: number
  footnotePlacement: FootnotePlacement
  footnoteLinks: boolean
  cover: boolean
  /** Epoch milliseconds; the report's `timing.totalMs` anchor. */
  createdAt: number
  /** Setup warnings (legacy cache migration, failed capability probe). */
  warnings: string[]
}

/** How one page ended, as `status` and the report read it. */
export interface PageOutcome {
  version: 1
  page: number
  status: 'ok' | 'degraded' | 'blank' | 'failed'
  /** `text-layer`, `vlm+text-layer` or `vlm`. */
  source: string
  chars: number
  degraded: boolean
  blank: boolean
  reviewed: boolean
  agreement: number | null
  /** Failure classification for a page that produced no book text. */
  failure: string | null
  issues: string[]
  /** Why the page's own text layer was declined, when it had one. */
  layerRefusal: string | null
  /** Figures cropped or restored for this page; a count only. */
  figures: number
  /** Best-effort figure warnings (a crop that fell back to the caption). */
  warnings: string[]
  updatedAt: string
}

/** Paths derived from one run's settings. */
export interface RunPaths {
  runDir: string
  runFile: string
  pageOutcomeDir: string
}

/**
 * Encode the absolute `run.json` path as the opaque run token.
 *
 * @param runFile - absolute path of the run record.
 * @returns token usable as a tool argument.
 */
export function encodeRunId(runFile: string): string {
  return `${RUN_TOKEN_PREFIX}${Buffer.from(runFile, 'utf8').toString('base64url')}`
}

/**
 * Decode a run token back to the absolute `run.json` path.
 *
 * @param token - value returned by {@link encodeRunId}.
 * @returns absolute path.
 * @throws when the token is not one this module issued.
 */
export function decodeRunId(token: string): string {
  if (typeof token !== 'string' || !token.startsWith(RUN_TOKEN_PREFIX)) {
    throw new Error(`pdf2epub: "${token}" is not a run id (call pdf2epub_begin first)`)
  }
  let decoded: string
  try {
    decoded = Buffer.from(token.slice(RUN_TOKEN_PREFIX.length), 'base64url').toString('utf8')
  } catch {
    throw new Error('pdf2epub: run id is not valid base64url')
  }
  if (!path.isAbsolute(decoded) || path.basename(decoded) !== 'run.json') {
    throw new Error('pdf2epub: run id does not name a run record')
  }
  return decoded
}

/**
 * Paths for a run directory.
 *
 * @param runDir - `<bookDir>/runs/<id>`.
 * @returns the three paths the service uses.
 */
export function pathsOf(runDir: string): RunPaths {
  return {
    runDir,
    runFile: path.join(runDir, 'run.json'),
    pageOutcomeDir: path.join(runDir, 'pages'),
  }
}

/**
 * Allocate a run directory and its token.
 *
 * The id carries a random component so two `begin` calls on the same book and
 * settings never share a directory (their page caches still do, which is the
 * point of the cache being keyed by the book, not by the run).
 *
 * @param bookDir - the book's own directory.
 * @returns paths and token.
 */
export function allocateRun(bookDir: string): RunPaths & { token: string } {
  const stamp = Date.now().toString(36)
  const random = randomBytes(4).toString('hex')
  const runDir = path.join(bookDir, 'runs', `r-${stamp}-${random}`)
  const paths = pathsOf(runDir)
  return { ...paths, token: encodeRunId(paths.runFile) }
}

/**
 * Write a JSON document atomically (same-directory temporary file + rename).
 *
 * Two subagents can submit pages at the same time; a torn `run.json` or outcome
 * file would make every later tool call fail. Rename is the only step readers
 * can observe, and it is atomic on both NTFS and POSIX for a same-directory move.
 *
 * @param file - destination.
 * @param value - JSON value.
 */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  await writeFile(temporary, JSON.stringify(value))
  try {
    await rename(temporary, file)
  } catch (error) {
    // A destination locked by a reader (Windows) is retried once after deleting
    // it; the alternative - leaving a stale record - is worse than the tiny
    // window in which the file does not exist.
    await unlink(file).catch(() => {})
    try {
      await rename(temporary, file)
    } catch {
      await unlink(temporary).catch(() => {})
      throw error
    }
  }
}

/**
 * Read and validate a run record.
 *
 * @param token - run id from `begin`.
 * @returns the immutable settings.
 * @throws when the record is missing, unreadable, or from another layout.
 */
export async function readRun(token: string): Promise<RunSettings> {
  const file = decodeRunId(token)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    throw new Error(`pdf2epub: run ${token} was not found (it may belong to another machine or a deleted book directory)`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`pdf2epub: run ${token} is not valid JSON`)
  }
  if (parsed === null || typeof parsed !== 'object') throw new Error(`pdf2epub: run ${token} is empty`)
  const record = parsed as Partial<RunSettings>
  if (record.version !== RUN_VERSION) throw new Error(`pdf2epub: run ${token} was written by an unsupported version`)
  if (record.id !== token) throw new Error(`pdf2epub: run ${token} does not match its record`)
  return record as RunSettings
}

/**
 * Write a run record.
 *
 * @param settings - settings produced by `begin`.
 */
export async function writeRun(settings: RunSettings): Promise<void> {
  await writeJsonAtomic(pathsOf(settings.runDir).runFile, settings)
}

/**
 * Path of one page's outcome record inside a run.
 *
 * @param settings - run settings.
 * @param page - 1-based page number.
 * @returns absolute path.
 */
export function outcomeFile(settings: RunSettings, page: number): string {
  return path.join(settings.runDir, 'pages', `${String(page).padStart(5, '0')}.json`)
}

/**
 * Read one page outcome, or null when the page was never submitted.
 *
 * @param settings - run settings.
 * @param page - 1-based page number.
 * @returns the outcome, or null.
 */
export async function readOutcome(settings: RunSettings, page: number): Promise<PageOutcome | null> {
  let raw: string
  try {
    raw = await readFile(outcomeFile(settings, page), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as PageOutcome
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1 || parsed.page !== page) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Write one page outcome (last submit wins).
 *
 * @param settings - run settings.
 * @param outcome - outcome to persist.
 */
export async function writeOutcome(settings: RunSettings, outcome: PageOutcome): Promise<void> {
  await writeJsonAtomic(outcomeFile(settings, outcome.page), outcome)
}
