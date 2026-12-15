/**
 * Where the OCR API key lives, and who writes it.
 *
 * The plugin page is the one place a user should have to paste an AI Studio
 * token. But a token pasted into a setting must not end up in a tool result -
 * every tool return is model context - so the setting is *persisted to a file
 * the OCR script reads*, and the tools only ever report whether the key is
 * present.
 *
 * The file is per-user (`~/.dsh-pdf2epub/ocr-credentials.json`), never inside a
 * book directory: a book directory is usually a project the user may commit,
 * and a credential is not an artifact of a conversion. It is written mode 0600
 * where the platform honours it, and removed as soon as the field is cleared.
 */

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Absolute path of the credential file, shared with `ocr-source.py`. */
export function credentialsPath(): string {
  return path.join(homedir(), '.dsh-pdf2epub', 'ocr-credentials.json')
}

/** The two shapes the key arrives in: a parsed value or a volatile reference. */
export interface OcrKeySource {
  /** Value captured when the plugin was started. */
  ocrApiKey?: string
  /** Live handle while the field is declared `.volatile()`. */
  ocrApiKeyRef?: { get(): string }
}

/**
 * The key as it stands right now.
 *
 * The settings form only projects volatile fields, and a volatile edit updates
 * the reference in place; the plain property would keep the value from startup.
 *
 * @param source - resolved plugin settings.
 * @returns the trimmed key, or an empty string.
 */
export function currentOcrKey(source: OcrKeySource): string {
  const ref = source.ocrApiKeyRef
  if (ref !== undefined && typeof ref.get === 'function') {
    const value = ref.get()
    return typeof value === 'string' ? value.trim() : ''
  }
  return typeof source.ocrApiKey === 'string' ? source.ocrApiKey.trim() : ''
}

/**
 * Whether remote OCR can run: the plugin page carries a key.
 *
 * There is deliberately no environment-variable route. One place to set the
 * key, one place to clear it, and no way for a stale shell export to override
 * what the settings page shows.
 *
 * @param apiKey - the `ocrApiKey` setting, already read from its live handle.
 * @returns true when the bundled script will find a token.
 */
export function ocrReady(apiKey?: string): boolean {
  return typeof apiKey === 'string' && apiKey !== ''
}

/**
 * Persist (or clear) the credential file the OCR script reads.
 *
 * Called from `apply`, so it runs once per configuration change. A write
 * failure must not take the plugin down - OCR is an optional path, and a book
 * without it still converts through the vision model.
 *
 * @param apiKey - the `ocrApiKey` setting; `undefined` (no field at all)
 *   leaves any existing file untouched, only an explicit empty string
 *   clears it.
 * @param warn - optional logger for the failure case.
 * @returns whether a usable key exists, and the file's path.
 */
export function syncOcrCredentials(
  apiKey: string | undefined,
  warn?: (message: string) => void,
): { ready: boolean; path: string } {
  const target = credentialsPath()
  if (apiKey === undefined) {
    // No key field at all (a caller that never had the setting, e.g. a test
    // harness): leave any existing file alone. Only an explicit empty string
    // means the user cleared the field on the plugin page.
    return { ready: existsSync(target), path: target }
  }
  const key = apiKey.trim()
  const ready = ocrReady(key)
  if (key === '') {
    // An env-var token needs no file, and clearing the field should not leave
    // one behind: the file is only ever a cache of the plugin-page setting.
    try {
      rmSync(target, { force: true })
    } catch (error) {
      warn?.(`pdf2epub: could not remove ${target}: ${errorText(error)}`)
    }
    return { ready, path: target }
  }
  try {
    mkdirSync(path.dirname(target), { recursive: true })
    // `token` is the one key the script reads; keeping the file to that single
    // field means there is no second copy of the model name to drift.
    writeFileSync(target, `${JSON.stringify({ token: key }, null, 2)}\n`, { mode: 0o600 })
    // `writeFileSync` honours the mode only when it creates the file; a key
    // change rewrites an existing one, which keeps its old mode.
    try { chmodSync(target, 0o600) } catch { /* windows has no mode to set */ }
  } catch (error) {
    warn?.(`pdf2epub: could not write ${target}: ${errorText(error)}`)
    return { ready: false, path: target }
  }
  return { ready: true, path: target }
}

/** One-line text for an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
