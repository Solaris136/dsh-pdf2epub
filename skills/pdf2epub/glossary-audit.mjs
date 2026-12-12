#!/usr/bin/env node
/**
 * 用书自带的「索引/译名对照」当词表，审一遍正文里的专名。
 *
 * 用法：
 *   node glossary-audit.mjs <pages 缓存目录> [--index 727-746] [--min 3] [--limit 60] [--fix]
 *
 * 为什么要它：一页一页看图转录，错得最多的不是句子，是译名里那一个形近字
 * （`米儿儺` / `米儿咋` 之于 `米儿咱`，`帖木里` 之于 `帖木儿`）。这类书几乎都
 * 带译名对照表，表里写的就是全书认的写法——那是作者给的词表，不是我们猜的。
 *
 * 这个脚本不调用任何模型：它把索引里的名字拆成 `·` 分隔的词条，再拿正文里
 * `·` 连接的人名/地名比对，只报「全书只出现一次、且与索引词条差一个字符」的
 * 那几种，最后可选地把它们改回去。
 *
 * 两件事必须说清楚：
 *   1. 它只判译名，不判句子。正文里的错字、漏行，它一概看不见。
 *   2. 两个字的词条判不准（`雅克` 与 `伯克` 也只差一个字符，但那是两个人），
 *      所以默认只查三个字以上的词条；两字的只列出来，不自动改。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 一页缓存文件的名字：五位页号 + .json（由插件写死）。 */
const PAGE_FILE = /^(\d{5})\.json$/

/** 页眉页脚页码：不参与正文统计。 */
const FURNITURE = new Set(['header', 'footer', 'page-number', 'watermark'])

/** 人名地名的分隔符。 */
const SEPARATOR = '·'

/** 索引条目末尾的页码串：`,17ab,18a`、`;185a`、` 97`。 */
const PAGE_REFS = /[,，;；]\s*\d{1,4}[a-z*]?(?:\s*[,，;；]\s*\d{1,4}[a-z*]?)*\s*$/

const CJK = /[\u4e00-\u9fff]/

/** 解析命令行。 */
function parseArgs(argv) {
  const out = { dir: null, index: null, min: 3, limit: 60, fix: false, only: null, error: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--fix') {
      out.fix = true
      continue
    }
    if (arg === '--only') {
      const raw = argv[i + 1]
      i += 1
      out.only = String(raw ?? '').split(/[,，]/).map((token) => token.trim()).filter(Boolean)
      if (out.only.length === 0) {
        out.error = '--only 需要至少一个词条，例如 --only 米儿儺,米儿咋'
        return out
      }
      continue
    }
    if (arg === '--index' || arg === '--min' || arg === '--limit') {
      const raw = argv[i + 1]
      i += 1
      if (arg === '--index') {
        const match = /^(\d+)-(\d+)$/.exec(raw ?? '')
        if (match === null) {
          out.error = '--index 需要形如 727-746 的页段'
          return out
        }
        out.index = [Number(match[1]), Number(match[2])]
        continue
      }
      const value = Number(raw)
      if (!Number.isFinite(value) || value <= 0) {
        out.error = `${arg} 需要一个正数`
        return out
      }
      if (arg === '--min') out.min = Math.floor(value)
      else out.limit = Math.floor(value)
      continue
    }
    if (arg.startsWith('-')) {
      out.error = `未知参数 ${arg}`
      return out
    }
    if (out.dir !== null) {
      out.error = '只接受一个缓存目录'
      return out
    }
    out.dir = arg
  }
  if (out.dir === null) out.error = '缺少 pages 缓存目录'
  return out
}

/** 读一页缓存。 */
function readPage(dir, filename) {
  const raw = fs.readFileSync(path.join(dir, filename), 'utf8')
  return JSON.parse(raw)
}

/** 一页里参与正文的块。 */
function bodyBlocks(record) {
  const blocks = record?.page?.blocks
  return Array.isArray(blocks) ? blocks.filter((block) => !FURNITURE.has(block.type)) : []
}

/**
 * 找出索引页：书末连续若干页里，半数以上是 `toc` 块。
 *
 * 不写死页号，因为换一本书页号就变了；`--index` 是留给「自动识别不对」时的
 * 手动覆盖。
 */
function detectIndexPages(pages) {
  const tocHeavy = new Set()
  for (const [page, blocks] of pages) {
    const kept = blocks.filter((block) => block.text?.trim())
    if (kept.length === 0) continue
    const toc = kept.filter((block) => block.type === 'toc').length
    if (toc > 0 && toc / kept.length >= 0.5) tocHeavy.add(page)
  }
  if (tocHeavy.size === 0) return null
  const last = Math.max(...tocHeavy)
  let first = last
  while (tocHeavy.has(first - 1)) first -= 1
  return [first, last]
}

/** 索引里的一条条目 → 译文名（去掉拉丁部分、描述、页码）。 */
function entryName(text) {
  const stripped = String(text ?? '').replace(PAGE_REFS, '').trim()
  const start = CJK.exec(stripped)?.index
  if (start === undefined) return ''
  const chinese = stripped.slice(start)
  return chinese.split(/[,，、;；:：]/)[0].replace(/[（(].*?[）)]/g, '').trim()
}

/** 一个词条拆成 `·` 分隔的部分。 */
function splitParts(name) {
  return name.split(SEPARATOR).map((part) => part.trim()).filter((part) => part.length >= 2 && part.length <= 7)
}

/** 编辑距离是否恰好为 1。 */
function oneEditApart(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) {
    let diff = 0
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1
    return diff === 1
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  let i = 0
  let j = 0
  let skipped = false
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i += 1
      j += 1
      continue
    }
    if (skipped) return false
    skipped = true
    j += 1
  }
  return true
}

/** 打印一行可读的结果。 */
function line(text) {
  process.stdout.write(`${text}\n`)
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error !== null) {
    process.stderr.write(`glossary-audit: ${args.error}\n`)
    return 2
  }
  const files = fs.readdirSync(args.dir).filter((name) => PAGE_FILE.test(name)).sort()
  if (files.length === 0) {
    process.stderr.write(`glossary-audit: ${args.dir} 里没有页缓存\n`)
    return 2
  }
  const pages = new Map()
  for (const filename of files) {
    const record = readPage(args.dir, filename)
    pages.set(Number(PAGE_FILE.exec(filename)[1]), bodyBlocks(record))
  }

  const range = args.index ?? detectIndexPages(pages)
  if (range === null) {
    process.stderr.write('glossary-audit: 没找到像索引的页，用 --index 指定页段\n')
    return 2
  }
  const [first, last] = range

  // 词表：索引里出现 >=3 次的 `·` 分段才算「全书认的写法」。
  const glossary = new Map()
  for (const [page, blocks] of pages) {
    if (page < first || page > last) continue
    for (const block of blocks) {
      if (block.type !== 'toc') continue
      for (const part of splitParts(entryName(block.text))) {
        glossary.set(part, (glossary.get(part) ?? 0) + 1)
      }
    }
  }
  const canonical = [...glossary].filter(([, count]) => count >= 3).map(([name]) => name)

  // 正文：只看 `·` 连接的专名里的分段，单字词不参与。
  const seen = new Map()
  for (const [page, blocks] of pages) {
    if (page >= first && page <= last) continue
    for (const block of blocks) {
      const text = block.text ?? ''
      if (!text.includes(SEPARATOR)) continue
      for (const part of splitParts(text.replace(/[^\u4e00-\u9fff·]/g, SEPARATOR))) {
        const entry = seen.get(part) ?? { count: 0, pages: [] }
        entry.count += 1
        if (entry.pages.length < 4) entry.pages.push(page)
        seen.set(part, entry)
      }
    }
  }

  /** 以某个规范名开头/结尾的分段，是名字前面粘了动词，不是另一个写法。 */
  const glued = (token) => canonical.some((name) => name !== token
    && (token.startsWith(name) || token.endsWith(name)))

  const suspects = []
  for (const [token, entry] of seen) {
    if (entry.count !== 1) continue
    if (glossary.has(token)) continue
    if (glued(token)) continue
    for (const name of canonical) {
      if (name.length < args.min || glued(name)) continue
      if (!oneEditApart(token, name)) continue
      suspects.push({ token, name, indexCount: glossary.get(name), page: entry.pages[0] })
      break
    }
  }
  suspects.sort((left, right) => right.name.length - left.name.length || right.indexCount - left.indexCount)

  line(`索引页：${first}-${last}，词条 ${glossary.size} 个（重复 >=3 的 ${canonical.length} 个）`)
  line(`正文专名分段：${seen.size} 个；候选 ${suspects.length} 个（只列 >=${args.min} 字、全书只出现一次的）`)
  if (suspects.length === 0) return 0

  for (const suspect of suspects.slice(0, args.limit)) {
    line(`  ${suspect.token} -> ${suspect.name}   索引 ${String(suspect.indexCount).padStart(3)} 次   第 ${suspect.page} 页`)
  }
  if (suspects.length > args.limit) line(`  …… 还有 ${suspects.length - args.limit} 个，用 --limit 调大`)

  if (!args.fix) {
    line('')
    line('这是候选，不是判决：脚本只比较字形，不懂文义。挑出确认的那些，用 --fix --only a,b 改写。')
    return 0
  }
  const chosen = []
  for (const wanted of args.only ?? []) {
    const [token, name] = wanted.includes('=') ? wanted.split('=').map((part) => part.trim()) : [wanted, '']
    if (name !== '') {
      // 显式成对给出时不再要求它还在候选里：候选只覆盖「被标点隔开的」那些，
      // 名字后面直接跟动词时（`…·米儿儺率领…`）它根本进不了候选。
      chosen.push({ token, name })
      continue
    }
    const suspect = suspects.find((row) => row.token === token)
    if (suspect !== undefined) chosen.push({ token: suspect.token, name: suspect.name })
  }
  if (chosen.length === 0) {
    line('')
    line(`--fix 只改 --only 点名的词条；候选里没有一个叫 ${(args.only ?? []).join(',') || '(空)'}。`)
    line('要改候选以外的词条，写成 --only 旧词=新词。')
    return 1
  }

  // 改写：三个字以上的词条整篇替换——它根本不是本书用的写法，出现几次都是错的；
  // 两个字的词条只替换两侧不是汉字的位置，因为短词容易被相邻的动词粘成假词。
  let changed = 0
  for (const page of pages.keys()) {
    const filename = `${String(page).padStart(5, '0')}.json`
    const record = readPage(args.dir, filename)
    let touched = false
    for (const block of record.page.blocks ?? []) {
      if (typeof block.text !== 'string') continue
      let text = block.text
      for (const suspect of chosen) {
        const pattern = suspect.token.length >= 3
          ? new RegExp(escapeRegExp(suspect.token), 'g')
          : new RegExp(`(?<![\\u4e00-\\u9fff])${escapeRegExp(suspect.token)}(?![\\u4e00-\\u9fff])`, 'g')
        text = text.replace(pattern, suspect.name)
      }
      if (text !== block.text) {
        block.text = text
        touched = true
      }
    }
    if (!touched) continue
    record.page.chars = (record.page.blocks ?? [])
      .filter((block) => !FURNITURE.has(block.type))
      .reduce((sum, block) => sum + String(block.text ?? '').replace(/\s+/g, '').length, 0)
    fs.writeFileSync(path.join(args.dir, filename), JSON.stringify(record))
    changed += 1
  }
  line('')
  line(`已改写 ${changed} 页缓存（${chosen.map((suspect) => `${suspect.token}->${suspect.name}`).join('、')}）；`)
  line('重新 pdf2epub_assemble 即可生效——不调模型、不花钱。')
  return 0
}

/** 把字符串转成可以放进正则的字面量。 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

process.exitCode = main()
