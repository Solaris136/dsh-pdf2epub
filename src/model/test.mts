/**
 * Unit tests for the pure model layer. Run with `node src/model/test.mjs`.
 *
 * Tests are registered first and run afterwards so a body may be async (the
 * Host bridge seam is promise-based); the body handle is what makes the
 * `normalizeBlock -> renderBlock` chain testable end to end, which is where the
 * table and list corruption used to hide.
 */

import assert from 'node:assert/strict'

import { countableCharacters, normalizeBlock, parsePageJson, stripToJson } from './blocks.js'
import {
  buildChapters,
  escapeHtml,
  findSuspectedTypos,
  flattenPages,
  looksLikeContinuation,
  pageCarriesRunningText,
  parseTocEntries,
  renderBlock,
  renderChapterHtml,
  renderTable,
  smartJoin,
  stripIllegalXml,
  tocLogicalLines,
} from './assemble.js'
import {
  characterSimilarity,
  checkPage,
  levenshtein,
  needsCrossReview,
  pickMedoid,
  resolvePageRecord,
} from './gate.js'
import { addUsage, emptyLedger, estimateTokens, normalizeUsage } from './usage.js'
import { blocksFromTextLayer } from './textblocks.js'

const queue = []
function test(name, body) {
  queue.push({ name, body })
}

/** The text a page record contributes to cross-review similarity. */
function pageText(page) {
  return page.blocks.map(block => block.text).join('\n')
}

/** A page record the sentinels accept as a parsed model reply. */
function pageRecord(blocks) {
  return { blocks, notes: '', raw: '{"blocks":[]}' }
}

/** One text-layer line with a box, the shape the rule-based path reads. */
function textLine(text, size, x, y, w = 200, h = 12) {
  return { text, size, x, y, w, h }
}

test('blocksFromTextLayer merges consecutive body lines into one paragraph', () => {
  const result = blocksFromTextLayer([{
    lines: [textLine('第一行文字', 10, 72, 100), textLine('第二行接着', 10, 72, 114)],
  }])
  assert.equal(result.blocks.length, 1)
  assert.equal(result.blocks[0].type, 'p')
  assert.equal(result.blocks[0].text, '第一行文字第二行接着')
})

test('blocksFromTextLayer turns a size jump into a heading', () => {
  const result = blocksFromTextLayer([{
    lines: [
      textLine('第一章 出发', 20, 72, 60),
      textLine('正文开始', 10, 72, 100),
      textLine('继续正文', 10, 72, 114),
    ],
  }])
  assert.deepEqual(result.blocks.map(block => block.type), ['h1', 'p'])
  assert.equal(result.blocks[0].text, '第一章 出发')
  assert.equal(result.blocks[1].text, '正文开始继续正文')
})

test('blocksFromTextLayer drops a running head and a folio', () => {
  const result = blocksFromTextLayer([{
    lines: [
      textLine('巴布尔回忆录', 8, 72, 40),
      textLine('正文第一行', 10, 72, 100),
      textLine('正文第二行', 10, 72, 114),
      textLine('12', 8, 300, 700),
    ],
  }])
  assert.equal(result.dropped, 2)
  assert.deepEqual(result.blocks.map(block => block.type), ['p'])
  assert.equal(result.blocks[0].text, '正文第一行正文第二行')
})

test('blocksFromTextLayer reads a numbered line as a section heading', () => {
  const result = blocksFromTextLayer([{
    lines: [
      textLine('一、总则', 10, 72, 100),
      textLine('本协议适用于双方。', 10, 72, 114),
    ],
  }])
  assert.deepEqual(result.blocks.map(block => block.type), ['h3', 'p'])
})

test('blocksFromTextLayer reads a grid of cell lines as a pipe table', () => {
  const rows = [100, 120].map(y => [72, 190, 300, 410].map((x, column) => textLine(`c${column}`, 10, x, y, 60)))
  const result = blocksFromTextLayer([{ lines: rows.flat() }])
  assert.deepEqual(result.blocks.map(block => block.type), ['table'])
  assert.ok(result.blocks[0].text.startsWith('| c0 | c1 | c2 | c3 |'))
  assert.ok(result.blocks[0].text.includes('\n| --- |'))
})

test('blocksFromTextLayer falls back to one paragraph per block without boxes', () => {
  const result = blocksFromTextLayer([
    { lines: [{ text: '甲', size: 10 }, { text: '乙', size: 10 }] },
    { lines: [{ text: '丙', size: 10 }] },
  ])
  assert.equal(result.measured, false)
  assert.deepEqual(result.blocks.map(block => block.text), ['甲乙', '丙'])
})

test('stripToJson removes fences and prose', () => {
  const raw = 'here you go:\n```json\n{"blocks":[]}\n```\nthanks'
  assert.equal(stripToJson(raw), '{"blocks":[]}')
})

test('parsePageJson accepts a fenced reply', () => {
  const page = parsePageJson('```json\n{"blocks":[{"type":"P","text":" hello "},{"type":"header","text":"p.1"}]}\n```')
  assert.equal(page.blocks.length, 2)
  assert.equal(page.blocks[0].type, 'p')
  assert.equal(page.blocks[0].text, 'hello')
  assert.equal(page.dropped, 1)
})

test('parsePageJson rejects prose without blocks', () => {
  assert.throws(() => parsePageJson('I cannot read this page'), /not parseable/)
})

test('normalizeBlock collapses paragraph newlines but keeps verse', () => {
  const paragraph = normalizeBlock({ type: 'p', text: '第一行\n第二行' }, 0)
  assert.equal(paragraph.text, '第一行 第二行')
  const verse = normalizeBlock({ type: 'verse', text: '床前明月光\n疑是地上霜' }, 0)
  assert.equal(verse.text, '床前明月光\n疑是地上霜')
})

test('normalizeBlock keeps table rows and separators (S2)', () => {
  const block = normalizeBlock({ type: 'table', text: '| 名 | 值 |\n| --- | --- |\n| 甲 | 1 |' }, 0)
  assert.equal(block.type, 'table')
  assert.equal(block.text, '| 名 | 值 |\n| --- | --- |\n| 甲 | 1 |')
  assert.equal(block.text.split('\n').length, 3)

  const html = renderTable(block.text)
  assert.match(html, /<table>/)
  assert.match(html, /<thead>/)
  assert.match(html, /<tbody>/)
  assert.match(html, /<th>名<\/th>/)
  assert.match(html, /<td>甲<\/td>/)
  assert.ok(!html.includes('<td>---</td>'))
  assert.ok(!html.includes('---'))
})

test('normalizeBlock keeps list items on separate lines (S2)', () => {
  const block = normalizeBlock({ type: 'list', text: '- 第一项\n- 第二项\n- 第三项' }, 0)
  assert.equal(block.type, 'list')
  assert.equal(block.text.split('\n').length, 3)

  const html = renderBlock(block)
  assert.equal(html, '<ul><li>第一项</li><li>第二项</li><li>第三项</li></ul>')
  assert.equal((html.match(/<li>/g) ?? []).length, 3)
  assert.ok(!html.includes('第一项 - '))
})

test('normalizeBlock records an unknown type instead of dropping the text', () => {
  const block = normalizeBlock({ type: 'paragraph', text: '正文' }, 3)
  assert.equal(block.type, 'p')
  assert.equal(block.text, '正文')
  assert.match(block.issues.join(' '), /unknown type/)
})

test('countableCharacters ignores furniture and whitespace', () => {
  const total = countableCharacters([
    { type: 'p', text: '一二 三' },
    { type: 'footer', text: '第 12 页' },
  ])
  assert.equal(total, 3)
})

test('smartJoin keeps CJK tight and separates latin words', () => {
  assert.equal(smartJoin('一个句子的', '后半段'), '一个句子的后半段')
  assert.equal(smartJoin('word', 'end'), 'word end')
  assert.equal(smartJoin('结尾，', 'Next'), '结尾，Next')
})

test('flattenPages resolves continues and drops furniture', () => {
  const pages = [
    { page: 1, blocks: [{ type: 'p', text: '这是第一页的正文' }, { type: 'footer', text: '1' }] },
    { page: 2, blocks: [{ type: 'p', text: '紧接着的续写', continues: true }, { type: 'p', text: '新段落' }] },
  ]
  const flat = flattenPages(pages)
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].text, '这是第一页的正文紧接着的续写')
  assert.equal(flat.blocks[1].text, '新段落')
  assert.equal(flat.dropped, 1)
  assert.equal(flat.joined, 1)
  assert.equal(flat.rejectedJoins, 0)
})

test('flattenPages does not join into a heading', () => {
  const pages = [
    { page: 1, blocks: [{ type: 'h2', text: '第一章' }] },
    { page: 2, blocks: [{ type: 'p', text: '正文', continues: true }] },
  ]
  const flat = flattenPages(pages)
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[1].text, '正文')
  assert.equal(flat.rejectedJoins, 1)
})

test('flattenPages refuses to merge continues into a table (S3)', () => {
  const table = '| a |\n| - |\n| 1 |'
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'table', text: table }] },
    { page: 2, blocks: [{ type: 'table', text: '| 2 |', continues: true }] },
  ])
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].text, table)
  assert.equal(flat.blocks[1].text, '| 2 |')
  assert.equal(flat.blocks[1].continues, true)
  assert.equal(flat.joined, 0)
  assert.equal(flat.rejectedJoins, 1)
})

test('flattenPages refuses to merge continues into a figure caption (S3)', () => {
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'figure', text: '图 1 说明' }] },
    { page: 2, blocks: [{ type: 'p', text: '续文', continues: true }] },
  ])
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].text, '图 1 说明')
  assert.equal(flat.blocks[1].text, '续文')
  assert.equal(flat.rejectedJoins, 1)
})

test('flattenPages joins continued verse with a line break (S3)', () => {
  const joined = flattenPages([
    { page: 1, blocks: [{ type: 'verse', text: '床前明月光' }] },
    { page: 2, blocks: [{ type: 'verse', text: '疑是地上霜', continues: true }] },
  ])
  assert.equal(joined.blocks.length, 1)
  assert.equal(joined.blocks[0].text, '床前明月光\n疑是地上霜')
  assert.equal(joined.joined, 1)
  assert.equal(joined.rejectedJoins, 0)

  // Paragraph into verse is a kind change, not a continuation.
  const mixed = flattenPages([
    { page: 1, blocks: [{ type: 'verse', text: '第一行' }] },
    { page: 2, blocks: [{ type: 'p', text: '散文续写', continues: true }] },
  ])
  assert.equal(mixed.blocks.length, 2)
  assert.equal(mixed.rejectedJoins, 1)
})

test('looksLikeContinuation joins a paragraph torn by a page break', () => {
  const previous = { type: 'p', text: '他被这突如其来的', page: 7 }
  const block = { type: 'p', text: '场面吓住了。', page: 8 }
  assert.equal(looksLikeContinuation(previous, block), true)
})

test('looksLikeContinuation refuses a block after a finished sentence', () => {
  const previous = { type: 'p', text: '这句话到这里就结束了。', page: 7 }
  const block = { type: 'p', text: '场面吓住了。', page: 8 }
  assert.equal(looksLikeContinuation(previous, block), false)
})

test('looksLikeContinuation refuses a block that opens with a capital', () => {
  const previous = { type: 'p', text: 'The sentence runs off the end of', page: 7 }
  const block = { type: 'p', text: 'The next page starts a brand new paragraph.', page: 8 }
  assert.equal(looksLikeContinuation(previous, block), false)
})

test('looksLikeContinuation refuses an enumerated block', () => {
  const previous = { type: 'p', text: '上一页没有写完的一句', page: 7 }
  const block = { type: 'p', text: '2. 第二点', page: 8 }
  assert.equal(looksLikeContinuation(previous, block), false)
})

test('looksLikeContinuation refuses two blocks on the same page', () => {
  const previous = { type: 'p', text: '同一页上的前一段', page: 7 }
  const block = { type: 'p', text: '紧接着的另一段', page: 7 }
  assert.equal(looksLikeContinuation(previous, block), false)
})

test('flattenPages joins a cross-page paragraph without a continues flag', () => {
  const pages = [
    {
      page: 1,
      blocks: [
        { type: 'p', text: '这一年的春天，他突然离开了喀布尔，向东南方走了很久。' },
        { type: 'p', text: '他被这突如其来的' },
      ],
    },
    { page: 2, blocks: [{ type: 'p', text: '场面吓住了。' }] },
  ]
  const flat = flattenPages(pages)
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[1].text, '他被这突如其来的场面吓住了。')
  assert.equal(flat.joined, 1)
})

test('flattenPages never welds a field page onto the page after it (title/CIP page)', () => {
  // The pilot book read `定价：84.00 元汉译世界学术名著丛书` and
  // `2009年·北京图书在版编目(CIP)数据`: a copyright page is made of short
  // standalone lines, so no page break can have torn one of them.
  const pages = [
    { page: 1, blocks: [{ type: 'p', text: '定价：84.00 元' }] },
    { page: 2, blocks: [{ type: 'p', text: '汉译世界学术名著丛书' }] },
  ]
  const flat = flattenPages(pages)
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].text, '定价：84.00 元')
})

test('pageCarriesRunningText separates prose pages from field pages', () => {
  assert.equal(pageCarriesRunningText([{ type: 'p', text: '定价：84.00 元' }]), false)
  assert.equal(pageCarriesRunningText([{ type: 'header', text: '巴布尔回忆录' }]), false)
  assert.equal(
    pageCarriesRunningText([{ type: 'p', text: '他于回历八九九年做了费尔干纳的国君，时年十二岁。' }]),
    true,
  )
})

test('tocLogicalLines folds a column wrap and keeps one entry per printed line', () => {
  const folded = tocLogicalLines('Sultan Muhammad Galpuk 速檀·穆\n罕默德·朵耳普克,105b,106a\nMuhammad-quli 穆罕默德·库利,36b')
  assert.deepEqual(folded, [
    'Sultan Muhammad Galpuk 速檀·穆罕默德·朵耳普克,105b,106a',
    'Muhammad-quli 穆罕默德·库利,36b',
  ])
})

test('parseTocEntries keeps a wrapped index entry as ONE entry with its page run', () => {
  const entries = parseTocEntries('Muhammad Mazid Tarkhan 穆罕默德·马即德·答尔罕,17ab,18a,\n21b, 22b, 36a')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].title, 'Muhammad Mazid Tarkhan 穆罕默德·马即德·答尔罕,17ab,18a,21b, 22b, 36a')
})

test('parseTocEntries restores the space between two latin words of a wrap', () => {
  const entries = parseTocEntries('Muhammad Humayun\nMirza 胡马雍,101a')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].title, 'Muhammad Humayun Mirza 胡马雍,101a')
})

test('parseTocEntries still splits a printed contents list line by line', () => {
  const entries = parseTocEntries('费尔干纳 …… 1\n回历八九九年（1493—1494）的事件 3')
  assert.equal(entries.length, 2)
  assert.equal(entries[0].title, '费尔干纳')
  assert.equal(entries[0].page, '1')
  assert.equal(entries[1].page, '3')
})

test('flattenPages keeps a paragraph that ended with a full stop separate', () => {
  const pages = [
    { page: 1, blocks: [{ type: 'p', text: '上一页到这里就结束了。' }] },
    { page: 2, blocks: [{ type: 'p', text: '下一页起了一个新的段落。' }] },
  ]
  const flat = flattenPages(pages)
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[1].text, '下一页起了一个新的段落。')
  assert.equal(flat.joined, 0)
})

test('flattenPages sews a paragraph across a page-bottom footnote (footnotes 1)', () => {
  // 《巴布尔回忆录》 p. 21 verbatim: the note is printed under the last line of the
  // page, so the page break that tears 白色 falls between the line and the note.
  const flat = flattenPages([
    { page: 1, blocks: [
      { type: 'p', text: '在乌马尔·沙黑·米儿咱的晚年，巴拉·库赫山发现带有白' },
      { type: 'footnote', text: '① 舒勒《突厥斯坦》谓费尔干纳谷地长约160英里。' },
    ] },
    { page: 2, blocks: [{ type: 'p', text: '色和红色纹理的石头。' }] },
  ])
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].type, 'p')
  assert.equal(flat.blocks[0].text, '在乌马尔·沙黑·米儿咱的晚年，巴拉·库赫山发现带有白色和红色纹理的石头。')
  assert.equal(flat.blocks[1].type, 'footnote')
  assert.equal(flat.blocks[1].text, '① 舒勒《突厥斯坦》谓费尔干纳谷地长约160英里。')
  assert.equal(flat.joined, 1)
})

test('flattenPages does not sew a finished sentence across a footnote', () => {
  const flat = flattenPages([
    { page: 1, blocks: [
      { type: 'p', text: '故不复有定居的居民存在。' },
      { type: 'footnote', text: '① 费尔干纳，面积约二万平方公里。' },
    ] },
    { page: 2, blocks: [{ type: 'p', text: '费尔干纳，地方不大。' }] },
  ])
  assert.equal(flat.blocks.length, 3)
  assert.equal(flat.blocks[2].text, '费尔干纳，地方不大。')
  assert.equal(flat.joined, 0)
})

test('flattenPages glues a note the page break tore in two (footnotes 2)', () => {
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'footnote', text: '① 舒勒《突厥斯坦》谓费尔干纳谷地长约160英里' }] },
    { page: 2, blocks: [{ type: 'footnote', text: '，最宽处为65英里。', continues: true }] },
  ])
  assert.equal(flat.blocks.length, 1)
  assert.equal(flat.blocks[0].text, '① 舒勒《突厥斯坦》谓费尔干纳谷地长约160英里，最宽处为65英里。')
})

test('renderChapterHtml collects the notes at the end of the chapter (footnotes 3)', () => {
  const chapter = {
    title: '回历八九九年的事件',
    level: 1,
    blocks: [
      { type: 'p', text: '费尔干纳①，位于第五气候带②。' },
      { type: 'footnote', text: '① 面积约二万平方公里。' },
      { type: 'footnote', text: '② 中世纪学者认为，世界分为七个气候带。' },
      { type: 'p', text: '另有一段正文。' },
    ],
  }
  const html = renderChapterHtml(chapter)
  // the body is whole: no note stands between the paragraphs
  assert.ok(!html.includes('<aside'), 'no inline aside with the default placement')
  assert.match(html, /费尔干纳<a class="noteref" id="fnref1" href="#fn1"[^>]*>①<\/a>，位于第五气候带<a class="noteref" id="fnref2" href="#fn2"[^>]*>②<\/a>。/)
  // exactly one section, holding both notes in printed order, behind the prose
  assert.equal(html.match(/<div class="endnotes"/g)?.length, 1)
  assert.ok(html.indexOf('<div class="endnotes">') > html.indexOf('另有一段正文。'), 'the notes block closes the chapter')
  assert.match(html, /<h2 class="endnotes-title">注 释<\/h2>/)
  assert.ok(html.indexOf('面积约二万平方公里。') < html.indexOf('中世纪学者认为'))
  // the number a note opens with is the way back
  assert.match(html, /<p class="endnote" id="fn1"><a class="noteback" href="#fnref1"[^>]*>①<\/a> 面积约二万平方公里。<\/p>/)
})

test('renderChapterHtml links nothing when footnoteLinks is off (footnotes 4)', () => {
  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '正文①。' },
      { type: 'footnote', text: '① 注文。' },
    ],
  }
  const html = renderChapterHtml(chapter, { footnoteLinks: false })
  assert.ok(!html.includes('noteref'), 'no forward link')
  assert.ok(!html.includes('noteback'), 'no back link')
  assert.ok(html.includes('正文①。'), 'the marker stays as a plain character')
  assert.ok(html.includes('<div class="endnotes"'), 'the notes are still collected')
})

test('renderChapterHtml leaves a note whose marker is missing in place (footnotes 5)', () => {
  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '正文没有标记。' },
      { type: 'footnote', text: '① 这一页的标记在转录时丢了。' },
    ],
  }
  const html = renderChapterHtml(chapter)
  assert.ok(!html.includes('noteref'), 'nothing in the text to link from')
  assert.ok(!html.includes('noteback'), 'and nothing to link back to')
  assert.ok(html.includes('① 这一页的标记在转录时丢了。'), 'the note itself survives')
})

test('renderChapterHtml pairs repeated markers by order, not by first match (footnotes 6)', () => {
  // The numbering restarts on every printed page, so ① appears twice: the first
  // note belongs to the first marker, the second note to the second.
  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '第一页的正文①。' },
      { type: 'footnote', text: '① 第一页的注。' },
      { type: 'p', text: '第二页的正文①。' },
      { type: 'footnote', text: '① 第二页的注。' },
    ],
  }
  const html = renderChapterHtml(chapter)
  assert.match(html, /第一页的正文<a class="noteref" id="fnref1" href="#fn1"/)
  assert.match(html, /第二页的正文<a class="noteref" id="fnref2" href="#fn2"/)
})

test('renderChapterHtml splits one OCR footnote block holding several notes (footnotes 8)', () => {
  // OCR layout groups a page's notes into ONE footnote block (①… ②… ③…);
  // every note must still get its own endnote entry and its own links.
  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '费尔干纳①，锡尔河②，中世纪的名称③。' },
      { type: 'footnote', text: '① 谓费尔干纳谷地长约160英里。 ② 锡尔河的中世纪名称。 ③ 赭时河。' },
    ],
  }
  const html = renderChapterHtml(chapter)
  assert.match(html, /费尔干纳<a class="noteref" id="fnref1" href="#fn1"[^>]*>①<\/a>/)
  assert.match(html, /锡尔河<a class="noteref" id="fnref2" href="#fn2"[^>]*>②<\/a>/)
  assert.match(html, /中世纪的名称<a class="noteref" id="fnref3" href="#fn3"[^>]*>③<\/a>/)
  assert.equal(html.match(/<p class="endnote" id="fn\d+">/g)?.length, 3)
  assert.match(html, /<p class="endnote" id="fn2"><a class="noteback" href="#fnref2"[^>]*>②<\/a> 锡尔河的中世纪名称。<\/p>/)
})

test('renderChapterHtml renumbers repeated per-page markers sequentially (footnotes 9)', () => {
  // Both notes are printed ① (numbering restarts each page); the list and the
  // in-text references show them renumbered ①, ② in chapter order.
  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '第一页的正文①。第二页的正文①。' },
      { type: 'footnote', text: '① 第一页的注。' },
      { type: 'footnote', text: '① 第二页的注。' },
    ],
  }
  const html = renderChapterHtml(chapter)
  assert.match(html, /第一页的正文<a class="noteref" id="fnref1" href="#fn1"[^>]*>①<\/a>/)
  assert.match(html, /第二页的正文<a class="noteref" id="fnref2" href="#fn2"[^>]*>②<\/a>/)
  assert.match(html, /<p class="endnote" id="fn2"><a class="noteback" href="#fnref2"[^>]*>②<\/a> 第二页的注。<\/p>/)
})

test('findSuspectedTypos flags remaining confusions and OCR dropouts (typos 1)', () => {
  const found = findSuspectedTypos([
    { id: 'ch001', title: 'T', html: '<p>他去了儿亿。自己经商多年，己经是熟路。每…个新时代都企图奏出新的旋律。</p>' },
  ])
  assert.ok(found.some(typo => typo.suggestion.includes('几亿')), JSON.stringify(found))
  assert.ok(found.some(typo => typo.suggestion === '已经'), JSON.stringify(found))
  assert.ok(found.some(typo => typo.suggestion.includes('回看原图')), JSON.stringify(found))
  assert.ok(!found.some(typo => typo.snippet.includes('自己经商') && typo.snippet.indexOf('己经') < typo.snippet.indexOf('自己经')), 'legit 自己经商 is not flagged')
})

test('flattenPages turns a heading that is the rest of a sentence into prose (headings 1)', () => {
  // 《巴布尔回忆录》 page 60 verbatim: one sentence printed across a page break,
  // whose second half the model set apart and reported as an `h3`.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '他们终于进行了角力，札尼·伯克把他摔倒了。他真是' }] },
    { page: 2, blocks: [{ type: 'h3', text: '一个勇士！' }, { type: 'p', text: '札尼·伯克是一个巨人。' }] },
  ])
  assert.equal(flat.blocks.length, 2)
  assert.equal(flat.blocks[0].type, 'p')
  assert.equal(flat.blocks[0].text, '他们终于进行了角力，札尼·伯克把他摔倒了。他真是一个勇士！')
  assert.equal(flat.proseHeadings, 1)
  assert.equal(flat.demotedHeadings, 0)
})

test('flattenPages keeps a real numbered heading (headings 2)', () => {
  // 《巴布尔回忆录》 prints `三、蒙兀儿人的事务` right after a line ending in a
  // half-width `)`. A label opener is a heading whatever the block above ends with.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '他从十一岁以后从未在同一个地方两次封斋。(见本书，f.330)' }] },
    { page: 2, blocks: [{ type: 'h3', text: '三、蒙兀儿人的事务' }, { type: 'p', text: '正文。' }] },
  ])
  assert.equal(flat.blocks.length, 3)
  assert.equal(flat.blocks[1].type, 'h3')
  assert.equal(flat.blocks[1].text, '三、蒙兀儿人的事务')
  assert.equal(flat.proseHeadings, 0)
})

test('flattenPages keeps a heading after a finished paragraph (headings 3)', () => {
  // `图书在版编目(CIP)数据` follows a publisher line that carries no full stop.
  // The block above it does not end a sentence, but the heading carries no
  // sentence mark either, so it stays a heading.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '出版发行：商务印书馆 2009年·北京' }] },
    { page: 2, blocks: [{ type: 'h2', text: '图书在版编目(CIP)数据' }, { type: 'p', text: '正文。' }] },
  ])
  assert.equal(flat.blocks[1].type, 'h2')
  assert.equal(flat.proseHeadings, 0)

  // And a title that happens to end with `！` is still a title when the paragraph
  // above it is complete.
  const finished = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '上一段到这里就结束了。' }] },
    { page: 2, blocks: [{ type: 'h2', text: '起来！' }, { type: 'p', text: '正文。' }] },
  ])
  assert.equal(finished.blocks[1].type, 'h2')
  assert.equal(finished.proseHeadings, 0)
})

test('flattenPages keeps a heading that closes a bracket with a full stop inside (headings 4)', () => {
  // `二、《传记之友》的记载（第三卷，第4编，第97页。）` is a printed heading whose
  // last character is `）`; only the character itself is judged, never what it
  // wraps, and the label opener guards it as well.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '如下几种材料可以说明。' }] },
    { page: 2, blocks: [{ type: 'h2', text: '二、《传记之友》的记载（第三卷，第4编，第97页。）' }] },
  ])
  assert.equal(flat.blocks[1].type, 'h2')
  assert.equal(flat.proseHeadings, 0)
})

test('flattenPages keeps a long dated year heading after an unfinished paragraph (headings 9)', () => {
  // 《巴布尔回忆录》p379: the 915 section's last paragraph ends mid-sentence
  // (`…但却成为一件具有`) and the next heading is the 916 year title. Sewing
  // that title into the prose deleted the whole year tier from the book.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '同年，巴布尔与海答儿开始有了交谊，这件事本身虽不过是一件关乎这个小孩安全的小事，但却成为一件具有' }] },
    { page: 2, blocks: [
      { type: 'h2', text: '回历九一六年（公元1510年4月11日至公元1511年3月31日）' },
      { type: 'p', text: '在喀布尔安静地过了半年多。' },
    ] },
  ])
  assert.equal(flat.blocks[1].type, 'h2')
  assert.equal(flat.proseHeadings, 0)
})

test('flattenPages promotes a page-head chapter-title paragraph to h1 (headings 10)', () => {
  // 《欧洲风化史·风流世纪》p178: the chapter-4 title page came back as a lone
  // `p` block, so no chapter ever opened for 第四章爱情 and the title was
  // buried inside the previous chapter.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '第三章的正文到这里结束。' }] },
    { page: 2, blocks: [
      { type: 'p', text: '第四章爱情' },
      { type: 'p', text: '爱情的正文开始了。' },
    ] },
  ])
  assert.equal(flat.blocks[0].type, 'p', 'a body sentence that merely starts with a chapter reference stays prose')
  assert.equal(flat.blocks[1].type, 'h1')
  const chapters = buildChapters(flat.blocks, { splitLevel: 2 })
  assert.equal(chapters.length, 2)
  assert.equal(chapters[1].title, '第四章爱情')
})

test('flattenPages demotes a sentence-tail heading to its own paragraph (headings 11)', () => {
  // 《风流世纪》's lead-ins (这不难解释。/ 《美的侍者》中说：) were typed as
  // headings and opened pseudo-chapters in the contents.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '上一段到这里就结束了。' }] },
    { page: 2, blocks: [
      { type: 'h2', text: '这不难解释。' },
      { type: 'p', text: '后面的正文。' },
    ] },
  ])
  assert.equal(flat.blocks[1].type, 'p')
  assert.equal(flat.blocks[0].text, '上一段到这里就结束了。', 'not sewn into the paragraph above')
  assert.equal(buildChapters(flat.blocks, { splitLevel: 2 }).length, 1)
})

test('flattenPages sews a paragraph across a plate and the caption renders once (plates 1)', () => {
  // 《风流世纪》p16: the plate interrupts the sentence `…那只` | plate |
  // `是他的功劳。`, and its caption was printed a second time as a paragraph.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '古代英雄的时代如果复兴，那只' }] },
    { page: 2, blocks: [
      { type: 'figure', text: '', image: 'images/fig-2-1.png' },
      { type: 'caption', text: '玛丽·安托瓦奈特胸像' },
      { type: 'p', text: '是他的功劳。' },
      { type: 'p', text: '不管是在意念中还是在实际上，没有任何人高于君主。' },
    ] },
  ])
  assert.ok(flat.blocks[0].text.includes('那只是他的功劳。'), flat.blocks[0].text)
  const html = renderChapterHtml({ title: 'T', level: 1, blocks: flat.blocks })
  assert.equal(html.match(/玛丽·安托瓦奈特胸像/g)?.length, 2, 'alt + figcaption only')
  assert.ok(!html.includes('<p>玛丽·安托瓦奈特胸像</p>'))
})

test('renderChapterHtml drops engraving lettering carried as figure text (plates 2)', () => {
  // 《风流世纪》p53: the figure block's own text is the lettering engraved in
  // the plate (`4laGrande Confrere C 2h 421 5ca09`); the printed caption is
  // the caption block after it and is the only line the reader should see.
  const html = renderChapterHtml({
    title: 'T',
    level: 1,
    blocks: [
      { type: 'figure', text: '4laGrande Confrere C 2h 421 5ca09', image: 'images/fig-53-1.png' },
      { type: 'caption', text: '所有男人的命运，1700年' },
      { type: 'p', text: '正文。' },
    ],
  })
  assert.ok(html.includes('<figcaption>所有男人的命运，1700年</figcaption>'), html)
  assert.ok(!html.includes('Grande'), html)
  assert.ok(!html.includes('421'), html)
})

test('flattenPages expands a printed contents paragraph into toc entries (toc 1)', () => {
  // 《风流世纪》's contents page came back as one concatenated paragraph and
  // landed in the prose of the following chapter.
  const flat = flattenPages([
    { page: 1, blocks: [
      { type: 'h2', text: '目录' },
      { type: 'p', text: '第一章君主专制时代1 君主专制时代 顺民心理 第二章新亚当和新夏娃77 女性隐秘美崇拜 第三章伤风败俗的服饰111 威严' },
    ] },
  ])
  const tocBlocks = flat.blocks.filter(block => block.type === 'toc')
  assert.ok(tocBlocks.length >= 4, `expected expanded toc blocks, got ${tocBlocks.length}`)
  const html = renderChapterHtml({ title: '目录', level: 2, blocks: flat.blocks })
  assert.ok(html.includes('<nav class="toc"'), html)
  assert.ok(html.includes('第一章君主专制时代'))
  assert.ok(html.includes('第二章新亚当和新夏娃'))
  assert.ok(!html.includes('新亚当和新夏娃77'))
})

test('flattenPages folds the contents-page lead heading into the list (toc 2)', () => {
  // 《风流世纪》's contents page carries `h2 前言` directly above the entries
  // paragraph: that 前言 is the first printed entry, not the preface chapter,
  // and opening a chapter on it swallowed the whole contents list.
  const flat = flattenPages([
    { page: 1, blocks: [{ type: 'p', text: '版权页正文。' }] },
    { page: 2, blocks: [
      { type: 'h2', text: '目录' },
      { type: 'h2', text: '前言' },
      { type: 'p', text: '第一章君主专制时代1 君主专制时代 顺民心理 第二章新亚当和新夏娃77 女性隐秘美崇拜 第三章伤风败俗的服饰111 威严' },
    ] },
  ])
  const chapters = buildChapters(flat.blocks, { splitLevel: 2 })
  assert.ok(!chapters.some(chapter => chapter.title === '前言'), chapters.map(chapter => chapter.title).join(','))
  const contents = chapters.find(chapter => chapter.title === '目录')
  assert.ok(contents !== undefined, 'the contents chapter exists')
  const html = renderChapterHtml(contents)
  assert.ok(html.includes('<nav class="toc"'), html)
  assert.ok(html.indexOf('前言') >= 0 && html.indexOf('前言') < html.indexOf('第一章君主专制时代'), html)
})

test('buildChapters levels numbered chapters alike (S7)', () => {
  const chapters = buildChapters([
    { type: 'h2', text: '第一章君主专制时代', page: 1 },
    { type: 'p', text: '甲。', page: 1 },
    { type: 'h1', text: '第二章新亚当和新夏娃', page: 2 },
    { type: 'p', text: '乙。', page: 2 },
    { type: 'h2', text: '第三章伤风败俗的服饰', page: 3 },
    { type: 'p', text: '丙。', page: 3 },
  ], { splitLevel: 2 })
  assert.deepEqual(chapters.map(chapter => chapter.level), [1, 1, 1])
})

test('buildChapters folds a prose-less section chapter into the next (S5)', () => {
  // 《文艺复兴时代》's 《伦敦缩影》，爱克曼 is a divider title over one plate:
  // as its own chapter it was an empty navigation entry between neighbours.
  const chapters = buildChapters([
    { type: 'h1', text: '第一部', page: 1 },
    { type: 'p', text: '正文甲。', page: 1 },
    { type: 'h2', text: '《伦敦缩影》，爱克曼', page: 2 },
    { type: 'figure', text: '馆', page: 2 },
    { type: 'h2', text: '下一节', page: 3 },
    { type: 'p', text: '正文乙。', page: 3 },
  ], { splitLevel: 2 })
  assert.equal(chapters.length, 2)
  assert.equal(chapters[1].title, '下一节')
  assert.equal(chapters[1].blocks[0].type, 'h3')
  assert.equal(chapters[1].blocks[0].text, '《伦敦缩影》，爱克曼')
  assert.equal(chapters[1].blocks[1].type, 'figure')
})

test('buildChapters keeps a block-less parent heading superseded by its subsection (S6)', () => {
  // 《巴布尔回忆录》's year headings are h2s immediately followed by their own
  // first subsection h2, so the year chapter holds no blocks at all. Dropping
  // it (the (ac) rule) deletes the whole year tier; promoting it to a level-1
  // part title keeps the grouping in the navigation document.
  const chapters = buildChapters([
    { type: 'h1', text: '英译者补回历九一四年至九二五年', page: 1 },
    { type: 'p', text: '补述的开头。', page: 1 },
    { type: 'h2', text: '回历九一六年（公元1510年4月11日至公元1511年3月31日）', page: 2 },
    { type: 'h2', text: '一、关于谋夫战役的消息', page: 2 },
    { type: 'p', text: '在喀布尔安静地过了半年多。', page: 2 },
  ], { splitLevel: 2 })
  assert.equal(chapters.length, 3)
  assert.equal(chapters[1].title, '回历九一六年（公元1510年4月11日至公元1511年3月31日）')
  assert.equal(chapters[1].level, 2)
  assert.equal(chapters[1].blocks.length, 0)
  assert.equal(chapters[2].title, '一、关于谋夫战役的消息')
  assert.equal(chapters[2].level, 3)
})

test('a demoted heading cannot open a chapter (headings 5)', () => {
  const chapters = buildChapters(flattenPages([
    { page: 1, blocks: [
      { type: 'h2', text: '第一章', page: 1 } as any,
      { type: 'p', text: '正文没写完的一句', page: 1 } as any,
    ] },
    { page: 2, blocks: [{ type: 'h2', text: '又一个勇士！' }, { type: 'p', text: '后面的正文。' }] },
  ]).blocks, { splitLevel: 2 })
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0].blocks.length, 2)
  assert.equal(chapters[0].blocks[0].text, '正文没写完的一句又一个勇士！')
})

test('renderChapterHtml with inline placement keeps the aside where it was printed (footnotes 7)', () => {  const chapter = {
    title: 'T',
    level: 1,
    blocks: [
      { type: 'p', text: '正文一句。' },
      { type: 'footnote', text: '① 注文。' },
    ],
  }
  const html = renderChapterHtml(chapter, { footnotePlacement: 'inline' })
  assert.ok(html.includes('<aside class="footnote" epub:type="footnote"><p>① 注文。</p></aside>'))
  assert.ok(!html.includes('<div class="endnotes"'), 'no endnotes block with inline placement')
})

test('buildChapters splits on the configured level and drops empty chapters', () => {
  const blocks = [
    { type: 'h2', text: '第一章', page: 1 },
    { type: 'p', text: '甲', page: 1 },
    { type: 'h3', text: '小标题', page: 2 },
    { type: 'p', text: '乙', page: 2 },
    { type: 'h2', text: '第二章', page: 3 },
    { type: 'p', text: '丙', page: 3 },
  ]
  const chapters = buildChapters(blocks, { splitLevel: 2 })
  assert.equal(chapters.length, 2)
  assert.equal(chapters[0].title, '第一章')
  assert.equal(chapters[0].blocks.length, 3)
  assert.equal(chapters[1].title, '第二章')
})

test('buildChapters opens a fallback chapter before the first heading', () => {
  const chapters = buildChapters([{ type: 'p', text: '序言内容', page: 1 }], { splitLevel: 2, fallbackTitle: '前言' })
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0].title, '前言')
})

test('buildChapters keeps an empty level-1 part heading (S4)', () => {
  const chapters = buildChapters([
    { type: 'h1', text: 'Part I', page: 1 },
    { type: 'h2', text: 'Ch1', page: 2 },
    { type: 'p', text: '正文', page: 2 },
  ], { splitLevel: 2 })
  assert.equal(chapters.length, 2)
  assert.equal(chapters[0].title, 'Part I')
  assert.equal(chapters[0].level, 1)
  assert.equal(chapters[0].blocks.length, 0)
  assert.equal(chapters[1].title, 'Ch1')
  assert.equal(chapters[1].blocks.length, 1)
})

test('buildChapters survives a document made only of headings (S4)', () => {
  const headings = buildChapters([
    { type: 'h1', text: '第一章', page: 1 },
    { type: 'h1', text: '第二章', page: 2 },
  ])
  assert.equal(headings.length, 2)
  assert.equal(headings[0].title, '第一章')
  assert.equal(headings[0].blocks.length, 0)

  // An all-empty document must never produce a zero-chapter book.
  const empty = buildChapters([])
  assert.equal(empty.length, 1)
  assert.equal(empty[0].title, '正文')
  assert.equal(empty[0].level, 1)
  assert.equal(empty[0].blocks.length, 0)

  const furnished = buildChapters([], { fallbackTitle: '未命名' })
  assert.equal(furnished.length, 1)
  assert.equal(furnished[0].title, '未命名')
})

test('escapeHtml neutralises markup', () => {
  assert.equal(escapeHtml('<b>&"x"</b>'), '&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;')
})

test('escapeHtml strips XML-illegal code points (P0-5)', () => {
  const illegal = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/
  const cleaned = escapeHtml('a\x00b\x0bc')
  assert.equal(cleaned, 'abc')
  assert.ok(!illegal.test(cleaned))
  // Escaping still happens after the removal.
  assert.equal(escapeHtml('a<b'), 'a&lt;b')
  assert.equal(escapeHtml('<b>&"\x00'), '&lt;b&gt;&amp;&quot;')
  // Noncharacters and lone surrogates cannot be encoded at all.
  assert.equal(escapeHtml('a\ufffeb\uffffc'), 'abc')
  assert.equal(escapeHtml('a\ud800b'), 'ab')
  assert.equal(escapeHtml('a\udc00b'), 'ab')
  // A valid surrogate pair and the three legal whitespace controls survive.
  assert.equal(escapeHtml('😀'), '😀')
  assert.equal(escapeHtml('a\tb\nc\rd'), 'a\tb\nc\rd')
})

test('stripIllegalXml keeps legal text and removes illegal code points (P0-5)', () => {
  assert.equal(stripIllegalXml('ok\ttext\n'), 'ok\ttext\n')
  assert.equal(stripIllegalXml('x\u0000\u000b\u001fy'), 'xy')
  assert.equal(stripIllegalXml('x\ufffe\uffffy'), 'xy')
  assert.equal(stripIllegalXml(undefined), '')
})

test('buildChapters strips illegal code points from chapter titles (P0-5)', () => {
  const chapters = buildChapters([{ type: 'h1', text: 'Part\x00 I\ufffe', page: 1 }])
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0].title, 'Part I')
  const fallback = buildChapters([], { fallbackTitle: '正\x00文' })
  assert.equal(fallback[0].title, '正文')
})

test('renderChapterHtml never emits XML-illegal code points (P0-5)', () => {
  const illegal = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/
  const html = renderChapterHtml({
    title: 'T\x00',
    blocks: [
      { type: 'p', text: 'a\u0007b' },
      { type: 'table', text: '| a\u0000 |\n| --- |\n| 1 |' },
      { type: 'list', text: '- 甲\ufffe\n- 乙' },
    ],
  })
  assert.ok(!illegal.test(html), `illegal code point survived: ${JSON.stringify(html)}`)
  assert.ok(html.includes('ab'))
})

test('renderTable turns a pipe table into XHTML', () => {
  const html = renderTable('| 名 | 值 |\n| --- | --- |\n| 甲 | 1 |')
  assert.match(html, /<table>/)
  assert.match(html, /<th>名<\/th>/)
  assert.match(html, /<td>甲<\/td>/)
  assert.ok(!html.includes('---'))
})

test('renderChapterHtml emits a title heading and block markup', () => {
  const html = renderChapterHtml({
    title: '第一章',
    blocks: [
      { type: 'p', text: '正文' },
      { type: 'verse', text: '第一行\n第二行' },
      { type: 'quote', text: '引文' },
    ],
  })
  assert.match(html, /<h1>第一章<\/h1>/)
  assert.match(html, /<p class="verse">第一行<br\/>第二行<\/p>/)
  assert.match(html, /<blockquote><p>引文<\/p><\/blockquote>/)
})

test('checkPage passes a healthy page and flags a short one', () => {
  const healthy = checkPage(
    { blocks: [{ type: 'p', text: '二'.repeat(200) }], raw: '{}' },
    { baselineText: '二'.repeat(205) },
  )
  assert.equal(healthy.ok, true)

  const short = checkPage(
    { blocks: [{ type: 'p', text: '二'.repeat(40) }], raw: '{}' },
    { baselineText: '二'.repeat(200) },
  )
  assert.equal(short.ok, false)
  assert.match(short.issues.join(' '), /character ratio/)
})

test('checkPage flags control characters and empty pages', () => {
  assert.equal(checkPage({ blocks: [], raw: '' }).ok, false)
  const dirty = checkPage({ blocks: [{ type: 'p', text: 'a\u0007b' }], raw: '{}' })
  assert.match(dirty.issues.join(' '), /control characters/)
})

test('checkPage reports malformed pages instead of throwing', () => {
  const missing = checkPage({ raw: '{}' })
  assert.equal(missing.ok, false)
  assert.match(missing.issues.join(' '), /no blocks produced/)
  assert.equal(missing.ratio, null)

  const noPage = checkPage(undefined)
  assert.equal(noPage.ok, false)

  const sparse = checkPage({ blocks: [null, { type: 'p', text: 3 }], raw: '{}' })
  assert.equal(sparse.ok, false)
  assert.match(sparse.issues.join(' '), /non-string text/)
})

test('needsCrossReview trusts a clean text-layer page only', () => {
  assert.equal(needsCrossReview({ ok: true, issues: [] } as any, true), false)
  assert.equal(needsCrossReview({ ok: true, issues: [] } as any, false), true)
  assert.equal(needsCrossReview({ ok: false, issues: ['x'] } as any, true), true)
})

test('levenshtein and similarity behave', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3)
  assert.equal(characterSimilarity('abc', 'abc'), 1)
  assert.ok(characterSimilarity('abc', 'abd') > 0.6)
})

test('pickMedoid chooses the candidate closest to all others', () => {
  const candidates = [{ text: '一致的文本内容' }, { text: '一致的文本内容' }, { text: '完全不同的另一段文字' }]
  assert.equal(pickMedoid(candidates), 0)
})

test('resolvePageRecord re-checks the medoid page and keeps degradation (S5)', () => {
  const baselineText = '甲'.repeat(1000)
  const clean = pageRecord([{ type: 'p', text: '甲'.repeat(1000) }])
  // Same length, one control character: the ratio still passes, the sentinel does not.
  const dirty = pageRecord([{ type: 'p', text: `${'甲'.repeat(999)}\u0007` }])
  const candidates = [
    { text: pageText(clean), page: clean },
    { text: pageText(dirty), page: dirty },
    { text: pageText(dirty), page: dirty },
  ]

  // The primary text alone passes, so the old code reported ok:true for a page
  // whose kept text is the medoid's failing one.
  assert.equal(checkPage(clean, { baselineText }).ok, true)

  const record = resolvePageRecord(candidates, { baselineText })
  assert.equal(record.index, 1)
  assert.equal(record.page, dirty)
  assert.equal(record.ok, false)
  assert.equal(record.degraded, true)
  assert.ok(record.agreement > 0.9, `expected the reviewers to converge, got ${record.agreement}`)
  assert.match(record.verdict.issues.join(' '), /control characters/)
})

test('resolvePageRecord reports the ratio of the kept page (S5)', () => {
  const baselineText = '乙'.repeat(1000)
  const primary = pageRecord([{ type: 'p', text: '乙'.repeat(1000) }])
  const short = pageRecord([{ type: 'p', text: '乙'.repeat(800) }])
  const candidates = [
    { text: pageText(primary), page: primary },
    { text: pageText(short), page: short },
    { text: pageText(short), page: short },
  ]

  assert.equal(checkPage(primary, { baselineText }).ratio, 1)
  const record = resolvePageRecord(candidates, { baselineText })
  assert.equal(record.page, short)
  assert.equal(Number(record.verdict.ratio.toFixed(3)), 0.8)
  assert.match(record.verdict.issues.join(' '), /character ratio/)
  assert.equal(record.ok, false)
  assert.equal(record.degraded, true)
})

test('resolvePageRecord leaves agreement null without reviewers', () => {
  const only = pageRecord([{ type: 'p', text: '短'.repeat(200) }])
  const record = resolvePageRecord([{ text: pageText(only), page: only }])
  assert.equal(record.index, 0)
  assert.equal(record.agreement, null)
  assert.equal(record.degraded, false)
  assert.equal(record.ok, true)
})

test('normalizeUsage accepts several field spellings', () => {
  assert.deepEqual(
    normalizeUsage({ promptTokens: 10, completionTokens: 5 }),
    { input: 10, output: 5, cached: 0, cacheWrite: 0, reasoning: 0, total: 15 },
  )
  assert.deepEqual(
    normalizeUsage({ input_tokens: 7, output_tokens: 3, total_tokens: 10 }),
    { input: 7, output: 3, cached: 0, cacheWrite: 0, reasoning: 0, total: 10 },
  )
  assert.equal(normalizeUsage({ nonsense: 1 }), null)
  assert.equal(normalizeUsage(null), null)
})

test('normalizeUsage counts DSH cache read and write fields (C4)', () => {
  const usage = normalizeUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20 })
  assert.equal(usage.input, 10)
  assert.equal(usage.cached, 100)
  assert.equal(usage.cacheWrite, 20)
  assert.equal(usage.total, 135)

  // Older spellings of the same two counters stay readable.
  assert.equal(normalizeUsage({ inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 4 }).cached, 4)
  assert.equal(normalizeUsage({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 4 }).cached, 4)
  assert.equal(normalizeUsage({ input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 6 }).cacheWrite, 6)
  // A provider total is authoritative when present.
  assert.equal(normalizeUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 4, totalTokens: 999 }).total, 999)

  const ledger = emptyLedger()
  addUsage(ledger, usage)
  assert.equal(ledger.cached, 100)
  assert.equal(ledger.cacheWrite, 20)
  assert.equal(ledger.total, 135)
})

test('addUsage accumulates and records unknown shapes', () => {
  const ledger = emptyLedger()
  addUsage(ledger, normalizeUsage({ inputTokens: 100, outputTokens: 50 }))
  addUsage(ledger, null, { weird: true })
  assert.equal(ledger.calls, 2)
  assert.equal(ledger.input, 100)
  assert.equal(ledger.total, 150)
  assert.equal(ledger.unknownShapes.length, 1)
})

test('estimateTokens counts CJK near one per character', () => {
  assert.ok(estimateTokens('中文十个字符左右') >= 7)
  assert.ok(estimateTokens('hello world') < 5)
})


let passed = 0
for (const { name, body } of queue) {
  try {
    await body()
    passed += 1
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    process.stdout.write(`FAIL ${name}\n     ${error.message}\n`)
    process.exitCode = 1
  }
}

process.stdout.write(process.exitCode === 1 ? '\nMODEL LAYER FAILED\n' : `\nMODEL LAYER OK (${passed} tests)\n`)
