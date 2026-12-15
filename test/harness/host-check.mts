/**
 * Self-test for the dsh-pdf2epub Host entry (`index.js` + `src/host/server.js`).
 *
 * What is left of the Host surface is the seven `pdf2epub_*` page-service tools,
 * the bundled skill, and one route — `GET /dsh-pdf2epub/epub`, which feeds the
 * `.epub` document preview. The sidebar panel and the five routes it polled are
 * retired, so this file pins the *absence* of those routes as well.
 *
 * No Host process and no model call: the fake context records what `apply`
 * registers, and `begin` is driven with a PDF that does not exist so the service
 * fails before it ever reads a page.
 *
 * Usage: node test/harness/host-check.mjs
 */

import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const TRUSTED_HOST = '127.0.0.1:53061'
const EPUB = '/dsh-pdf2epub/epub'

const recorded = { tools: [], routes: [], labels: [], skillProviders: [] }
let passed = 0

/* -------------------------------------------------------------------------- */
/* Fake Host context                                                          */
/* -------------------------------------------------------------------------- */

/** @param {unknown} headers - plain object or Headers. @param {string} key - header name. @returns {string | undefined} */
function headerOf(headers, key) {
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') return headers.get(key) ?? undefined
  const source = /** @type {Record<string, unknown>} */ (headers)
  const direct = source[key] ?? source[key.toLowerCase()] ?? source[key.toUpperCase()]
  return direct === undefined ? undefined : String(direct)
}

/** Stand-in for ctx.connection.requestRejection: a request without a loopback Host is refused. */
function requestRejection(request) {
  const host = headerOf(request?.headers, 'host')
  if (host === undefined || host !== TRUSTED_HOST) return 403
  return undefined
}

/**
 * The plugin context used by every check.
 *
 * Deliberately has NO `jobs` member: the plugin must load and register its route
 * without a job controller, which is the reason the background path was never
 * reachable from a route in the first place.
 */
const ctx = {
  llm: {},
  attachments: {},
  connection: { requestRejection },
  tools: {
    register(definition) {
      recorded.tools.push(definition)
      return () => {}
    },
  },
  webServer: {
    register(route) {
      recorded.routes.push(route)
      return () => {}
    },
  },
  effect(callback, label) {
    recorded.labels.push(label)
    const disposer = callback()
    return () => {
      if (typeof disposer === 'function') disposer()
    }
  },
  // The Host's skill registry. Present here so `apply` mounts the bundled skill
  // through the direct path (`ctx.inject` is absent on this plain object).
  skills: {
    registerProvider(factory) {
      recorded.skillProviders.push(factory)
      return () => {}
    },
  },
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Record one successful assertion. */
function ok(label, detail = '') {
  passed += 1
  console.log(`PASS  ${label}${detail === '' ? '' : `  — ${detail}`}`)
}

/** Minimal Node ServerResponse stand-in. */
function makeResponseSink() {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = { ...headers }
    },
    end(body) {
      if (body !== undefined) this.body = body
    },
  }
}

/**
 * Call one route through whichever response style it registered.
 * @param {object} route - registered route.
 * @param {object} request - request stub.
 * @returns {Promise<{ status: number, type: string | null, body: string }>} observed response.
 */
async function invoke(route, request) {
  if (typeof route.resource === 'function') {
    const response = await route.resource(request)
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() }
  }
  const sink = makeResponseSink()
  await route.handler(request, sink)
  const body = sink.body === undefined ? '' : String(sink.body)
  return { status: sink.statusCode, type: sink.headers['content-type'] ?? null, body }
}

/** A request stub the fence trusts, carrying a URL. */
function trusted(target) {
  return { headers: { host: TRUSTED_HOST }, url: `http://${TRUSTED_HOST}${target}` }
}

/** @param {string} target - route path. @returns {object} matching registered route. */
function routeOf(target) {
  const route = recorded.routes.find(candidate => candidate.path === target)
  assert.ok(route !== undefined, `route ${target} must be registered`)
  return route
}

/* -------------------------------------------------------------------------- */
/* Run                                                                        */
/* -------------------------------------------------------------------------- */

const plugin = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href)

const CONFIG = {
  primaryModel: 'test-provider/test-vision',
  dpi: 150,
  splitLevel: 2,
  language: 'zh-CN',
  footnotePlacement: 'chapter',
  footnoteLinks: true,
  textLayer: true,
}

const credPath = path.join(homedir(), '.dsh-pdf2epub', 'ocr-credentials.json')
const credState = () => {
  try {
    const s = statSync(credPath)
    return { exists: true, size: s.size, mtimeMs: s.mtimeMs }
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 }
  }
}
const credBefore = credState()
plugin.apply(ctx, CONFIG)
assert.deepEqual(credState(), credBefore, 'apply without an ocrApiKey field must not touch the credentials file')
ok('0  apply without ocrApiKey leaves the credentials file untouched')

console.log('=== plugin surface ===')
console.log(`name       : ${plugin.name}`)
console.log(`inject     : ${JSON.stringify(plugin.inject)}`)
console.log(`jobs       : ${'jobs' in ctx ? 'present in the fake context' : 'absent — the plugin must not need one'}`)
console.log(`effects    : ${recorded.labels.length} — ${recorded.labels.join(' | ')}`)
console.log('')

/* 1. the tools ------------------------------------------------------------ */

const TOOL_NAMES = ['pdf2epub_begin', 'pdf2epub_status', 'pdf2epub_page', 'pdf2epub_submit', 'pdf2epub_assemble', 'pdf2epub_review', 'pdf2epub_review_submit']
assert.equal(recorded.tools.length, TOOL_NAMES.length, 'the page service must register seven tools')
assert.deepEqual(recorded.tools.map(tool => tool.name), TOOL_NAMES)
ok('1  seven page-service tools register', TOOL_NAMES.join(', '))

const byName = new Map(recorded.tools.map(tool => [tool.name, tool]))
assert.deepEqual(byName.get('pdf2epub_begin').parameters.required, ['input'])
assert.deepEqual(byName.get('pdf2epub_status').parameters.required, ['runId'])
// "page" and "pages" are alternatives, and the host's schema subset has no
// `anyOf`, so the schema cannot require either one; both tools enforce
// exactly-one at call time instead (checked as 1h below).
assert.deepEqual(byName.get('pdf2epub_page').parameters.required, ['runId'])
assert.deepEqual(byName.get('pdf2epub_submit').parameters.required, ['runId'])
assert.deepEqual(byName.get('pdf2epub_assemble').parameters.required, ['runId'])
ok('1b tool parameter requirements match the contract')

assert.deepEqual(byName.get('pdf2epub_assemble').output.schema.required, ['ok'])
assert.ok(byName.get('pdf2epub_begin').output.schema.required.includes('runId'))
// A call returns one page or a batch, so `mode` lives on the entries, not on the
// envelope: the envelope always carries the run, the page count and its list.
assert.ok(byName.get('pdf2epub_page').output.schema.required.includes('total'))
assert.ok(byName.get('pdf2epub_page').output.schema.properties.pages.type === 'array')
ok('1c each tool declares the canonical keys its caller reads')

/* 1d. the bundled skill --------------------------------------------------- */
/* A package's `skills/` folder is not auto-discovered: the plugin has to mount
 * a provider, and the scheduling workflow the agent loads lives behind it. */
assert.equal(recorded.skillProviders.length, 1, 'exactly one bundled skill provider must be registered')
const skillProvider = recorded.skillProviders[0]()
const skillList = await skillProvider.list()
assert.equal(skillList.length, 1, 'the provider lists exactly one skill')
assert.equal(skillList[0].name, 'pdf2epub', 'the skill name must match its directory')
assert.equal(skillList[0].provider, 'dsh-pdf2epub', 'the provider id must be the plugin name')
assert.equal(skillList[0].source, 'bundled')
assert.ok(skillList[0].description.length > 20, 'the skill must carry a description from its front matter')
const skillRecord = await skillProvider.get()
assert.ok(skillRecord.content.includes('pdf2epub_begin'), 'the body must name the page-service protocol')
assert.ok(!skillRecord.content.startsWith('---'), 'front matter must not leak into the body')
ok('1d bundled skill mounts and reads', `${skillList[0].name} — ${skillList[0].description.slice(0, 60)}…`)

/* The host rejects a canonical schema outside its enforced subset at
 * register time (docs/api-contracts.md §5), which a mocked registry cannot
 * catch — so check the same rules here. */
const SUBSET_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
const SUBSET_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
function assertSubsetSchema(node, at) {
  assert.ok(node !== null && typeof node === 'object' && !Array.isArray(node), `${at} must be a schema object`)
  for (const key of Object.keys(node)) assert.ok(SUBSET_KEYWORDS.has(key), `${at}.${key} is outside the host's schema subset`)
  // A node is either typed or a `oneOf` union; the host accepts both.
  if (!('type' in node) && !('oneOf' in node)) assert.fail(`${at} must declare a type or a oneOf`)
  if ('type' in node) assert.ok(SUBSET_TYPES.includes(node.type), `${at}.type is not a supported type`)
  if ('required' in node) {
    assert.ok(Array.isArray(node.required) && node.required.every(entry => typeof entry === 'string'), `${at}.required must be a string array`)
    for (const key of node.required) assert.ok(Object.hasOwn(node.properties ?? {}, key), `${at}.required names undeclared "${key}"`)
  }
  if ('additionalProperties' in node) assert.ok(typeof node.additionalProperties === 'boolean')
  for (const [key, child] of Object.entries(node.properties ?? {})) assertSubsetSchema(child, `${at}.properties.${key}`)
  if ('items' in node) assertSubsetSchema(node.items, `${at}.items`)
  if ('oneOf' in node) {
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${at}.oneOf needs at least two branches`)
    for (const [index, child] of node.oneOf.entries()) assertSubsetSchema(child, `${at}.oneOf[${index}]`)
  }
}
for (const tool of recorded.tools) assertSubsetSchema(tool.output.schema, `${tool.name}.output.schema`)
ok('1e every output.schema stays inside the host-enforced JSON Schema subset')

await assert.rejects(() => byName.get('pdf2epub_begin').execute({}, {}), /"input"/)
await assert.rejects(
  () => byName.get('pdf2epub_begin').execute({ input: path.join(ROOT, '.out', 'does-not-exist.pdf') }, {}),
  /PDF not found/,
)
ok('1f begin validates its arguments and surfaces a missing PDF')

await assert.rejects(
  () => byName.get('pdf2epub_status').execute({ runId: 'not-a-run' }, {}),
  /not a run id/,
)
ok('1g status refuses a token that begin did not issue')

await assert.rejects(
  () => byName.get('pdf2epub_page').execute({ runId: 'not-a-run' }, {}),
  /"page" or "pages"/,
)
await assert.rejects(
  () => byName.get('pdf2epub_page').execute({ runId: 'not-a-run', page: 1, pages: [1] }, {}),
  /not both/,
)
ok('1h page takes exactly one of "page" / "pages"')

/* 2. the route table ------------------------------------------------------ */

assert.deepEqual(recorded.routes.map(route => route.path), [EPUB], 'only the .epub reader may register a route')
const route = recorded.routes[0]
assert.equal(route.kind, 'exact')
assert.equal(typeof route.resource, 'function', 'the reader is a Fetch resource')
assert.equal(typeof route.handler, 'undefined', 'no POST handler may survive')
ok('2  exactly one route registers, the .epub reader', route.path)

assert.deepEqual(plugin.inject.includes('jobs'), false, 'index.js must not inject the jobs service')
assert.equal('jobs' in ctx, false)
ok('2b index.js does not inject "jobs", and the context has none', `inject = ${plugin.inject.join(', ')}`)

/* 3. the fence ------------------------------------------------------------ */

const empty = await invoke(route, { headers: {}, url: 'http://example/whatever' })
assert.equal(empty.status, 403)
ok('3  an untrusted request is refused before anything else')

const untrustedHost = await invoke(route, { headers: { host: 'evil.example' }, url: `http://evil.example${EPUB}?path=x` })
assert.equal(untrustedHost.status, 403)
ok('4  a non-loopback Host is refused too', 'Host: evil.example -> 403')

/* 4. the reader's own gates ----------------------------------------------- */

const missing = await invoke(routeOf(EPUB), trusted(`${EPUB}?path=${encodeURIComponent(path.join(ROOT, '.out', 'no-such-book.epub'))}`))
assert.ok(missing.status === 404 || missing.status === 400, `missing file answered ${missing.status}`)
ok('5  a missing .epub answers 404/400 rather than throwing', `status ${missing.status}`)

const wrongSuffix = await invoke(routeOf(EPUB), trusted(`${EPUB}?path=${encodeURIComponent(path.join(ROOT, '.out', 'not-a-book.txt'))}`))
assert.equal(wrongSuffix.status, 400, 'a non-.epub path must be refused by the suffix gate')
ok('6  a non-.epub path is refused', wrongSuffix.body)

/* ------------------------------------------------------------------------- */

console.log('')
console.log(`ALL CHECKS PASSED (${passed} assertions)`)
