// Self-check for client.js: the loader contract, and the ONE registration the
// plugin still makes — the `.epub` document preview.
//
// The sidebar panel was retired (conversion runs through the `pdf2epub_*` page
// tools and skill, not through a click). This file therefore fails loudly if a
// `main` / `sidebar.panellist` registration ever comes back without a decision
// to ship the UI again, and it proves the reader still registers with an id, a
// title and the `.epub` extension.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CLIENT = path.join('dist', 'client.js')
const SOURCE = readFileSync(path.join(ROOT, CLIENT), 'utf8')

const results = []
const check = (label, fn) => {
  try {
    fn()
    results.push(`PASS ${label}`)
  } catch (error) {
    results.push(`FAIL ${label}: ${error.message}`)
    throw error
  }
}

/**
 * Load `client.js` in a fresh VM context and run its `apply`.
 *
 * @param {{ previews?: boolean }} [options] - `previews` serves a
 *   `ctx.documentPreviews` stub, so the preview half of `apply` runs.
 * @returns the loader call, the plugin object, and what `apply` recorded.
 */
function boot(options: { previews?: boolean } = {}) {
  /** Minimal platform `react`: enough for module evaluation, and to render one tree once. */
  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    useState: (value: any) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useRef: (value: any) => ({ current: value === undefined ? null : value }),
    useCallback: (fn: any) => fn,
    useMemo: (fn: any) => fn(),
    Fragment: 'Fragment',
  }
  const required = []
  const loadCalls = []
  const sandbox = {
    window: {
      __ModuleLoader__: { load(spec) { loadCalls.push(spec) } },
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
    },
    document: { documentElement: {} },
    fetch: async () => {
      throw new Error('fetch must not be called during registration')
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    HTMLElement: class HTMLElement {},
    console,
  }
  runInNewContext(SOURCE, sandbox, { filename: CLIENT })
  assert.equal(loadCalls.length, 1, 'window.__ModuleLoader__.load must be called exactly once')
  const plugin = loadCalls[0].factory(specifier => {
    required.push(specifier)
    if (specifier === 'react') return react
    throw new Error(`client.js required a module outside the platform table: ${specifier}`)
  })

  const registrations = []
  const previews = []
  const effects = []
  const disposers = []
  /** The two members of `ctx.documentPreviews` this plugin touches. */
  const previewService = {
    register(meta) {
      previews.push(meta)
      return () => {}
    },
  }
  const ctx = {
    effect(execute, label) {
      effects.push(label)
      const dispose = execute()
      assert.equal(typeof dispose, 'function', `effect "${label}" must return a disposer`)
      disposers.push(dispose)
      return () => {}
    },
    // `ctx.inject` is how the browser half waits for the configForms service; the
    // stub runs the child immediately, like a Host that already serves it.
    inject(names, callback) {
      return callback(ctx)
    },
    // The bundle page reads its form from `configForms` during the first render,
    // so the stub answers for this bundle's entry id and nothing else.
    configForms: {
      get(id: string) {
        return id === 'dsh-pdf2epub'
          ? {
            getSnapshot: () => ({ status: 'ready', value: {}, revision: 1, writable: true }),
            mutate: async () => true,
          }
          : undefined
      },
    },
    locale: {
      registered: [],
      register(namespace, dictionaries) {
        this.registered.push({ namespace, dictionaries })
        return () => {}
      },
      bind() {
        return key => key
      },
    },
    slots: {
      injections: [],
      inject(name, callback) {
        this.injections.push(name)
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    // `clientService()` reads a plain own property; `undefined` is the
    // documented "previews not installed" case, which scenario 5 exercises.
    documentPreviews: options.previews === false ? undefined : previewService,
  }
  return { loadCalls, plugin, required, ctx, registrations, previews, effects, disposers }
}

/* ------------------------------------------------------------------ 1 / 2 */

const withPreview = boot()
const plugin = withPreview.plugin

check('1. __ModuleLoader__.load called once with id "dsh-pdf2epub"', () => {
  assert.equal(withPreview.loadCalls.length, 1)
  assert.equal(withPreview.loadCalls[0].id, 'dsh-pdf2epub')
  assert.equal(typeof withPreview.loadCalls[0].factory, 'function')
})

check('2. factory returns { name, inject, apply }', () => {
  assert.ok(plugin !== null && typeof plugin === 'object')
  assert.equal(plugin.name, 'pdf2epub-ui')
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots'])
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(withPreview.required, ['react'], 'only platform-table modules may be required')
})

/* ------------------------------------------------------- 3. no panel slots */

plugin.apply(withPreview.ctx)

check('3. apply registers no panel slot (the panel is retired)', () => {
  const names = withPreview.registrations.map(entry => entry.options.name)
  assert.deepEqual(
    names,
    ['sidebar.right.tab.document', 'plugins.bundle.config'],
    'the reader body and the bundle configuration page are the only slots',
  )
  assert.equal(names.includes('main'), false, 'the main panel slot must not be registered')
  assert.equal(names.includes('sidebar.panellist'), false, 'the sidebar entry must not be registered')
})

check('4. the reader body is the `.epub` preview, keyed and localised', () => {
  const body = withPreview.registrations[0]
  assert.equal(body.options.key, 'dsh-pdf2epub/epub')
  assert.equal(body.options.locale, 'pdf2epub')
  assert.equal(typeof body.component, 'function')
  const meta = withPreview.previews[0]
  assert.ok(meta !== undefined, 'ctx.documentPreviews.register must be called')
  // The arrays are created inside the VM realm, so they are copied before
  // `deepEqual`: the same structure from another realm is not reference-equal.
  assert.deepEqual([...meta.extensions], ['epub'])
  assert.deepEqual([...meta.binaryExtensions], ['epub'])
  assert.equal(meta.loading, 'renderer')
  assert.equal(typeof meta.title, 'function')
})

check('4b. no row configuration page, so the bundle row is not a button', () => {
  // The plugin manager renders a row's title as a button with a chevron only
  // while `plugins.row.config` has an occupant for `<package>#<row id>`. The form
  // lives on the bundle's page instead, so this absence is the feature: clicking
  // the row must not navigate to a second copy of it.
  assert.equal(
    withPreview.registrations.some(entry => entry.options.name === 'plugins.row.config'),
    false,
    'a row page would make the plugin manager turn the row into a navigable button',
  )
})

check('5. without a documentPreviews service the plugin still applies cleanly', () => {
  const bare = boot({ previews: false })
  assert.doesNotThrow(() => bare.plugin.apply(bare.ctx), 'a deployment without previews must not throw')
  // The settings page does not depend on the preview service, so it survives.
  assert.deepEqual(
    bare.registrations.map(entry => entry.options.name),
    ['plugins.bundle.config'],
    'only the preview half is skipped when previews are absent',
  )
  assert.ok(bare.effects.includes('pdf2epub: dictionaries'), 'the dictionaries still ride ctx.effect')
})

check('4c. the bundle page carries the same field, keyed by package name', () => {
  const bundle = withPreview.registrations.find(entry => entry.options.name === 'plugins.bundle.config')
  assert.ok(bundle !== undefined, 'the bundle page section must register')
  assert.equal(bundle.options.key, 'dsh-pdf2epub')
  assert.equal(bundle.options.locale, 'pdf2epub')
  assert.equal(typeof bundle.component, 'function')
})

/**
 * Walk one element tree the way a renderer would, calling function components
 * so a check can look at what a reader would actually get.
 *
 * @param node - element, array, text or `null`.
 * @param out - accumulated `{ tag, props, text }` rows.
 * @returns the rows.
 */
function renderTree(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) renderTree(child, out)
    return out
  }
  if (typeof node !== 'object') {
    out.push({ tag: '#text', props: {}, text: String(node) })
    return out
  }
  if (typeof node.type === 'function') {
    renderTree(node.type(node.props), out)
    return out
  }
  out.push({ tag: node.type, props: node.props ?? {}, text: '' })
  renderTree(node.children, out)
  return out
}

check('4d. the configuration page renders the guide site as a clickable link', () => {
  const page = withPreview.registrations[1].component as (props: any) => any
  const nodes = renderTree(page({
    view: 'page',
    form: { state: { status: 'ready', value: {}, revision: 1, writable: true }, mutate: async () => true },
  }))
  const links = nodes.filter(node => node.tag === 'a')
  assert.equal(links.length, 1, 'the site bar must render exactly one link')
  assert.match(
    String(links[0].props.href),
    /^https:\/\/aistudio\.baidu\.com\/paddleocr$/i,
    'the link must open the OCR model API application page',
  )
  assert.equal(links[0].props.target, '_blank', 'the link must open in a new tab')
  assert.match(String(links[0].props.rel), /noopener/, 'a new tab must not keep an opener handle')
  // A `dl` row means the address carries a label instead of floating on its own.
  assert.equal(nodes.filter(node => node.tag === 'dt').length, 1, 'the site row must carry one label')
  assert.equal(nodes.filter(node => node.tag === 'dd').length, 1, 'the site row must carry one value')
  const link = nodes.find(node => node.tag === '#text' && node.text.includes('aistudio.baidu.com/paddleocr'))
  assert.ok(link !== undefined, 'the link text must show the site address')
})

check('6. bundle is self-contained: no import, no relative require', () => {
  assert.ok(!/^\s*import\s/m.test(SOURCE), 'client.js must not use import statements')
  assert.ok(!/require\(\s*['"]\./.test(SOURCE), 'client.js must not require relative paths')
  assert.ok(!/require\(\s*['"](?!react['"])/.test(SOURCE), 'client.js must require nothing besides react')
})

console.log('--- dsh-pdf2epub client check ---')
for (const line of results) console.log(line)
console.log(`\nCLIENT OK (${results.length} checks)`)
