#!/usr/bin/env node
/**
 * 一次 pdf2epub 批量运行的报告摘要，外加「下一批转哪几页」。
 *
 * 用法：
 *   node report-summary.mjs <book.report.json> [--batch 40] [--from 73]
 *
 * 为什么要它：一本书分 20 批转的时候，每批之间最要紧的三个问题是「这批成了吗」
 * 「哪些页要重试」「下一批从哪开始」，答案都在 report.json 里，但那是两千行
 * JSON。这个脚本只做一件事：把这三个答案打印成几行。
 *
 * 输出里的数字全部来自报告本身，脚本不推测、不补全：报告缺字段就打印
 * (unknown)，而不是猜一个看起来合理的值。
 */

import fs from 'node:fs'

/** 默认批次大小：一次工具调用的页数。 */
const DEFAULT_BATCH = 40

/**
 * 解析命令行。
 *
 * @param {string[]} argv - `process.argv.slice(2)`。
 * @returns {{ file: string | null, batch: number, from: number | null, error: string | null }}
 */
function parseArgs(argv) {
  /** @type {{ file: string | null, batch: number, from: number | null, error: string | null }} */
  const out = { file: null, batch: DEFAULT_BATCH, from: null, error: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--batch' || arg === '--from') {
      const value = Number(argv[index + 1])
      if (!Number.isFinite(value) || value <= 0) {
        out.error = `${arg} 需要一个正数`
        return out
      }
      if (arg === '--batch') out.batch = Math.floor(value)
      else out.from = Math.floor(value)
      index += 1
      continue
    }
    if (arg.startsWith('-')) {
      out.error = `未知参数 ${arg}`
      return out
    }
    if (out.file !== null) {
      out.error = `只接受一个报告路径，多出来的是 ${arg}`
      return out
    }
    out.file = arg
  }
  if (out.file === null) out.error = '缺少报告路径'
  return out
}

/** 千分位。@param {number} value - 计数。@returns {string} */
const num = value => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '(unknown)')

/** 毫秒 → `12m 34s`。@param {number} ms - 时长。@returns {string} */
function duration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '(unknown)'
  const total = Math.round(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds}s`
  const hours = Math.floor(minutes / 60)
  if (hours === 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * 把页码数组压成 `1-40,73` 这样的表达式。
 *
 * @param {number[]} pages - 升序页码。
 * @returns {string} 页码表达式，空数组给空串。
 */
function pageExpression(pages) {
  const sorted = [...new Set(pages)].sort((left, right) => left - right)
  const parts = []
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index]
    let end = start
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1
      end = sorted[index]
    }
    parts.push(start === end ? String(start) : `${start}-${end}`)
  }
  return parts.join(',')
}

/**
 * 一页失败的一句话说明。
 *
 * @param {any} page - 报告里的逐页记录。
 * @returns {string} `73（transport）429 Too Many Requests`
 */
function failureLine(page) {
  const reason = typeof page.failure === 'string' ? page.failure : 'unknown'
  const detail = typeof page.error === 'string' && page.error !== '' ? ` ${page.error.slice(0, 120)}` : ''
  return `${page.page}（${reason}）${detail}`
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error !== null) {
    console.error(`report-summary: ${args.error}`)
    console.error('用法：node report-summary.mjs <book.report.json> [--batch 40] [--from 73]')
    process.exitCode = 2
    return
  }
  let report
  try {
    report = JSON.parse(fs.readFileSync(String(args.file), 'utf8'))
  } catch (error) {
    console.error(`report-summary: 读不了 ${args.file}：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }

  const book = report.book ?? {}
  const stats = report.stats ?? {}
  const tokens = report.tokens ?? {}
  const selection = report.selection ?? null
  const pages = Array.isArray(report.pages) ? report.pages : []
  const byPage = Array.isArray(tokens.byPage) ? tokens.byPage : []

  const documentPages = typeof book.pages === 'number' ? book.pages : 0
  const selected = Array.isArray(selection?.resolved) ? selection.resolved : []
  const covered = selected.length > 0 ? selected.length : (typeof book.pagesSelected === 'number' ? book.pagesSelected : 0)
  const cachedCount = byPage.filter(entry => entry?.cached === true).length

  console.log('')
  console.log(`《${book.title ?? '(无标题)'}》  文档 ${num(documentPages)} 页 · 本次 ${num(covered)} 页 · ${num(book.chapters)} 章`)
  console.log(`目录：${book.directory ?? '(unknown)'}`)
  console.log('')
  console.log(`转写：${num(stats.pagesTranscribed)} 页（文本层 ${num(stats.pagesFromTextLayer)}，复核 ${num(stats.pagesCrossReviewed)}）`
    + ` · 降级 ${num(stats.pagesDegraded)} · 失败 ${num(stats.pagesFailed)} · 空白 ${num(stats.pagesBlank)}`)
  console.log(`块：${num(stats.blocks)}（丢弃 ${num(stats.blocksDropped)}，插图 ${num(stats.figuresExtracted)}）`)
  // Agent-driven runs cannot see model usage: transcription happened in the
  // caller's sessions, so the report's counters stay at zero by design.
  const tokensObservable = typeof tokens.total === 'number' && tokens.total > 0
  console.log(tokensObservable
    ? `token：输入 ${num(tokens.input)} · 输出 ${num(tokens.output)} · 合计 ${num(tokens.total)} · 调用 ${num(tokens.calls)}`
    : 'token：不可观测（转写在 agent 会话里，报告的计数器为 0；用每页字符数做质量检查）')
  console.log(`耗时：${duration(report.timing?.totalMs)} · 装配时页缓存 ${num(cachedCount)} 页 / 本次选中 ${num(pages.length)} 页`)
  if (Array.isArray(report.models?.reviewers) && report.models.reviewers.length > 0) {
    console.log(`模型：${report.models.primary ?? '(unknown)'} + 复核 ${report.models.reviewers.join(', ')}`)
  }

  const failed = pages.filter(page => typeof page?.failure === 'string' && page.failure !== '' && page.failure !== 'blank-page')
  if (failed.length > 0) {
    console.log('')
    console.log(`失败页 ${failed.length} 个（不写缓存，重跑即可）：`)
    for (const page of failed.slice(0, 8)) console.log(`  · ${failureLine(page)}`)
    if (failed.length > 8) console.log(`  · ……还有 ${failed.length - 8} 个，重试表达式已覆盖全部`)
    console.log(`  重试：pages:"${pageExpression(failed.map(page => page.page))}"`)
  }

  const warnings = Array.isArray(report.warnings) ? report.warnings : []
  if (warnings.length > 0) {
    console.log('')
    console.log(`warnings（${warnings.length}）：`)
    for (const line of warnings.slice(0, 6)) console.log(`  · ${String(line).slice(0, 220)}`)
    if (warnings.length > 6) console.log(`  · ……还有 ${warnings.length - 6} 条，见报告`)
  }

  console.log('')
  if (selection === null) {
    console.log('本次是全量运行（没有 pages 选择），没有「下一批」可算。')
    return
  }
  const last = selected.length > 0 ? Math.max(...selected) : 0
  const start = args.from ?? last + 1
  if (start > documentPages) {
    console.log(`已覆盖到第 ${num(last)} 页（全书 ${num(documentPages)} 页）。`)
    console.log(`收尾：pdf2epub_begin(pages:"1-${documentPages}")，再 pdf2epub_assemble —— 全命中缓存，零模型调用。`)
    return
  }
  const end = Math.min(documentPages, start + args.batch - 1)
  const remaining = Math.max(0, documentPages - last)
  console.log(`下一批：pdf2epub_begin(pages:"${start}-${end}")  （剩余 ${num(remaining)} 页，每批 ${num(args.batch)} 页 ≈ ${Math.ceil(remaining / args.batch)} 批）`)
  console.log(`本轮合计覆盖到第 ${num(Math.min(documentPages, end))} 页。`)
  if (failed.length > 0) {
    // A page expression can carry the new pages and the failed ones together;
    // the page cache is not keyed by the batch, so retries ride along free.
    const retry = pageExpression(failed.map(page => page.page))
    const withRetry = start <= end ? `${retry},${start}-${end}` : retry
    console.log(`带上重试一起转：pages:"${withRetry}"`)
  }
  if (remaining > 0) {
    console.log('全部转完后：pdf2epub_begin(pages:"1-' + documentPages + '") + pdf2epub_assemble 收尾（零模型调用）。')
  }
}

main()
