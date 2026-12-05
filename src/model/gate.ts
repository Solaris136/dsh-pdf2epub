/**
 * Page sentinels: deterministic checks that decide whether a transcribed page is
 * trustworthy enough to enter the book, or must go to cross-review.
 */

import { countableCharacters, DROP_TYPES } from './blocks.js'

/** Control characters that must never appear in book text. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/

/** A page whose baseline is shorter than this cannot be ratio-checked. */
const MIN_BASELINE = 120

/** Allowed relative difference between transcribed and baseline character counts. */
const RATIO_TOLERANCE = 0.15

/** A single block larger than this is almost certainly a runaway generation. */
const MAX_BLOCK_CHARS = 12000

/** Reviewer agreement below this is a weak majority, not a decision. */
const AGREEMENT_FLOOR = 0.9

/** The outcome of the page-level sentinels for one page. */
export interface PageVerdict {
  /** True when no sentinel fired. */
  ok: boolean
  /** Diagnostics, in the order the sentinels ran. */
  issues: string[]
  /** Kept text vs baseline ratio, or null when it cannot be computed. */
  ratio: number | null
}

/**
 * The slice of a parsed page the sentinels read. A broken model reply can leave
 * any member missing, so every member is optional and `text` stays untrusted
 * until it is narrowed.
 */
export interface PageSnapshot {
  blocks?: ReadonlyArray<{ type?: string; text?: unknown }>
  raw?: string
}

/** Baseline text for the same page, when the PDF carried a text layer. */
export interface PageContext {
  baselineText?: string
}

/** One entry of a page snapshot's block list, as a malformed reply may hand it over. */
type SnapshotBlock = { type?: string; text?: unknown }

/** True when a block's kind is page furniture, which never enters the book. */
function isDropped(block: SnapshotBlock | null): boolean {
  const type = block?.type
  return typeof type === 'string' && DROP_TYPES.has(type)
}

/** True when a block entry arrived as an object; a reply may also carry `null`. */
function isBlockObject(block: SnapshotBlock | null): block is SnapshotBlock {
  return block !== null && typeof block === 'object'
}

/**
 * Read a page's block list without trusting its runtime shape: `blocks` may be
 * missing or not an array at all, which must become an issue rather than a throw.
 */
function readBlocks(source: PageSnapshot): ReadonlyArray<SnapshotBlock | null> {
  const value: unknown = source.blocks
  return Array.isArray(value) ? (value as ReadonlyArray<SnapshotBlock | null>) : []
}

/**
 * Run every page-level sentinel.
 * @param page - parsed page.
 * @param context - baseline text for the same page, when available.
 */
export function checkPage(page: PageSnapshot, context: PageContext = {}): PageVerdict {
  const issues: string[] = []
  // A malformed page must produce an issue rather than a TypeError: this is the
  // guard that decides whether a page may enter the book, so it has to survive
  // the shapes a broken model reply can take (`blocks` missing, a null entry).
  const candidate: unknown = page
  const source: PageSnapshot = candidate !== null && typeof candidate === 'object' ? (candidate as PageSnapshot) : {}
  const blocks = readBlocks(source)
  if (blocks.length === 0) issues.push('no blocks produced')
  if (typeof source.raw !== 'string' || source.raw.trim() === '') issues.push('empty model output')

  const content = blocks.filter(block => !isDropped(block))
  if (blocks.length > 0 && content.length === 0) issues.push('only page furniture, no book text')

  for (const [index, block] of blocks.entries()) {
    const text = block?.text
    if (typeof text !== 'string') issues.push(`block ${index} has non-string text`)
    else if (text.length > MAX_BLOCK_CHARS) issues.push(`block ${index} exceeds ${MAX_BLOCK_CHARS} chars`)
    if (CONTROL.test(typeof text === 'string' ? text : '')) issues.push(`block ${index} contains control characters`)
  }

  // `countableCharacters` only reads `type` for `DROP_TYPES` membership and
  // `text` for its whitespace-stripped length, so a non-string type narrows to
  // the empty string: `''` is not a furniture kind, exactly as `undefined` was not.
  const countable = blocks
    .filter(isBlockObject)
    .map(block => ({
      type: typeof block.type === 'string' ? block.type : '',
      text: typeof block.text === 'string' ? block.text : '',
    }))
  const chars = countableCharacters(countable)
  const baseline = typeof context.baselineText === 'string'
    ? context.baselineText.replace(/\s+/g, '').length
    : 0
  let ratio: number | null = null
  if (baseline >= MIN_BASELINE && chars > 0) {
    ratio = chars / baseline
    if (Math.abs(ratio - 1) > RATIO_TOLERANCE) {
      issues.push(`character ratio ${ratio.toFixed(3)} outside ±${Math.round(RATIO_TOLERANCE * 100)}% of the text layer`)
    }
  }

  return { ok: issues.length === 0, issues, ratio }
}

/**
 * Decide whether a page needs a second and third opinion.
 * @param verdict - result of {@link checkPage}.
 * @param hasTextLayer - whether the PDF page carried a real text layer.
 * @returns true when cross-review should run.
 */
export function needsCrossReview(verdict: PageVerdict, hasTextLayer: boolean): boolean {
  if (!verdict.ok) return true
  // A scanned page has no ratio guard, so a clean parse alone is weak evidence.
  return !hasTextLayer
}

/**
 * Pick the medoid of several candidate page results: the candidate closest to
 * every other candidate, by normalised character similarity of its full text.
 * @param candidates - one entry per model.
 * @returns index of the winning candidate.
 */
export function pickMedoid(candidates: ReadonlyArray<{ text: string }>): number {
  if (candidates.length <= 1) return 0
  const scores = candidates.map(() => 0)
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const similarity = characterSimilarity(candidates[i].text, candidates[j].text)
      scores[i] += similarity
      scores[j] += similarity
    }
  }
  let best = 0
  for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[best]) best = i
  return best
}

/**
 * Similarity in [0,1] from the length-normalised Levenshtein distance.
 * Runs on the first 6000 characters to stay cheap on runaway pages.
 * @param a - first text.
 * @param b - second text.
 * @returns 1 means identical.
 */
export function characterSimilarity(a: string, b: string): number {
  const left = String(a ?? '').replace(/\s+/g, '').slice(0, 6000)
  const right = String(b ?? '').replace(/\s+/g, '').slice(0, 6000)
  if (left === right) return 1
  const longest = Math.max(left.length, right.length)
  if (longest === 0) return 1
  return 1 - levenshtein(left, right) / longest
}

/** One model's page result: the text cross-review compares and the page it came from. */
export interface PageCandidate {
  text: string
  page: PageSnapshot
}

/** The page that actually enters the book, with the evidence behind the decision. */
export interface ResolvedPage {
  /** Index in `candidates` of the page that wins. */
  index: number
  /** The winning page. */
  page: PageSnapshot
  /** Sentinels re-run on the winning page, never on the discarded primary. */
  verdict: PageVerdict
  /** Lowest similarity to the winner, or null when no reviewer ran. */
  agreement: number | null
  /** A failed sentinel or a weak majority. */
  degraded: boolean
  /** Clean sentinels and no degradation. */
  ok: boolean
}

/**
 * Resolve the candidate page that actually enters the book.
 *
 * The medoid decision can pick a reviewer's page, so the sentinels are run again
 * on the winning page: `ratio`, `issues` and `ok` must describe the text that is
 * kept, never the primary text that was discarded. Degradation is the union of
 * the two kinds of evidence - a failed sentinel or a weak majority - so neither
 * one can overwrite the other. `agreement` stays null when no reviewer ran, so a
 * single-candidate page is not reported as a unanimous one.
 *
 * @param candidates - primary page first, then reviewers.
 * @param context - baseline text for the same page, when available.
 */
export function resolvePageRecord(candidates: readonly PageCandidate[], context: PageContext = {}): ResolvedPage {
  // The parameter type says array, but a runtime caller can still pass garbage;
  // the JS guard is kept so that case still fails loudly instead of silently.
  const list: unknown = candidates
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('resolvePageRecord needs at least one candidate page')
  }
  const index = pickMedoid(candidates)
  const kept = candidates[index]
  const reference = String(kept.text ?? '')
  const agreement = candidates.length > 1
    ? Math.min(...candidates.map(candidate => characterSimilarity(String(candidate.text ?? ''), reference)))
    : null
  const verdict = checkPage(kept.page, context)
  // `ok` is the sentinel verdict; `degraded` additionally records a weak majority,
  // so a page can be ok-but-degraded but never failed-and-healthy.
  const degraded = !verdict.ok || (agreement !== null && agreement < AGREEMENT_FLOOR)
  return { index, page: kept.page, verdict, agreement, degraded, ok: verdict.ok && !degraded }
}

/**
 * Bounded Levenshtein distance with two rolling rows.
 * @param a - first string.
 * @param b - second string.
 * @returns edit distance.
 */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let previous: number[] = new Array<number>(b.length + 1)
  let current: number[] = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) previous[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost)
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous[b.length]
}
