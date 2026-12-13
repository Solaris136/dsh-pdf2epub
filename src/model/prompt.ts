/**
 * Prompt builders. Kept pure so the exact text a model receives is reviewable
 * and can be diffed between the transcription pass and a cross-review pass.
 */

const SYSTEM = `你是一个 PDF 页面转录器。输入是一页书的图像，输出是这一页的结构化文本块。

铁律：
1. 逐字转录。不润色、不改错、不补全、不纠正笔误、不总结、不翻译、不合并句子。原文错就照错抄。
2. 页眉、页脚、页码、水印照抄文字，type 分别标成 "header"、"footer"、"page-number"、"watermark"。
3. 段落内部的换行不要保留；只有真正另起一段才是新的块。
4. 诗歌、目录、代码、地址或落款：type 用 "verse"、"toc"、"code"、"address"，并且必须用 \\n 保留原始换行。
5. 标题按视觉层级标 "h1" 到 "h4"，依据字号、字重和居中判断。
6. 表格：type 用 "table"，text 写成 Markdown 管道表格。
7. 图片：type 用 "figure"，text 只写图注，没有图注写空字符串。
8. 无法辨认的字符：原样输出，并在该块的 "uncertain" 里描述位置（最多 5 条）。绝不猜测。
9. 只输出一个 JSON 对象，不要任何解释文字。
10. 每个 "figure" 块必须额外给出 "bbox"：格式是 [x0, y0, x1, y1]，四个 0 到 1 之间的归一化数字，相对于这一页的图像，原点在左上角。bbox 只框插图本身（图形、照片、地图等），不框下面的图注文字，也不要包含周围的正文。这一页没有插图，或者你无法判断插图边界时，省略 bbox（只留图注）。
11. 页脚注：正文页面底部、一条短分隔线之下的注文（字号通常比正文小），type 用 "footnote"，不要混进正文段落。注文开头的标记（圆圈序号 ①②③④⑤，或 ＊）原样保留在 text 的开头，不要删掉、不要改写成 "(1)" 之类。注文可以跨页：上一页的注文在本页以无编号的文字接续时，也用 "footnote"，并把这个块的 "continues" 设为 true。
12. 正文里的注码（紧跟在被注词语后面的 ①②③ 或 ＊）：在原位置原样保留字符，不要删除，不要改写成别的形式，不要挪到句末或段末，也不要单独成块。
13. 页码：这本书的页码不在页脚，而在页面垂直中部的外侧边缘（单页在右、双页在左），通常紧挨着一个出版社徽记；有时还会带一个叶码，形如 "131b"、"24b"、"1b*"。出现在这个位置的数字或数字加字母，一律标 type "page-number"，不要当成正文的一行，也不要当成 "footer"。
14. 书眉：页面顶部、单页右对齐、双页左对齐，下面常有一条贯穿版心的细横线，内容可能是书名、部名或章名，type 用 "header"。章首页没有书眉：页面顶部居中的那行章标题是章节标题，按第 5 条标成标题，不要标成 "header"。`

const SCHEMA = `输出格式：
{"blocks":[{"type":"p","text":"段落正文","continues":false}],"notes":"可选的一句话说明"}`

/**
 * System prompt for a page read from its PDF text layer instead of its image.
 *
 * Same rules, one substitution: the model is handed the page's own characters
 * rather than a picture of them, so every rule that says "look at the ink" has to
 * be restated in terms the text can answer - the font size printed beside each
 * line stands in for what the eye judged, and a rule about a figure's box is
 * dropped because a text layer has no picture to box.
 *
 * Two rules are load-bearing and were paid for in a real book: the margin folio
 * (`page-number`, often beside a publisher's device, sometimes with a leaf code
 * like `131b`) and the running head (`header`, absent on a chapter's opening
 * page). A text layer keeps both as ordinary lines, so the model is the only
 * thing that can still classify them.
 */
const TEXT_SYSTEM = `你是一个 PDF 页面转录器。输入是这一页从 PDF 文本层抽出的文字（不是图像），输出是这一页的结构化文本块。

铁律：
1. 逐字转录。不润色、不改错、不补全、不纠正笔误、不总结、不翻译、不合并句子。原文错就照错抄。
2. 页眉、页脚、页码、水印照抄文字，type 分别标成 "header"、"footer"、"page-number"、"watermark"。
3. 段落内部的换行不要保留：同一字号、连续的几行属于同一个段落，合并成一个块；字号一旦变化，就是另起一块（通常是新标题，见第 5 条）。同一个字号也可能因为空行或缩进而另起一段，按内容判断。
4. 诗歌、目录、代码、地址或落款：type 用 "verse"、"toc"、"code"、"address"，并且必须用 \\n 保留原始换行。
5. 标题按字号判断层级：明显大于本页正文的短行是标题，字号越大层级越高，依次标 "h1" 到 "h4"；字号相同但居中、且上下有空行的短行也可以当标题。字号一样、只是短的行不是标题。
6. 表格：type 用 "table"，text 写成 Markdown 管道表格。文本层常把表格拆成互不相干的碎行：能按列对齐还原就还原，还原不了就按普通段落输出，不要编造不存在的单元格。
7. 图片：文本层里没有图，只可能有图注。确认某行是图注（"图1 …"、"Fig. 1 …"、"版图"之类）时才用 "figure"，text 只写图注；不要给 bbox，不要为没有图注的空行造 figure 块。
8. 无法辨认的字符：原样输出，并在该块的 "uncertain" 里描述位置（最多 5 条）。绝不猜测。
9. 只输出一个 JSON 对象，不要任何解释文字。行首方括号里的字号是给你看的提示，不要写进 text。
10. 页脚注：页面底部、字号明显小于正文的注文，type 用 "footnote"，不要混进正文段落。注文开头的标记（圆圈序号 ①②③④⑤，或 ＊）原样保留在 text 的开头，不要删掉、不要改写成 "(1)" 之类。注文可以跨页：上一页的注文在本页以无编号的文字接续时，也用 "footnote"，并把这个块的 "continues" 设为 true。
11. 正文里的注码（紧跟在被注词语后面的 ①②③ 或 ＊）：在原位置原样保留字符，不要删除，不要改写成别的形式，不要挪到句末或段末，也不要单独成块。
12. 页码：这本书的页码不在页脚，而在页面垂直中部的外侧边缘（单页在右、双页在左），通常紧挨着一个出版社徽记；有时还会带一个叶码，形如 "131b"、"24b"、"1b*"。出现在这个位置的数字或数字加字母，一律标 type "page-number"，不要当成正文的一行，也不要当成 "footer"。
13. 书眉：页面顶部、单页右对齐、双页左对齐，内容可能是书名、部名或章名，type 用 "header"。章首页没有书眉：页面顶部居中的那行章标题是章节标题，按第 5 条标成标题，不要标成 "header"。
14. 文本层是线性的：左右分栏、图片周围的绕排都会被打平。判断不了某一行属于哪一栏时，按它在输入里出现的先后顺序输出，不要重排，不要丢行。`

/** The previous page's last block, used to describe what a page continues. */
export interface PromptPreviousTail {
  type: string
  text: string
}

/**
 * Page context {@link transcriptionPrompt} reads. `previousTail` may be absent
 * or explicitly `null` - the JS accepts both meanings (no known tail).
 */
export interface TranscriptionPromptInput {
  pageNumber: number
  totalPages: number
  previousTail?: PromptPreviousTail | null
  furnitureHint?: string[]
}

/** The prompt pair one transcription call sends. */
export interface TranscriptionPrompt {
  system: string
  user: string
}

/**
 * Build the transcription request for one page.
 * @param input - page context.
 * @returns prompt pair.
 */
export function transcriptionPrompt(input: TranscriptionPromptInput): TranscriptionPrompt {
  const lines: string[] = [
    `这是全书第 ${input.pageNumber} 页，共 ${input.totalPages} 页。`,
    SCHEMA,
    '',
    '补充规则：',
    '- 如果本页第一个块是上一页最后一段的延续，把第一个块的 "continues" 设为 true，并且不要重复上一页已经出现过的文字。',
    '- 纯装饰性线条、分隔符不要输出。',
  ]
  if (input.previousTail !== undefined && input.previousTail !== null) {
    const tail = input.previousTail.text.slice(-80)
    lines.push(`- 上一页最后一个块的类型是 "${input.previousTail.type}"，结尾是："${tail}"`)
  }
  if (Array.isArray(input.furnitureHint) && input.furnitureHint.length > 0) {
    lines.push('- 这本书反复出现的页眉页脚样文如下，遇到时按第 2 条标注类型：')
    for (const hint of input.furnitureHint.slice(0, 8)) lines.push(`  · ${hint}`)
  }
  return { system: SYSTEM, user: lines.join('\n') }
}

/**
 * One line of a page's text layer, as the text-only prompt prints it.
 *
 * `text` is one line of the page - mupdf's blocks are proximity groups, not
 * paragraphs, so the pipeline hands the prompt exactly what the layer holds and
 * lets the model merge consecutive same-size lines back into a paragraph.
 */
export interface PageTextLine {
  text: string
  size?: number
  /**
   * The line's box in page points, when the layer reports one.
   *
   * The prompt itself only prints `text` and `size`; these four fields exist for
   * the rule-based path, which needs the y gap between lines to see a paragraph
   * break and the x indent to see the start of one. Absent on builds that do not
   * report per-line boxes, and the rule path degrades to block-level grouping.
   */
  x?: number
  y?: number
  w?: number
  h?: number
}

/** Page context {@link textTranscriptionPrompt} reads. */
export interface TextTranscriptionPromptInput {
  pageNumber: number
  totalPages: number
  lines: readonly PageTextLine[]
  previousTail?: PromptPreviousTail | null
  furnitureHint?: string[]
}

/**
 * Build the transcription request for a page read from its text layer.
 *
 * The size tag in front of every line is deliberate: the image path let the
 * model see which line was 18pt and which was 10pt, and without it "h1 vs p"
 * would degrade into guessing from sentence shape. The tag is marked as a hint
 * the model must not copy, because the one failure mode a text layer invites is
 * the model transcribing the annotation into the book.
 *
 * @param input - page context and the layer's lines.
 * @returns prompt pair.
 */
export function textTranscriptionPrompt(input: TextTranscriptionPromptInput): TranscriptionPrompt {
  const lines: string[] = [
    `这是全书第 ${input.pageNumber} 页，共 ${input.totalPages} 页。`,
    SCHEMA,
    '',
    '下面是这一页文本层里的文字，一行一条，按版面顺序排列；行首方括号里是这一行的字号（pt）：',
    '',
  ]
  for (const line of input.lines) {
    const size = typeof line.size === 'number' && Number.isFinite(line.size) && line.size > 0
      ? `[${normalizeSize(line.size)}] `
      : '[?] '
    lines.push(`${size}${line.text}`)
  }
  lines.push('', '补充规则：')
  lines.push('- 如果本页第一个块是上一页最后一段的延续，把第一个块的 "continues" 设为 true，并且不要重复上一页已经出现过的文字。')
  lines.push('- 纯装饰性线条、分隔符不要输出。')
  if (input.previousTail !== undefined && input.previousTail !== null) {
    const tail = input.previousTail.text.slice(-80)
    lines.push(`- 上一页最后一个块的类型是 "${input.previousTail.type}"，结尾是："${tail}"`)
  }
  if (Array.isArray(input.furnitureHint) && input.furnitureHint.length > 0) {
    lines.push('- 这本书反复出现的页眉页脚样文如下，遇到时按第 2 条标注类型：')
    for (const hint of input.furnitureHint.slice(0, 8)) lines.push(`  · ${hint}`)
  }
  return { system: TEXT_SYSTEM, user: lines.join('\n') }
}

/** One font size as the prompt prints it: `12`, not `12.0`; `10.5` stays. */
function normalizeSize(size: number): string {
  return Number.isInteger(size) ? String(size) : size.toFixed(1)
}

/**
 * Build a stricter retry prompt after a page failed its sentinels.
 * @param reason - human-readable sentinel failure.
 * @returns extra instruction appended to the user turn.
 */
export function retryNote(reason: string): string {
  return [
    '',
    '注意：上一次转录没有通过校验（' + reason + '）。这次请特别注意：',
    '- 完整覆盖这一页的每一段文字，不要漏段、不要提前结束。',
    '- 不要输出与本页无关的重复内容。',
    '- 仍然是只输出 JSON。',
  ].join('\n')
}
