# E2E 冒烟（无真实 API、无 DSH 运行时）

这一套覆盖的是**块 → 书**这一段：假宿主给出的逐页块，经 `test/support/book-driver.mts` 走 `flattenPages → buildChapters → renderChapterHtml → buildEpub`，再加 `buildReport`，产物落在 `.out/e2e/`。

它不碰缓存、token 账本、session 头、重试与交叉复核——那些属于页服务自己的那一层，在 `src/service/test.mts` 里验证，不经过这里。

`npm run build && npm run build:test && node dist-test/test/e2e.mjs`：结尾打印 `E2E OK` / `E2E FAILED`（失败时 exit 1）。
前置：`.out/test.pdf`、`.out/test-long.pdf` 等手搓 PDF；缺失时先跑 `node dist-test/src/pdf/smoke.mjs` 重新生成（`npm test` 已经把它排在第一位）。
只依赖 node 内置模块与 `fflate`，不改 `src/`。

## 代表场景（完整清单见 `test/e2e.mts` 里的 `SCENARIOS`，当前 46 个）

| 场景 | 证明 |
| --- | --- |
| (a) happy path | 1 页 PDF → EPUB 与 report 都落盘；`fflate` 能解包；`OEBPS/text/ch001.xhtml` 含「第1章」，且正文里的字面量 `<p>` 被转义为 `&lt;p&gt;`；report 的 `stats.blocks > 0`、`stats.blocksDropped >= 1`（footer 被剔除）。 |
| (e) 表格与列表 | 一页含 3 行管道表（表头/分隔/1 行数据）和 3 项列表：解压后的章节必须是 `<table>` + `<tbody>` + 1 个 `<td>`、1 个 `<th>`、3 个 `<li>`，且不残留 `---`；塌成一行会立刻失败。 |
| (m) 插图 | 页块带合法 `bbox`：图从页图裁出、落进 `OEBPS/images/` 与 `<书名>/images/`，章节里 `<img>` 在 `<figcaption>` 之前且 `alt` 用图注；`stats.figuresExtracted === 1`。 |
| (o) 裁图失败 | 注入 `cropRegion` 抛错：该页仍 `ok`，图退化成纯图注，`warnings` 里点名原因——坏框只丢图，不丢页。 |
| (r) 封面 | `cover: true` 时 `OEBPS/images/cover.png` 与 `<书名>/images/cover.png` 同时存在，`report.book.cover` 为 true。 |
| (y)/(an)/(aq) 叶码 | 行内叶码按形状与保护判据删除，`35a`/`9b`/`22a` 不留双空格；英文 `in 1994a study`、裸年份、贴在拉丁字母上的记号、引用形态都不动。 |
| (au) 被页码切断的段落 | `…要塞里出` / `215b` / `生。诗人大毛拉…` 三块重接成一段，句子不再断。 |
| (x) 目录块 | `toc` 块渲染成真正的 `<nav epub:type="toc">`：去引导点、页码进 `.toc-page`、缩进成 `class="toc-N"`。 |
| (ah)/(as) 同页书眉 | 和它自己的 `header` 同页的伪 `h1` 降级为家具，不新开章；控制场景证明真标题不受影响。 |
| (ar)/(be) 章首页标题 | 同一个年章标题在别页是书眉、在本页是标题时不被误杀（页内比较，不是全书比较）。 |

## 覆盖盲区

1. **假宿主太宽容**：从不返回流错误、限流或坏 JSON——那些分支属于已删除的整本转写入口，页服务侧由 `src/service/test.mts` 注入。
2. **验结构不验质量**：断言的是路径、字段、转义、结构，不是 EPUB 排版正确性或块语义对不对；真实扫描件、真实 OCR 叠层、真实 provider 都没有样本。
3. **PDF 是手搓的**：`buildMultiPagePdf` 只写单字体、纯 ASCII 的线性文本，没有分栏、旋转文字、Type3 字体、ToUnicode 缺失等真实排版坑。

断言失败时会逐条打印 `cause：src/...`，指向具体 file:line；**不要为了让日志变绿去改软断言**。
