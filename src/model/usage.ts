/**
 * Token accounting. Provider adapters report usage in slightly different field
 * names, so this normalises whatever arrives and keeps the raw object for the
 * report instead of silently dropping an unfamiliar shape.
 */

const INPUT_KEYS = ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'promptTokenCount']
const OUTPUT_KEYS = ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'candidatesTokenCount']
/**
 * Cache reads and writes are reported separately from input, and `inputTokens`
 * counts uncached input only: the DSH `TokenUsage` contract says the counts are
 * disjoint and billed input is the sum of `inputTokens`, `cacheReadTokens` and
 * `cacheWriteTokens` (dsh-llm/src/types.ts, `TokenUsage`). Older shapes that fold
 * a cache hit into a prompt total keep their own key names, so they are accepted
 * as aliases of the read side.
 */
const CACHE_READ_KEYS = ['cacheReadTokens', 'cache_read_input_tokens', 'cacheReadInputTokens', 'cachedTokens', 'cached_tokens']
const CACHE_WRITE_KEYS = ['cacheWriteTokens', 'cache_creation_input_tokens', 'cacheCreationInputTokens', 'cacheWriteInputTokens']
const REASONING_KEYS = ['reasoningTokens', 'reasoning_tokens']
const TOTAL_KEYS = ['totalTokens', 'total_tokens']

/** One call's token counts, with the disjoint input/output/cache split spelled out. */
export interface UsageCounts {
  /** Uncached input tokens only. */
  input: number
  output: number
  /** Cache reads, reported apart from `input`. */
  cached: number
  /** Cache writes, reported apart from `input`. */
  cacheWrite: number
  reasoning: number
  total: number
}

/** A running accumulator over many calls. */
export interface Ledger extends UsageCounts {
  /** Calls seen, including those whose usage did not normalise. */
  calls: number
  /** Raw payloads of calls that reported no recognisable usage, at most five. */
  unknownShapes: string[]
}

/** An empty accumulator. */
export function emptyLedger(): Ledger {
  return { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0, unknownShapes: [] }
}

/**
 * Read a number from the first matching key of an object.
 * @param source - usage object.
 * @param keys - candidate keys, in priority order.
 * @returns the value when it is a finite number.
 */
function firstNumber(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

/**
 * Normalise one usage payload.
 * @param usage - whatever the adapter attached to a chunk.
 * @returns counts, or null when unrecognised.
 */
export function normalizeUsage(usage: unknown): UsageCounts | null {
  if (usage === null || typeof usage !== 'object') return null
  // Narrowed by the check above: a decoded JSON object is the only shape the
  // adapters ever hand over, and the key lists are what classify it.
  const source = usage as Record<string, unknown>
  const input = firstNumber(source, INPUT_KEYS)
  const output = firstNumber(source, OUTPUT_KEYS)
  if (input === null && output === null) return null
  const cached = firstNumber(source, CACHE_READ_KEYS) ?? 0
  const cacheWrite = firstNumber(source, CACHE_WRITE_KEYS) ?? 0
  const reasoning = firstNumber(source, REASONING_KEYS) ?? 0
  // `input` excludes cached input, so the fallback total bills all three input
  // buckets plus output, matching the adapter's own `totalTokens` formula.
  const total = firstNumber(source, TOTAL_KEYS) ?? (input ?? 0) + (output ?? 0) + cached + cacheWrite
  return { input: input ?? 0, output: output ?? 0, cached, cacheWrite, reasoning, total }
}

/**
 * Add one call's usage to a ledger.
 * @param ledger - accumulator, mutated in place.
 * @param usage - normalised usage.
 * @param raw - the original payload, recorded when it did not normalise.
 * @returns the same ledger.
 */
export function addUsage(ledger: Ledger, usage: UsageCounts | null, raw?: unknown): Ledger {
  ledger.calls += 1
  if (usage === null) {
    if (raw !== undefined && ledger.unknownShapes.length < 5) ledger.unknownShapes.push(String(safeJson(raw)).slice(0, 400))
    return ledger
  }
  ledger.input += usage.input
  ledger.output += usage.output
  ledger.cached += usage.cached
  ledger.cacheWrite += usage.cacheWrite
  ledger.reasoning += usage.reasoning
  ledger.total += usage.total
  return ledger
}

/**
 * Merge a child ledger into a parent one.
 * @param target - accumulator, mutated in place.
 * @param source - ledger to fold in; may be a cache entry written by an older
 *   release, so every count is optional.
 * @returns the target.
 */
export function mergeLedger(target: Ledger, source: Partial<Ledger>): Ledger {
  target.input += source.input ?? 0
  target.output += source.output ?? 0
  target.cached += source.cached ?? 0
  // A cache entry written before cache writes were tracked has no such field.
  target.cacheWrite += source.cacheWrite ?? 0
  target.reasoning += source.reasoning ?? 0
  target.total += source.total ?? 0
  target.calls += source.calls ?? 0
  for (const shape of source.unknownShapes ?? []) {
    if (target.unknownShapes.length < 5) target.unknownShapes.push(shape)
  }
  return target
}

/**
 * Rough fallback count when a provider reports no usage at all.
 * @param text - counted text.
 * @returns estimated tokens; CJK counts near one token per character.
 */
export function estimateTokens(text: string): number {
  const value = String(text ?? '')
  let cjk = 0
  for (const char of value) if (/[\u3000-\u9fff\uff00-\uffef]/.test(char)) cjk += 1
  const rest = value.length - cjk
  return Math.ceil(cjk + rest / 4)
}

/** JSON stringify that never throws. */
function safeJson(value: unknown): string {
  try { return JSON.stringify(value) } catch { return String(value) }
}
