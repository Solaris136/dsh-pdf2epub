---
name: pdf2epub
description: 把 PDF 转成可重排 EPUB 3 的页服务协议：主会话用 pdf2epub_begin/status 决定批次与子代理数量，子代理用 pdf2epub_page/submit（支持一次 8 页的批量）转写，最后 pdf2epub_assemble 出书。适用于整本书、扫描件、分批转写、失败页重试、单页重做和接着跑转了一半的书。
---

# pdf2epub：把一本书拆成可调度的小步

这个插件的工具里**没有任何模型调用**。它们只做确定性的事：渲染页、判文本层、跑哨兵、裁图、写缓存、装配 EPUB。模型工作发生在你（主会话）或你派出的子代理身上，所以**要不要子代理、开几个、每段多少页，由你决定**。

核心循环只有五步：

```text
pdf2epub_begin  →  pdf2epub_status  →  pdf2epub_page / pdf2epub_submit  →  pdf2epub_assemble
                         ↑______________________|
```

## 0. 先决定谁来看图

- `pdf2epub_begin` 的 `model` 必须是**能读图片**的 `provider/model`。插件在 begin 时会向宿主确认这条路由是否声明图像输入；不支持会直接拒绝。
- 如果你自己的模型就能读图，可以不派子代理，自己循环 `page → submit`。书大时这会吃满你的上下文，通常不划算。
- 否则用 `subagent` 派子代理，并在派发时**显式指定同一个 `provider/model`**（`subagent` 的 `provider` / `model` 参数）。子代理必须是视觉模型，否则它看到的只是占位文本。
- 扫描件还能**一个模型都不找**：`begin` 不传 `model`（且设置里 `primaryModel` 为空）就是纯 OCR 运行，见第 7 节的版面解析通道。这时 `pdf2epub_page` 对没有文本层的页不发图。

## 1. begin：建 run，拿协议

```text
pdf2epub_begin(input="/abs/book.pdf", model="provider/vision-model", pages="1-40")
```

- `model` 可以省略：省略（且 `primaryModel` 为空）就是**纯 OCR 运行**——缓存目录叫 `150-ocr`，页记录 `source` 记 `ocr`，整本没有模型调用。纯 OCR 运行里 `page` 对没有文本层的页回 `mode: "ocr"`（不附页图），对文本层可信的页回 `mode: "auto"` 加一个 `blocksPath`——那条规则是确定性的，把文件原样交给 `submit` 就行。要整本强制走 OCR，`begin` 传 `textLayer: false`。
- `pages` / `excludePages` 决定这次 run 覆盖哪些页；省略就是整本。**页缓存按书和设置共享**，所以一批的缓存会被后面的批次和最终整本 run 复用。
- 返回 `runId`（之后每个工具都要带）、页数、已缓存/待转页数、`system.image` 与 `system.text` 两段系统提示、书眉提示。
- **书名、作者、出版社、封面、语言、分章深度都只在 begin 生效**（`title` / `author` / `publisher` / `cover` / `language` / `splitLevel`），`assemble` 只接 `runId`。想要带元数据与封面的成品，收尾也要重新 `begin` 一次再 `assemble`——命中缓存，零模型调用。
- 想换模型或 DPI 就开新 run；旧缓存还在，只是不命中。

## 2. status：拿事实，做调度

```text
pdf2epub_status(runId)
```

返回 `cached` / `pending` / `failed`、`failedPages`、`nextPages`、`ready`。**这是唯一权威的进度来源**；子代理的自我汇报只当提示。

调度建议（可以按书的实际情况调整）：

- **每个子代理 8 页，一轮同时开 6–8 个**：8 页正好是一次 `pages:[...]` 批量，子代理两次工具调用就干完一段（见第 3 节）。
- 一轮结束再 `status`，决定下一轮。子代理内部**不要**调 `status`，那只是白花一次往返。
- `failed` 不为 0 时，失败页仍在 `nextPages` 之外：它们需要重新 `pdf2epub_page` 再提交，或开复核。
- `ready:true` 之前不要 `assemble`。

## 3. 子代理：一段两次工具调用

`pdf2epub_page` 和 `pdf2epub_submit` 都接受批量：`page` 一次最多 8 页，`submit` 一次同样最多 8 页。**用批量，不要一页一往返**——每次工具往返都会把整段上下文重新计费一遍，20 页逐页做是把同一批页图的账单付了二十次。

```text
把 runId=<RUN_ID> 的第 <A>-<B> 页转成结构化块。只做这几步：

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
6. 最后返回 {"done":[...],"failed":[...],"degraded":[...]}。

system.image:
<把 begin 返回的 system.image 原样放这里>

system.text:
<把 begin 返回的 system.text 原样放这里>
```

注意：

- 子代理不需要、也不应该自己装配；装配只由主会话在 `status.ready` 之后做。
- **别把两段系统提示抄进 38 个派发提示里**：把它们连同 runId 写进一个工作文件（比如 `work/transcribe-protocol.md`），派发时只说"先读这个文件"。主会话因此不用为每个子代理重写一遍协议，子代理也只读一次。

## 4. 失败页、复核与重做

- `submit` 拒绝的页**不会写缓存**，所以下次 `page` 会重新给图；这不是重复收费，是真正的重试。
- 一页连试两次仍不过，或者 `status.degraded` 里出现可疑页：开 1–2 个复核子代理，各自用同一套提示转写同一页，把它们的 `blocks` 作为 `reviews` 传给同一个 `pdf2epub_submit`：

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

- 选中页有任何一页没缓存，返回 `ok:false` + `missingPages`；补完再调。
- 成功返回 `.epub`、`.report.json`、`.book.json` 的绝对路径，以及页数/章数/degraded/blank。
- 报告里的 token 计数是 0：转写发生在 agent 会话里，插件看不到用量；用每页字符数和报告里的 page 记录做质量检查。
- 装配是纯确定性的，随时可以重跑：改缓存、改元数据之后重新 `begin` + `assemble` 不花钱。

## 6. 整本书的收尾

分批跑完后，再 `pdf2epub_begin(pages:"1-N", model=同一个, title=..., author=..., cover=true)`，再 `assemble`。所有页命中缓存，**零模型调用**，只重裁插图和装配。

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
node skills/pdf2epub/render-pages.mjs --pdf book.pdf --pages 1-8 --out work/png --manifest work/pages.json
python skills/pdf2epub/ocr-source.py --manifest work/pages.json --out work/blocks --layout
pdf2epub_submit(runId, pages=[{page: 1, blocksPath: "work/blocks/00001.json"}, ...])
```

- 只有**远端**这一条路：PaddleOCR 官方 API（免费额度）。在插件设置页填一个 OCR API Key 就行，本地不装模型、不占 CPU，返回的是行框。`pdf2epub_begin` 的 `ocr.ready` 为 true 即配好；报 401 说明 Key 不对或过期，重取一个。
- `blocksPath` 让插件自己读文件：页文字不进对话，八页批次也只有八个路径。缺文件或脚本写了 `error` 的页会被直接拒，不会偷偷进书。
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

## 8. 省 token 的三条硬规则

1. **批量取、批量交**：一个子代理 8 页 = 2 次工具调用。逐页做是 16 次，而每次都要把前面所有页图重新算一遍。
2. **一段一个子代理，别让一个子代理跑 20 页**：子代理的上下文只会累加，页图越多，后面每一次往返越贵；到第 20 页时它每次都在为前 19 页的图付钱。宁可多派几个短命子代理。
3. **协议放文件里**：系统提示只写一次到工作文件，派发提示保持三五行。

## 不要做的事

- 不要为了分批复制、改名或切片 PDF：输入指纹含绝对路径、大小和 mtime，一变整本缓存作废。
- 不要在没调用 `pdf2epub_page` 的页上直接 `submit`——**除非**走 OCR：那条路的输入是这一页渲染出来的 PNG，脚本产出的 `blocksPath` 就是它的答案。
- 不要在 `status.ready` 为 false 时反复 `assemble`；先补 `missingPages`。
- 不要手改 `pages/` 下的缓存 JSON：用 `redo` 重转，或者用 `assemble` 重装。手改会让 `chars` 等记账字段和正文不一致。
- 不要把 `system.image` / `system.text` 删掉或改写后再给子代理：它们和缓存里的 `PROMPT_VERSION` 是一套。
