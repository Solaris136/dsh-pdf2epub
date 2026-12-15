#!/usr/bin/env node
/**
 * Packaging gate for dsh-pdf2epub.
 *
 * `npm pack` is the one command that decides what a user actually installs, and
 * `files` is an allowlist that silently loses entries when a directory moves.
 * This check asks npm for the real tarball listing (`--dry-run --json`, nothing
 * is written) and asserts three things about it:
 *
 *   1. REQUIRED  every runtime entry a DSH bundle needs is in the tarball.
 *   2. FORBIDDEN no review notes, tests, CI config, build output or conversion
 *                artifacts leak into the published package.
 *   3. COUNT     the tarball is not suspiciously small (a moved `src/` would
 *                otherwise show up as a successful, tiny package).
 *
 * Usage: node test/ci/check-package.mjs
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'

let passed = 0
const failures = []

/**
 * Record one assertion.
 *
 * @param {string} label - assertion name shown in the log.
 * @param {boolean} condition - outcome.
 * @param {string} [detail] - evidence printed next to the label.
 * @returns {void}
 */
function ok(label, condition, detail = '') {
  if (condition) {
    passed += 1
    console.log(`PASS  ${label}${detail === '' ? '' : `  — ${detail}`}`)
    return
  }
  failures.push(label)
  console.log(`FAIL  ${label}${detail === '' ? '' : `  — ${detail}`}`)
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

/* -------------------------------------------------------------------------- */
/* Real tarball listing                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Run `npm pack --dry-run --json` and return its stdout.
 *
 * When this script is reached through an npm script, `npm_execpath` points at
 * `npm-cli.js`; running that file with the current Node avoids the Windows
 * `.cmd` shim (and the `shell: true` deprecation that comes with spawning it).
 * A direct `node test/ci/check-package.mjs` falls back to the npm CLI bundled
 * next to the running Node, then to the platform shim.
 *
 * @returns {string} stdout of a successful `npm pack --dry-run --json`.
 */
function packListing() {
  const args = ['pack', '--dry-run', '--json']
  const options = {
    cwd: ROOT,
    encoding: 'utf8' as const,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' },
  }
  const cli = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find(candidate => typeof candidate === 'string' && candidate.endsWith('.js') && fs.existsSync(candidate))
  if (cli !== undefined) return execFileSync(process.execPath, [cli, ...args], options)
  return execFileSync(NPM, args, { ...options, shell: process.platform === 'win32' })
}

let listing = ''
try {
  listing = packListing()
} catch (error) {
  console.log(`FAIL  npm pack --dry-run --json failed — ${String(error.stderr ?? error.message).trim().split(/\r?\n/)[0] ?? ''}`)
  process.exit(1)
}

let pack
try {
  // `npm pack` runs the `prepare` build first, and anything the build
  // prints to stdout lands before the JSON array; parse the array itself.
  const jsonStart = listing.indexOf('[')
  const jsonEnd = listing.lastIndexOf(']')
  const parsed = JSON.parse(jsonStart >= 0 && jsonEnd > jsonStart ? listing.slice(jsonStart, jsonEnd + 1) : listing)
  pack = Array.isArray(parsed) ? parsed[0] : parsed
} catch (error) {
  console.log(`FAIL  npm pack --json did not print JSON — ${error.message}`)
  process.exit(1)
}

const paths = (pack.files ?? []).map(file => file.path)
ok('npm pack produced a tarball listing', paths.length > 0, `${paths.length} file(s), ${pack.size} bytes packed`)

/* -------------------------------------------------------------------------- */
/* Required entries                                                           */
/* -------------------------------------------------------------------------- */

const REQUIRED = [
  'package.json',
  'README.md',
  'LICENSE',
  'NOTICE',
  'dist/index.js',
  'dist/client.js',
  'cordis.patch.yml',
  'icon.svg',
  'dist/src/pipeline.js',
  'dist/src/service/service.js',
  'dist/src/service/run.js',
  'dist/src/pdf/index.js',
  'dist/src/model/assemble.js',
  'dist/src/model/prompt.js',
  'dist/src/epub/build.js',
  'dist/src/host/server.js',
  'dist/src/host/bridge.js',
  'locale/zh-CN.json',
  'locale/en-US.json',
  'locale/zh.json',
  'locale/en.json',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
]
const missing = REQUIRED.filter(entry => !paths.includes(entry))
ok(`all ${REQUIRED.length} runtime entries are packed`, missing.length === 0, missing.join(', '))

/* -------------------------------------------------------------------------- */
/* Forbidden entries                                                          */
/* -------------------------------------------------------------------------- */

const FORBIDDEN: Array<[RegExp, string]> = [
  [/^notes\//, 'internal review notes'],
  // The plugin page's detail documents are a runtime resource; every other file
  // under `docs/` is design and CI material and stays in the repository.
  [/^docs\/(?!DETAIL(?:\.zh)?\.md$)/, 'design and CI docs (README links to the repository instead)'],
  [/^test\//, 'test suites'],
  [/^src\//, 'uncompiled TypeScript source'],
  [/^dist-test\//, 'test build output'],
  [/^\.github\//, 'CI configuration'],
  [/^\.out\//, 'build output'],
  [/^node_modules\//, 'vendored dependencies'],
  [/^package-lock\.json$/, 'lockfile'],
  [/\.pdf$/i, 'conversion input'],
  [/\.epub$/i, 'conversion output'],
  [/\.(?:report|book)\.json$/i, 'conversion sidecar'],
  [/\.tgz$/i, 'packed tarball'],
]
const leaked = []
for (const [pattern, label] of FORBIDDEN) {
  for (const file of paths) if (pattern.test(file)) leaked.push(`${file} (${label})`)
}
ok('no forbidden file is packed', leaked.length === 0, leaked.slice(0, 8).join(', '))

/* -------------------------------------------------------------------------- */
/* Shape                                                                      */
/* -------------------------------------------------------------------------- */

ok(`tarball name and version come from package.json`,
  pack.name === pkg.name && pack.version === pkg.version,
  `${pack.name}@${pack.version}`)
ok('tarball carries the compiled runtime tree', paths.filter(file => file.startsWith('dist/src/')).length >= 10,
  `${paths.filter(file => file.startsWith('dist/src/')).length} dist/src file(s)`)

const absentOnDisk = paths.filter(file => !fs.existsSync(path.join(ROOT, file)))
ok('every packed path exists in the working tree', absentOnDisk.length === 0, absentOnDisk.slice(0, 5).join(', '))

/* -------------------------------------------------------------------------- */
/* report                                                                     */
/* -------------------------------------------------------------------------- */

console.log(`\n${passed} checks passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log(`failures:\n${failures.map(name => ` - ${name}`).join('\n')}`)
  process.exitCode = 1
} else {
  console.log('PACKAGE OK')
}
