---
name: pdf2epub
description: 把 PDF 转成可重排 EPUB 3 的页服务协议：全部由主会话处理——用 pdf2epub_begin 整本起跑，循环 pdf2epub_page/submit（无批量上限，整本可一次传）转写到 pdf2epub_status 的 ready 为止，最后 pdf2epub_assemble 出书。不派子代理。适用于整本书、扫描件、失败页重试、单页重做和接着跑转了一半的书。
---

# pdf2epub：把一本书拆成可调度的小步

这个插件的工具里**没有任何模型调用**。它们只做确定性的事：渲染页、判文本层、跑哨兵、裁图、写缓存、装配 EPUB。模型工作全部发生在你（主会话）身上：**不派子代理**，你自己循环 `page → submit` 把整本转完。每段页数由你定（工具无批量上限，见第 3 节）：文本/auto/ocr 路线整本一次传完，图片路线按你的上下文分段、重复这一步直到 `status.ready`——用户侧仍是一次交一整本；页缓存逐页落盘，中途停下也能续跑。

核心循环只有五步：

```text
pdf2epub_begin  →  pdf2epub_status  →  pdf2epub_page / pdf2epub_submit  →  pdf2epub_assemble
                         ↑______________________|
```

## 0. 先决定主会话走哪条路线

- `begin` 没有 `model` 参数：所有运行都是纯 OCR 路线（页文本来自 ocr-source.py 版面解析、文本层规则、或无 Key 时回看页图的 agent 转录），设置里也没有 primaryModel 了。
- 默认就是你自己看图：主会话循环 `page → submit`。代价是页图会累积进你的上下文，扫描大书尤其明显——但页缓存逐页落盘，上下文吃紧或中断后从 `nextPages` 续跑即可，不会丢已转的页。所以大书的处理是「一次任务、内部循环、可续跑」，不是另开一条流程。
- 主会话只负责跑脚本和提交 `blocksPath`，脚本一次跑完整本即可；例外是无 OCR Key 且页面无可用文本层时，`page` 会回页图给主会话自己转录。
- 扫描件就是纯 OCR 运行（见第 7 节的版面解析通道）：`pdf2epub_page` 对没有文本层的页不发图（无 Key 的例外见上条）。

## 1. begin：建 run，拿协议

```text
pdf2epub_begin(input="/abs/book.pdf")   # 整本，纯 OCR 路线（无 model 参数）
```

- 没有 `model` 参数：所有运行都是**纯 OCR 运行**——缓存目录叫 `150-ocr`，页记录 `source` 记 `ocr`，整本没有模型调用（页图只在无 OCR Key 时发给主会话自己转录）。纯 OCR 运行里 `page` 对没有文本层的页回 `mode: "ocr"`（不附页图），对文本层可信的页回 `mode: "auto"` 加一个 `blocksPath`——那条规则是确定性的，把文件原样交给 `submit` 就行。要整本强制走 OCR，`begin` 传 `textLayer: false`。
- `pages` / `excludePages` 决定这次 run 覆盖哪些页；省略就是整本（默认如此，一次交整本；只有续跑、排除封面页或重做页时才传）。**页缓存按书和设置共享**，所以中途的每一段都会被最终整本 run 复用。
- 返回 `runId`（之后每个工具都要带）、页数、已缓存/待转页数、`system.image` 与 `system.text` 两段系统提示、书眉提示。
- **书名、作者、出版社、封面、语言、分章深度都只在 begin 生效**（`title` / `author` / `publisher` / `cover` / `language` / `splitLevel`），`assemble` 只接 `runId`。起跑那次 `begin` 就把元数据和 `cover:true` 给全，一次到位；探针页模式用同一个 run 看，不要先 `begin` 探一次、收尾再 `begin` 第二次。
- 想换模型或 DPI 就开新 run；旧缓存还在，只是不命中。

## 2. status：拿事实，做调度

```text
pdf2epub_status(runId)
```

返回 `cached` / `pending` / `failed`、`failedPages`、`nextPages`、`ready`。**这是唯一权威的进度来源**；你自己的印象只当提示，每段做完都回这里对一次。

主会话循环（没有调度这一步）：

- 用 `status(runId, segment=N)` 拿下一段待转页（`segments` 已按你给的段大小切好；文本/auto/ocr 路线直接整本一段，图片路线按上下文分段），做完那段的 `page → submit` 后再 `status` 取下一段，直到 `ready:true`。
- `failed` 不为 0 时，失败页不在 `nextPages` 里：把失败页重新 `page → submit` 一次，或按第 4 节复核。
- `ready:true` 之前不要 `assemble`。

## 3. 主会话直跑：一段两次工具调用，循环到整本转完

`pdf2epub_page` 和 `pdf2epub_submit` 都接受批量，而且没有页数上限：一本书写在一次 `pages:[1..N]` 里就能整本一次传完。**用批量，不要一页一往返**——每次工具往返都会把整段上下文重新计费一遍。唯一的实际约束是成本本身：图片路线的每一页图都落进同一次回复，批越大回复越贵、也越容易被单次回复截断，所以视觉转写仍按你上下文能装下的段来走（实践中一段仍以几页到十几页为宜）；text/auto/ocr 页不带图，整本一次最划算。页缓存保证随时停、随时从下一段续跑。

```text
对 runId=<RUN_ID> 的下一段（status 给出的 pages 列表）只做这几步，然后回 status 取下一段：

1. 一次调用取回整段：pdf2epub_page(runId, pages=[A..B])。
2. 返回里 cached:true 的页已有答案，跳过，不要重复提交。
3. mode=image → 用下面的 system.image 作为规则，看工具结果里附带的页图（按 pages 的顺序）；
   mode=text  → 用下面的 system.text 作为规则，转写 prompt 里的文本行。
4. 一次性提交整段：pdf2epub_submit(runId, pages=[
     {page: <n>, blocks: [{type,text,continues?}...]},
     ...
   ])。
   blocks 的第一项必须覆盖这一页的第一段；页眉/页脚/页码也要按规则标成 header/footer/page-number。
5. accepted:false 的页在 results 里带着 retryNote：只重答那一页（pdf2epub_submit(runId, page, blocks)），
   最多一次。degraded:true 只记录，不要重试。
6. 回到 pdf2epub_status 取下一段；ready:true 就停下来去 assemble。
```

注意：

- 装配只在 `status.ready` 之后由你做一次（补失败页时除外），不要每段都试。
- 你转写时用的 `system.image` / `system.text` 就是 `begin` 返回的那两段，已经在你自己的上下文里，直接按它做，不要删改——它们和缓存里的 `PROMPT_VERSION` 是一套。
- 一段里可以混着 image / text / auto / ocr 页，各按各自 mode 处理，不用分开跑：auto 和 ocr 页不给图，把 `blocksPath` 原样交给 `submit`。

## 4. 失败页、复核与重做

- `submit` 拒绝的页**不会写缓存**，所以下次 `page` 会重新给图；这不是重复收费，是真正的重试。
- 一页连试两次仍不过，或者 `status.degraded` 里出现可疑页：你把同一页重新 `page` 看一次图、再转一遍，把前后两次的 `blocks` 作为 `reviews` 传给同一个 `pdf2epub_submit`（这没有独立复核的交叉性，只是给这页留一条 agreement 记录，告诉你答得稳不稳）：

```text
pdf2epub_submit(runId, page, blocks=<你的答案>, reviews=[{blocks:<复核1>},{blocks:<复核2>}])
```

  工具会取 medoid 并记录 `agreement`；低于 0.9 会标 `degraded`，但页仍进书。

- 整页始终失败（例如模型一直返回空块）：这页会留在失败状态。要么换模型/重试，要么在最终整本 run 里用 `excludePages` 明确排除它——不要假装它已经转好。
- **已经进书的页要改字，用 `redo`，不要手改缓存文件**：

```text
pdf2epub_page(runId, page=236, redo=true)   # 丢掉缓存并重新给图
pdf2epub_submit(runId, page=236, blocks=[...])
```

  对已缓存页直接 `submit` 是空操作（返回 `cached:true`）；`redo` 是唯一让这一页重新可写的入口。重做一页要重新看一次图，只对真读出来的错字用。

## 5. assemble：缺页就拒绝

```text
pdf2epub_assemble(runId)
```

- 选中页有任何一页没缓存，返回 `ok:false` + `missingPages`；补完再调。整本 `submit` 之后可直接 `assemble`（它的缺页清单就是权威的缺页列表），不必先绕一轮 `status`——`status` 只在需要区分 failed/degraded 归因时再看。
- 成功返回 `.epub`、`.report.json`、`.book.json` 的绝对路径，以及页数/章数/degraded/blank。
- 报告里的 token 计数是 0：转写发生在 agent 会话里，插件看不到用量；用每页字符数和报告里的 page 记录做质量检查。
- 装配是纯确定性的，随时可以重跑：改缓存、改元数据之后重新 `begin` + `assemble` 不花钱。

## 6. 整本书的收尾

整本循环跑完、`status.ready` 为真后直接 `assemble`（元数据已在起跑的 `begin` 里给全）。只有中途想改元数据或补封面时，才重新 `begin` 一次再 `assemble`——命中缓存，**零模型调用**，只重裁插图和装配。

## 7. 事后统一修正：先用脚本，再考虑模型

书装出来之后，错的大部分不是句子，是译名里的一个形近字。这类书通常自带**译名对照表/索引**——那就是全书认可的写法，可以拿来当词表，纯脚本核对，一次几秒，不花 token：

```text
node skills/pdf2epub/glossary-audit.mjs <book>/pages/<cacheKey>            # 只报告
node skills/pdf2epub/glossary-audit.mjs <book>/pages/<cacheKey> --fix --only 米儿儺,米儿咋
node skills/pdf2epub/glossary-audit.mjs <book>/pages/<cacheKey> --fix --only 旧词=新词
```

- 脚本自动把 `toc` 占多数的书末页认成索引页（不对就用 `--index 727-746`），把索引里的名字拆成 `·` 分隔的词条，再拿正文里 `·` 连接的人名地名比对。
- 只报「全书只出现一次、且与词条差一个字符」的，默认三个字以上；两个字的不自动改——`雅克` 与 `伯克` 也只差一个字符，但那是两个人。
- **它只判译名，不判句子。** 候选要人（或一次文本模型）裁决；`--fix` 只改 `--only` 点名的那些。
- 改完重新 `assemble` 就生效：不调模型、不花钱。

真正要统一润色全文时，**用文本模型，不要再喂图**：一本书约 50 万字，纯文本分块校对是几十次调用、几十万 input token 量级；重看一遍图是同一个数量的两倍以上，还要再按页对回结构。先脚本筛译名，剩下的再让文本模型分块读，是这套流程里最便宜的收尾。

### 扫描件没有文本层时：OCR 当输入源

两步：渲染成 PNG，再让 OCR 把图变成页内容。**优先走版面解析**——它直接给出块（标题、正文段、脚注、表格、插图框），脚本按标签映射成插件的 block，这一段完全不需要模型：

```text
node skills/pdf2epub/ocr-book.mjs --pdf book.pdf --work work --pages 1-N --workers 12   # 渲染+版面解析+失败补跑一条命令
# （展开就是 render-pages.mjs 生成 pages.json，再 ocr-source.py --layout --workers 12 --retries 3，两步等价）
pdf2epub_submit(runId, pages=[{page: 1, blocksPath: "work/blocks/00001.json"}, ...])
```

- 只有**远端**这一条路：PaddleOCR 官方 API（免费额度）。在插件设置页填一个 OCR API Key 就行，本地不装模型、不占 CPU，返回的是行框。`pdf2epub_begin` 的 `ocr.ready` 为 true 即配好；报 401 说明 Key 不对或过期，重取一个。
- `blocksPath` 让插件自己读文件：页文字不进对话，整本的路径可一次提交（无批量上限），主会话不用看页内容。这条路连脚本带提交都是真·一次跑完整本。脚本自带并发（`--workers`）与失败补跑（`--retries` 默认再跑三轮，每页最多试 4 次），远程偶发 500 不用整本重跑命令；它只跳过已有 `blocks` 的页，写了 `error` 的页下一趟自动重做。缺文件或脚本写了 `error` 的页会被直接拒，不会偷偷进书。
- 映射是纯规则：`doc_title`/`paragraph_title` → 标题，`text` → 段落，`footnote` → 页脚注，`header`/`footer`/`number` → 页眉页脚页码（装配时丢弃），`image`/`chart` → 插图（框归一化后交给插件裁图），`table` → 管道表格。钻进正文的外侧叶码按「行左边缘在版心外 + 行首是数字加字母」剔掉，两种写法都认：`55a 人的欺骗之词`（带空格）和 `42a金，白银…`（贴着下一个字）；版面模型漏标页码时，再从行框里把页边距中的纯叶码补成 `page-number`。
- 页记录的 `source` 写成 `ocr`，和模型转写的 `vlm` 分开记账。
- 版面模型对合并单元格并不总对，表格页值得单独核对；页脚注的跨页续接（`continues`）它也判断不了。
- 已经写好的页会跳过：整本跑到一半断了，重跑同一条命令只补缺的页；要重做某一页就删掉它的 `blocks/NNNNN.json`，或者加 `--force`。
- 这条映射没有任何模型参与，所以改完先跑一次离线自检：`python skills/pdf2epub/ocr-source.py --check`（不联网、不读 Key，几毫秒）。它固定的是两个真实缺陷的回归——粘连叶码漏网、漏标的页码消失。

散行模式（不加 `--layout`）仍然保留：输出「按阅读顺序排好的文字行」，分块交给模型判断，适合版面模型认不出结构的书，或需要按分栏重排的索引页：

```text
python skills/pdf2epub/ocr-source.py --manifest work/pages.json --out work/ocr.json
```

> 注意：现在 `begin` 可以完全不传路由；缓存目录会记成 `150-ocr`，这条路里没有任何模型调用。

反过来，**有文本层**的书也有一条零模型路：纯 OCR 运行里 `page` 直接按规则转写（字号跳档、行距、首行缩进、页边距、表格基线），返回 `mode: "auto"` 和 `blocksPath`，照原样 `submit` 即可。规则保守——判不出结构的一律留在原段落里；诗歌、多栏索引不识别，少于三列的表格按段落处理。

## 8. 主会话直跑的硬规则

1. **批量取、批量交**：能一次就一次——text/auto/ocr 路线整本就是 2 次调用（page+submit）；图片路线按上下文分段、每段 2 次。逐页做是段数的好几倍，而每次往返都要把前面所有页图重新算一遍。
2. **每段做完回 `status` 对一次**：页图已经累积进你的上下文，后面的账单只会越来越贵；进度只认 `status` 的 `nextPages`/`ready`，不要凭印象接着往下猜页码。中断就中断，页缓存保证从下一段续跑。
3. **系统提示不外传、不改写**：`begin` 返回的 `system.image` / `system.text` 就在主会话上下文里，直接照着转。

## 9. 章节级模型复核（可选，组装前）

规则组装解决不了的语义问题（句子型假标题、段落该不该缝、年份层级、脚注配对）可以在 `status.ready` 后用一轮**章节级复核**处理——只看块文本，不看图：

```text
pdf2epub_review(runId, chapter="ch012")        # 一次一章：块带全局 index/类型/文本/页码
pdf2epub_review_submit(runId, decisions)       # [{index, type?, joinPrev?, fixes?: [{find, replace}]}]
pdf2epub_assemble(runId)                       # 自动应用已存修正后组装
```

- 修正只允许三类：改块类型（如把假标题降为 `p`）、`joinPrev` 把断段缝回上一段、锚定式 `find→replace` 小修（服务端要求目标串存在、每块长度变化 ≤24 字）。不能借复核改写正文。
- 决定按块 index 合并存储，逐章多批提交互不覆盖；`assemble` 的报告里记 `reviewedBlocks`，并有 `suspectedTypos`（儿亿/己经等形近字残余与 `…` 丢字占位）。
- `…`（中文字之间单个省略号）多半是 OCR 丢字，文本复核补不回来：对报告标记的页直接用原图重跑：`ocr-book.mjs --pages N --dpi 400` 单页重新 OCR（扫描页这就是原图直出，矢量页渲染也不降采样），以 `pdf2epub_page(..., redo=true)` 的方式替换提交，然后重新 `assemble`；仍丢字的在 `suspectedTypos` 报告中保留标记，人工核对原图订正该页。
- 复核是可选增强：不提交任何决定时，行为与以前完全一致。

## 不要做的事

- 不要为了分批复制、改名或切片 PDF：输入指纹含绝对路径、大小和 mtime，一变整本缓存作废。
- 不要在没调用 `pdf2epub_page` 的页上直接 `submit`——**除非**走 OCR：那条路的输入是这一页渲染出来的 PNG，脚本产出的 `blocksPath` 就是它的答案。
- 不要在 `status.ready` 为 false 时反复 `assemble`；先补 `missingPages`。
- 不要手改 `pages/` 下的缓存 JSON：用 `redo` 重转，或者用 `assemble` 重装。手改会让 `chars` 等记账字段和正文不一致。
- 不要把 `system.image` / `system.text` 删掉或改写后转写：它们和缓存里的 `PROMPT_VERSION` 是一套。
