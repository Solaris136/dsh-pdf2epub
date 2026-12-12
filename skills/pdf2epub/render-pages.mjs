#!/usr/bin/env node
/* Render PDF pages to PNG, and write the manifest `ocr-source.py` eats.
 *
 * The skill used to say `node -e ...` and leave the page images to the reader,
 * which is not a pipeline: every OCR engine below (PaddleOCR's cloud API
 * included) starts from a rendered page, and a book is hundreds of them. This
 * is the missing first step - deterministic, no models, no network.
 *
 *   node skills/pdf2epub/render-pages.mjs --pdf book.pdf --out work/png \
 *        --pages 1-8 --manifest work/pages.json
 *
 * Manifest:
 *   {"version": 1, "pdf": "...", "dpi": 200, "pages": [
 *      {"page": 1, "png": "...", "width": 1654, "height": 2339, "bytes": 412345, "dpi": 200}
 *   ]}
 *
 * `dpi` is recorded per page because a page whose longest edge would blow past
 * `--max-edge` (or whose PNG would blow past `--max-bytes`, which is what the
 * cloud APIs reject) is re-rendered smaller rather than upsampled later.
 * `ocr-source.py` turns a line box height into points with this number, so a
 * shrunk page carries its own.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as mupdf from 'mupdf'

const USAGE = `usage: render-pages.mjs --pdf <file.pdf> --out <dir> [options]

  --pdf <path>       PDF to render (required)
  --out <dir>        directory for the PNGs (required, created if missing)
  --pages <expr>     pages to render, e.g. "1-8,12,30-35"; default: the whole file
  --manifest <path>  write the manifest JSON here; default <out>/pages.json
  --dpi <n>          render DPI, 72-400; default 200 (accuracy/size sweet spot)
  --max-edge <px>    shrink a page whose longest edge exceeds this; default 4000
  --max-bytes <n>    shrink a page whose PNG exceeds this; default 3500000
  --json             also print the manifest to stdout
  --help             this text
`

const DEFAULTS = { dpi: 200, maxEdge: 4000, maxBytes: 3_500_000 }

/** Parse `1-5,31-35,73` into 1-based page numbers, or null meaning "everything". */
function parsePages(expression, total) {
  const text = String(expression ?? '').trim()
  if (text === '' || /^(all|\*)$/i.test(text)) return null
  const pages = []
  for (const part of text.split(',')) {
    const piece = part.trim()
    if (piece === '') continue
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(piece)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (from < 1 || to < from || to > total) {
        throw new Error(`page range "${piece}" is outside 1..${total}`)
      }
      for (let page = from; page <= to; page += 1) pages.push(page)
      continue
    }
    if (!/^\d+$/.test(piece)) throw new Error(`cannot read the page expression near "${piece}"`)
    const page = Number(piece)
    if (page < 1 || page > total) throw new Error(`page ${page} is outside 1..${total}`)
    pages.push(page)
  }
  if (pages.length === 0) throw new Error('the page expression selected no pages')
  return [...new Set(pages)].sort((left, right) => left - right)
}

function parseArgs(argv) {
  const args = { ...DEFAULTS }
  const take = (index, name) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`)
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    switch (flag) {
      case '--pdf': args.pdf = take(index, flag); index += 1; break
      case '--out': args.out = take(index, flag); index += 1; break
      case '--pages': args.pages = take(index, flag); index += 1; break
      case '--manifest': args.manifest = take(index, flag); index += 1; break
      case '--dpi': args.dpi = Number(take(index, flag)); index += 1; break
      case '--max-edge': args.maxEdge = Number(take(index, flag)); index += 1; break
      case '--max-bytes': args.maxBytes = Number(take(index, flag)); index += 1; break
      case '--json': args.json = true; break
      case '--help': case '-h': args.help = true; break
      default: throw new Error(`unknown option ${flag}`)
    }
  }
  return args
}

/** Write JSON atomically: a half-written manifest would be read as a whole one. */
function writeJsonAtomic(filePath, payload) {
  const temporary = `${filePath}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`)
  renameSync(temporary, filePath)
}

/**
 * Render one page, shrinking it until it fits the edge and byte ceilings.
 *
 * Cloud OCR rejects oversized uploads, and re-rendering at a smaller scale is
 * sharper than downscaling the bitmap after the fact - the same trade the
 * plugin's own `renderPage` makes for its long-edge cap.
 *
 * @returns {{png: Buffer, width: number, height: number, dpi: number}}
 */
function renderOne(doc, index, args) {
  let page
  try {
    page = doc.loadPage(index)
  } catch (error) {
    throw new Error(`page ${index + 1} cannot be loaded: ${error.message}`)
  }
  let pixmap
  try {
    let scale = args.dpi / 72
    let output = null
    for (let attempt = 0; attempt < 6; attempt += 1) {
      let candidate
      try {
        candidate = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
        const png = Buffer.from(candidate.asPNG())
        output = {
          png,
          width: candidate.getWidth(),
          height: candidate.getHeight(),
          dpi: Math.round(scale * 72 * 100) / 100,
        }
      } finally {
        try { candidate?.destroy() } catch { /* teardown must not mask the failure */ }
      }
      const longest = Math.max(output.width, output.height)
      if (longest > args.maxEdge) {
        const shrunk = scale * (args.maxEdge / longest)
        if (shrunk > 0 && shrunk < scale) { scale = shrunk; continue }
      }
      if (output.png.length > args.maxBytes && scale > 0.5) {
        scale *= 0.8
        continue
      }
      break
    }
    return output
  } finally {
    try { pixmap?.destroy() } catch { /* see above */ }
    try { page.destroy() } catch { /* see above */ }
  }
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`render-pages: ${error.message}\n\n${USAGE}`)
    return 2
  }
  if (args.help) {
    process.stdout.write(USAGE)
    return 0
  }
  if (!args.pdf || !args.out) {
    process.stderr.write(`render-pages: --pdf and --out are required\n\n${USAGE}`)
    return 2
  }
  if (!Number.isFinite(args.dpi) || args.dpi < 72 || args.dpi > 400) {
    process.stderr.write('render-pages: --dpi must be 72..400\n')
    return 2
  }
  if (!existsSync(args.pdf)) {
    process.stderr.write(`render-pages: no such PDF: ${args.pdf}\n`)
    return 2
  }

  let doc
  try {
    doc = mupdf.Document.openDocument(readFileSync(args.pdf), 'application/pdf')
  } catch (error) {
    process.stderr.write(`render-pages: cannot open ${args.pdf}: ${error.message}\n`)
    return 1
  }

  try {
    const total = doc.countPages()
    if (!total) throw new Error('the PDF has no pages')
    const selection = parsePages(args.pages, total) ?? Array.from({ length: total }, (_, i) => i + 1)
    mkdirSync(args.out, { recursive: true })
    const manifestPath = path.resolve(args.manifest ?? path.join(args.out, 'pages.json'))
    const manifest = { version: 1, pdf: path.resolve(args.pdf), dpi: args.dpi, pages: [] }

    for (const page of selection) {
      const rendered = renderOne(doc, page - 1, args)
      const pngPath = path.resolve(args.out, `page-${String(page).padStart(5, '0')}.png`)
      writeFileSync(pngPath, rendered.png)
      manifest.pages.push({
        page,
        png: pngPath,
        width: rendered.width,
        height: rendered.height,
        bytes: rendered.png.length,
        dpi: rendered.dpi,
      })
    }

    mkdirSync(path.dirname(manifestPath), { recursive: true })
    writeJsonAtomic(manifestPath, manifest)
    process.stdout.write(
      `render-pages: ${manifest.pages.length} page(s) -> ${path.resolve(args.out)}`
      + ` (dpi ${manifest.pages[0]?.dpi ?? args.dpi})\nmanifest: ${manifestPath}\n`,
    )
    if (args.json) process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`render-pages: ${error.message}\n`)
    return 1
  } finally {
    try { doc.destroy() } catch { /* teardown must not mask the real failure */ }
  }
}

process.exit(main())
