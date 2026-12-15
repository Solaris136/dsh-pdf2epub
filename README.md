# dsh-pdf2epub

[![CI](https://github.com/Solaris136/dsh-pdf2epub/actions/workflows/ci.yml/badge.svg)](https://github.com/Solaris136/dsh-pdf2epub/actions/workflows/ci.yml)

把整本 PDF 转成可重排 EPUB 3 的 DSH 页服务：插件本身**不调用模型**，只做渲染、判文本层、跑哨兵、裁图、写缓存和装配；谁来看图、开几个子代理，由主会话自己决定。

- **一本一目录**：一本书的全部产物落在 `<PDF 所在目录>/<PDF 文件名>/` 里——EPUB、两个 JSON 边车、`pages/` 页缓存、`images/` 插图、`runs/` 运行记录。一起找得到，一起删得掉。
- **主会话调度**：`pdf2epub_begin` 建 run，`status` 给事实，主会话按剩余页数决定派几个子代理、每个子代理包几页；质量闸门仍在插件里，不靠子代理自觉。
- **可中断、可分批**：页缓存按书和设置共享，批次之间互不污染；最后整本 run 全命中缓存，零模型调用即可出书。
- **`.epub` 直接在 DSH 里读**：文件树点开任意 `.epub` 走文档预览渲染器（`documentPreviews` 的 `epub` 扩展名），不需要外部阅读软件。

## 工作原理

插件暴露五个确定性工具：

```text
pdf2epub_begin   →  pdf2epub_status  →  pdf2epub_page / pdf2epub_submit  →  pdf2epub_assemble
                          ↑______________________|
```

- `begin` 打开 PDF、解析页选择与设置、写 run 记录，返回 `runId`、待转页数和两段系统提示（图片版 / 文本层版）。
- `status` 只报事实：已缓存、待转、失败、degraded、`nextPages`、`ready`。它是唯一权威进度来源。
- `page` 返回一页的输入：缓存命中直接说 `cached:true`；数字版页返回文本层行（不渲染）；扫描页返回 150dpi 页图（image block）和该页的 prompt。
- `submit` 接收模型给出的 blocks：跑页级哨兵，不过就返回 `issues` + `retryNote` 且**不写缓存**；过了就裁插图、写页缓存、记运行结果。可带 `reviews` 多候选做交叉复核。
- `assemble` 要求选中页全部有缓存，缺页就拒绝并列出 `missingPages`；全了就复用原有装配（flatten / 分章 / 脚注 / 目录校正 / EPUB 打包）写三个产物。

页与页没有依赖，所以缓存粒度就是页；模型工作发生在主会话或子代理的 agent turn 里，插件看不到 token 用量（报告的计数器为 0，用每页字符数做代理指标）。

```mermaid
flowchart TD
  A[pdf2epub_begin] --> B[run 记录 + 两段系统提示]
  B --> C[pdf2epub_status]
  C --> D[主会话决定批次与子代理数]
  D --> E[子代理：page → 转写 → submit]
  E --> F{哨兵通过?}
  F -- 否 --> G[retryNote：同页再答一次]
  G --> E
  F -- 是 --> H[裁图 + 页缓存]
  H --> C
  C -- ready --> I[pdf2epub_assemble]
  I --> J[EPUB 3 + book.json + report.json]
```

## 产物目录布局

一本一目录，目录名取自 PDF 文件名（去扩展名，按 Windows 规则清洗），默认就放在 PDF 旁边：

```text
<PDF 所在目录>/<PDF 文件名>/
    <PDF 文件名>.epub                              # 可重排 EPUB 3
    <PDF 文件名>.book.json                         # 阅读视图的数据源
    <PDF 文件名>.report.json                       # 质量报告
    pages/<dpi>-<provider>_<model>/00001.json …    # 逐页缓存，五位补零
    images/fig-<页码>-<序号>.png, cover.png        # 裁切出的插图与封面
    runs/<runId>/run.json, pages/00001.json …      # 运行设置与逐页结果
```

`outputDir` 指到别处时，这个目录就落在那里。目录名和三个文件名共用清洗后的 `outputName`（非法字符换 `_`、去掉末尾点和空格、保留字加 `_`、上限 100 字符），真实取值写在 `report.book.outputName`，绝对路径写在 `report.book.directory`，是否就在 PDF 旁边写在 `report.book.alongsideInput`。

## 安装

本仓库是 DSH bundle（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），装上即启用：

1. DSH 的 Plugins 页点「添加插件」，选择本仓库目录；
2. 或让 agent 调 `plugin_manager`，`action: "install_bundle"`，`target` 指向本仓库绝对路径。

发布版也可以从 npm 安装：

1. DSH 的 Plugins 页点「添加插件」，填 `dsh-pdf2epub`；
2. 或 `plugin_manager` 的 `install_bundle`，`target` 填 `dsh-pdf2epub`（要钉版本就写 `dsh-pdf2epub@0.0.1`）。

npm 上的 `0.0.0` 是最早的空占位包，没有代码；`latest` 从 `0.0.1` 起才是插件本体。发布由 GitHub Release 触发，流程见 [docs/RELEASE.md](https://github.com/Solaris136/dsh-pdf2epub/blob/main/docs/RELEASE.md)。

运行时依赖 `mupdf`（渲染与文本层）和 `fflate`（EPUB 打包），随插件安装。

**所有运行都是纯 OCR 路线**：`begin` 没有 `model` 参数，扫描件页文本经 `ocr-source.py --layout` 产出（无 OCR Key 时回页图由主会话转录），文本层页按规则直接转写。

## 配置项

配置在 `index.ts` 的 `Config` 里声明（发布包里只有编译产物 `dist/index.js`，`src/` 不在 tarball 内）；单次 `begin` 的同名字段优先于配置。

| 键 | 类型 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `dpi` | integer | `150` | 72–300 | 页图渲染 DPI；有效值上限 150（平台把 A4 页缩到约 1092×1540），超出部分只记 `requestedDpi` |
| `splitLevel` | integer | `2` | 1–6 | 装配时从哪级标题开始新章节 |
| `footnotePlacement` | chapter / inline | `chapter` | — | 页脚注的去处：`chapter` 收进本章末尾的「注释」小节，正文标记与注文双向链接；`inline` 保留原位置，就地渲染成 `<aside>` |
| `footnoteLinks` | boolean | `true` | — | 仅 `chapter` 生效：正文标记 ↔ 注文序号互链 |
| `textLayer` | boolean | `true` | — | PDF 自带可信文本层时，从文本转写而不是渲染并上传页图（见「文本层快路径」） |
| `language` | string | `zh-CN` | — | 写入 EPUB 的语言标记；也是注释小节标题的语言 |
| `ocrApiKey` | string | 空 | — | 扫描件的 PaddleOCR API Key（免费）：[OCR 模型 API 申请页](https://aistudio.baidu.com/paddleocr) 开通后填到插件页这一项。只存本机，留空则扫描件回页图由主会话转录 |
| `outputDir` | string | 空（PDF 所在目录） | — | 产物根目录，不存在会自动创建 |

`ocrApiKey` 在插件页填：设置 → 插件 → **dsh-pdf2epub**，页面中间就是这一栏（下面那条「OCR 模型 API 申请」就是申请入口）。保存后立即生效——Key 写进 `~/.dsh-pdf2epub/ocr-credentials.json`（0600）供 `ocr-source.py` 读取，工具输出里只有 `ready`，永远没有 Key。

### 扫描件：怎么拿这个 Key

1. 用百度账号登录 [AI Studio](https://aistudio.baidu.com/)。
2. 在 [OCR 模型 API 申请页](https://aistudio.baidu.com/paddleocr) 开通服务，再到 [Access Token 页面](https://aistudio.baidu.com/account/accessToken) 创建一个访问令牌。
3. 回到上面的插件页，把它粘进 **API Key**，点保存。

额度、限流与错误码见[配额说明](https://ai.baidu.com/ai-doc/AISTUDIO/Xmjclapam)。填好之后 `pdf2epub_begin` 返回的 `ocr.ready` 为 `true`，扫描页由版面解析通道一次识别成结构化块，不再逐页看图。

`reviewModels`、`maxTokens`、`concurrency` 已删除：复核模型由主会话派子代理时指定，并发数就是它自己派多少个子代理。

## 使用入口

**七个 `pdf2epub_*` 工具，没有同步出书的单次调用，也没有侧边栏面板。** 完整的调度流程写在 [`skills/pdf2epub/SKILL.md`](skills/pdf2epub/SKILL.md)，配套 `report-summary.mjs` 读报告。

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `pdf2epub_begin` | `input`、`pages`、`excludePages`、`dpi`、`title` / `author` / `publisher` / `language`、`splitLevel`、`footnotePlacement`、`footnoteLinks`、`textLayer`、`cover`、`outputDir` | 建 run，返回 `runId`、页数、待转页数、两段系统提示、书眉提示 |
| `pdf2epub_status` | `runId`、`limit` | 报 cached / pending / failed / degraded / `nextPages` / `ready` |
| `pdf2epub_page` | `runId`、`page` | 返回一页的输入：缓存记录、文本层 prompt、页图 + prompt，或纯 OCR 运行下规则转写的 blocks 文件 |
| `pdf2epub_submit` | `runId`、`page`、`blocks` 或 `blocksPath`、`notes`、`reviews`、`image` | 跑哨兵、裁图、写缓存；被拒页返回 `retryNote` |
| `pdf2epub_assemble` | `runId` | 缺页拒绝；全了就写 `.epub` / `.book.json` / `.report.json` |
| `pdf2epub_review` | `runId`、`chapter`（可省） | 章节级模型复核输入：按章返回块序列（全局 index/类型/文本/页码） |
| `pdf2epub_review_submit` | `runId`、`decisions` | 存储复核决定（改类型/joinPrev/锚定式小修），组装时自动应用 |

`begin` 的参数语义：

- `pages` / `excludePages` 语法 `"1-5,31-35,73"`（1 起、逗号分隔、闭区间），省略即全书；也接受全角数字、`，`、`、` 和全角/长破折号。
- 纯 OCR 运行：缓存目录叫 `150-ocr`，`pdf2epub_page` 对没有文本层的页**不发图**（回 `mode: "ocr"` 加一句走脚本的提示；无 OCR Key 时例外，回页图由主会话转录），页记录的 `source` 记为 `ocr`，整本没有一个模型调用。
- 纯 OCR 运行遇到文本层可信的页，由插件**按规则直接转写**：`page` 返回 `mode: "auto"` 和一个 `blocksPath`，把文件原样交给 `submit` 即可，同样没有模型调用（规则见下节「排版书」）。
- `cover` 用第 1 页渲染封面 PNG（长边约 1400px）；`textLayer: false` 强制每页都走图片。
- 页数硬上限 5000。

典型一批：

```text
begin(pages:"1-40", model:"provider/vision-model")
status()                      # 40 页待转
# 主会话派 4 个子代理，每个 10 页；子代理循环 page → submit
status()                      # 40 页 cached；failed 里的页交给下一轮
```

最后整本收尾：`begin(pages:"1-N")` + `assemble`，全命中缓存，零模型调用。

### 扫描件：版面解析直接出块

扫描件没有文本层，但**不必**让视觉模型逐页分块。PaddleOCR 的版面解析模型（`PP-StructureV3`）返回的已经是块——标题、正文段、页脚注、表格、插图框——`ocr-source.py --layout` 按标签映射成插件的 block，一次跑完，没有一次模型调用：

```text
node skills/pdf2epub/render-pages.mjs --pdf book.pdf --pages 1-8 --out work/png --manifest work/pages.json
python skills/pdf2epub/ocr-source.py --manifest work/pages.json --out work/blocks --layout
pdf2epub_submit(runId, pages=[{page: 1, blocksPath: "work/blocks/00001.json"}, ...])
```

`blocksPath` 让插件读文件而不是收内联 JSON：页文字不进对话，整本一次也只是一列路径；文件缺失或脚本写了 `error` 的页会被拒，不会悄悄进书。页记录里的 `source` 写成 `ocr`，和模型转写的 `vlm` 分开记账。映射规则、叶码剔除与已知短板（表格合并单元格、脚注跨页续接）见 [`skills/pdf2epub/SKILL.md`](skills/pdf2epub/SKILL.md)。

### 排版书：规则直接出块

有可信文本层的书更省事：字号、行距、首行缩进和页边距本身就是结构。纯 OCR 运行（不传 `model`）里，`page` 把这一页交给规则转写，返回 `mode: "auto"` 和 `blocksPath`：

```text
begin(input="book.pdf")                       # 不传 model，就是纯规则运行
page(runId, pages=[1..8])                     # 每页：mode=auto + blocksPath，零模型调用
submit(runId, pages=[{page: 1, blocksPath: "..."}, ...])
assemble(runId)
```

规则只认几何能证明的东西：字号跳一档是标题（按相对正文的倍率分 h1/h2/h3）、行距变大或首行缩进就另起一段、正文第一行之上的短行是书眉、最后一行之下的号码是叶码（丢弃）、下方小一号的字是页脚注、同一基线上三列以上且连续多行的短行是表格（转成管道表格）。**判不出来的一律留在原段落里**——丢字比多一段更难发现。已知短板：诗歌与多栏索引不会被识别成 verse 或分栏；少于三列的表格按普通段落处理。

## 脚注怎么放

纸上的页脚注印在**这一页最后一行下面**，而重排后没有"页"了：注文留在原地，就等于插在下一页接着写的那句话中间。真实样张（《巴布尔回忆录》第 21 页）读出来是 `…巴拉·库赫山发现带有白` | `① 舒勒《突厥斯坦》…` | `色和红色纹理的石头。`——一段话被劈成两半，中间还夹着一条注。

所以默认 `footnotePlacement: "chapter"`，做三件事：

1. **接回被劈开的段落**。页脚注不是段落边界，跨过它把两半缝回去（`flattenPages` 把 `footnote` 当作可以跨越的空隙，和页边页码同等对待）；跨页被劈成两截的同一条注也接回成一条。
2. **整章收口**。一章的所有注文按印刷顺序收进章末一个 `<div class="endnotes">`，标题按 `language` 取「注 释」或 `Notes`；每条注文是一个普通段落 `<p class="endnote" id="fnN">`。这里刻意**不用** `epub:type="endnotes"` / `epub:type="endnote"` 和 `role="doc-endnotes"` / `role="doc-endnote"`：微信读书把带这组语义的集合当成「注释页」，一章的注文被拆成一条一页、正文也随之消失；纯文本块在微信读书里按普通段落分页，在 Apple Books / Kobo 里链接照样可用。
3. **双向链接**。正文里的 `①` 变成 `<a class="noteref" id="fnref1" href="#fn1" epub:type="noteref" role="doc-noteref">`，注文开头的 `①` 变成 `<a class="noteback" href="#fnref1" epub:type="backlink">`。配对靠**字符相等 + 出现顺序**，不靠位置。

`footnotePlacement: "inline"` 保留旧行为，把注文就地渲染成 `<aside class="footnote" epub:type="footnote">`。`footnoteLinks: false` 则保留章末小节但不生成任何跳转。

## 文本层快路径（省页图）

数字版 PDF 的文字本来就是文件里的字符，渲染成图再让模型"看图读字"等于把已有信息丢掉重买一遍。所以只要这一页的文本层可信，`pdf2epub_page` 就从文本转写：**不渲染、不存 PNG、不上传页图**，只把文字交给模型判断块类型——一行一条，行首带这一行的字号（`[18] Chapter Three` / `[10] In the year 1494…`），标题层级就靠这个字号差来判断。

什么算"可信"由 `assessTextLayer()`（`src/pdf/index.ts`）按文本层自己的证据决定，任一不过就走图片：

| 判据 | 拒绝理由 |
| --- | --- |
| 显著字符不少于 20 | 太少，不值得为它省页图 |
| 至少报了一个字体名 | 取不到字体信息就无法为字符背书 |
| 字体不是扫描件的合成字体 | Tesseract 之类的 OCR 叠层用 `GlyphLessFont` 这种编出来的名字，那种"文字"是对一张图的猜测 |
| 控制字符 / 私用区字符少于 2% | 缺 `/ToUnicode` 的层有字形没字符，照抄会把乱码印进书里 |
| 文本层总长不超过 12000 字符 | 超长的"页"不是书页，交给渲染路径 |

页标记为 `text-layer`；被判不信任、或用 `textLayer: false` 关掉时是 `vlm+text-layer`（有文本层但读的是图），纯扫描件是 `vlm`。`report.stats.pagesFromTextLayer` 只数 `text-layer`。

**什么时候该关掉**：文本层"读得通但读错了"的书（劣质 OCR 叠层，字体名看起来正常）。自动判据看不见这种情况，传 `textLayer: false` 让每页都走图片——已经按文本层缓存过的页会被判为未命中、重新转录。

## 分批转写大书

`pages` / `excludePages` 是分批的基础：不在选择里的页既不会渲染也不会送模型，也不进 EPUB。页缓存**不含**页选择，缓存键是「这本书的第 N 页 + 这套设置」，所以

```text
begin(pages:"1-40")  →  begin(pages:"41-80")  →  …  →  begin(pages:"1-764") + assemble
```

最后一次全量 run 几乎不发模型调用，只是把已转写的页装配成书。

**绝不能靠复制、改名、切片 PDF 来分批**：缓存指纹含绝对路径 + 文件大小 + mtime，动任一项就整本缓存作废。要排除下载站封面页之类的东西，用 `excludePages`，不要动文件。

## `.epub` 在 DSH 里阅读

文件树点开任意 `.epub`（上限 20 GiB，实际只剩宿主内存本身作限）即可：客户端注册 `documentPreviews` 的 `epub` 扩展名（`extensions` / `binaryExtensions` 均为 `['epub']`，`loading: 'renderer'`），宿主 `GET /dsh-pdf2epub/epub?path=…` 解包 OPF、spine 和 nav：默认只返回元数据、目录、CSS 与章节桩（无正文无图片），翻到哪章再以 `&chapter=<id>` 按章取正文和该章图片（服务端缓存最近一本书的解包结果，翻章不重复解压）。图片作为 data URL 内联（单图、累计与解压总量上限均为 20 GiB，超预算的图跳过）——实际上限就是宿主内存，超大文件整本读进内存做预览，机器内存不足时仍可能卡顿。客户端把书的样式作用到 `.p2e-book` 容器并按标签 / 属性白名单重建正文。路径可绝对；工作区相对路径要带 `sessionId`，宿主按该会话工作目录解析。宿主没有 `documentPreviews` 服务时预览跳过，插件其余部分不受影响。

> **实测状态**：desktop profile 下从文件树或 `present` 卡片点开 `.epub` 可正常阅读。

## 产出物

| 文件 | 内容 |
| --- | --- |
| `<name>.epub` | 可重排 EPUB 3，可直接分发或用别的阅读器打开 |
| `<name>.book.json` | 阅读视图数据源：`{ title, author?, language, publisher?, cover, chapters: [{ id, title, level, html }] }` |
| `<name>.report.json` | 逐页质量、缓存与装配统计 |
| `pages/<settings>/NNNNN.json` | 逐页缓存，断点续跑的中间产物 |
| `images/*.png` | 裁切的插图与封面 |
| `runs/<runId>/` | 运行设置与逐页结果（`status` 读取的是这里） |

## report 字段

顶层另有 `schema`（`dsh-pdf2epub/report@1`）、`generatedAt`、`input`、`outputs{epub,report,book}`、`bookJsonPath`、`limitations`。

| 字段 | 内容 |
| --- | --- |
| `book` | `title` / `author?` / `publisher?` / `language` / `pages` / `pagesSelected` / `chapters` / `cover` / `directory` / `outputName` / `alongsideInput` |
| `selection` | 全书运行时为 `null`；否则 `{ pages, excludePages, resolved: [...] }` |
| `models` | `primary`（本次 run 的模型）与 `reviewers[]`（始终为空；复核由子代理在 submit 的 `reviews` 里体现） |
| `stats` | `pagesTranscribed` / `pagesFromTextLayer` / `pagesCrossReviewed` / `pagesDegraded` / `pagesFailed` / `pagesBlank` / `blocks` / `blocksDropped` / `demotedHeadings` / `headingsAsProse` / `blocksJoined` / `blocksRejectedJoins` / `chapters` / `figuresExtracted` |
| `tokens` | 计数器全为 0、`estimated: true`：转写在 agent 会话里，插件看不到用量 |
| `rendering` | `requestedDpi` / `effectiveDpi` / `maxEffectiveDpi` / `note` |
| `timing` | `totalMs` |
| `warnings` | 字符串数组 |
| `pages` | 逐页质量记录 |

`stats.pagesFailed` 统计没产出正文的页（空块、只剩页眉页脚），不是「调用抛异常」。`pagesBlank` 是真空白页（实测墨迹低于页面 0.5%），不计失败。`demotedHeadings` 是被判定为书眉而丢弃的 `h1`/`h2` 数。`headingsAsProse` 是被识破的「伪标题」数。`figuresExtracted` 是真正嵌入的图片数。

`pages[]` 逐页字段：`page` / `source` / `chars` / `baselineChars` / `ratio` / `ok` / `reviewed` / `degraded` / `agreement` / `models` / `issues` / `figures` / `failure` / `blank` / `error` / `raw` / `ms`。进入报告的页要么通过了哨兵，要么是实测空白页：`failure` 只会是 `blank-page`（`ok` 为 `true` 且会进缓存）或 `null`。`unparsable` / `transport` / `reasoning-budget` 只会出现在旧 pipeline 的报告里；没通过 submit 的页不会进报告，它们的状态在 `pdf2epub_status` 的 `failedPages` 里。

## 缓存与重跑

位置：`<bookDir>/pages/<dpi>-<provider>_<model>/NNNNN.json`（五位补零页码）。

- **缓存键**：输入指纹（绝对路径 + 文件大小 + mtime，sha256 前 12 位）+ 设置指纹（生效 dpi + 模型 `provider/model`）+ `PROMPT_VERSION`（当前 `4`）。
- **校验方式**：目录名只带设置指纹；输入指纹与提示词版本写在每条记录里，读回时逐项校验，不符即删掉该条并按未命中重转（自愈）。两本同名的 PDF 共用一个目录，后跑的那本会覆盖前一本的页缓存——这是「目录要人找得到」的刻意取舍。
- **写入条件**：只有产出正文的页才写（真空白页记 `blank: true`）；失败页、空页、只剩页眉页脚的页一律不写。
- **`textLayer: false` 不命中 `text-layer` 缓存**：否则开关会原样返回刚被要求停用的文本；`vlm` / `vlm+text-layer` 的缓存仍然命中。旧条目留在磁盘上，切回 `true` 还能复用。
- **旧布局迁移**：老版本的 `<outputDir>/.pdf2epub-<inputKey>/pages/` 会在 `begin` 新建书目录时被搬进来，失败只记一条 `warnings`。
- **想重转**：换模型或 DPI 会落在新的缓存目录；同一设置下要强制重来，删掉对应的 `pages/<settings>/000NN.json`。

## 已知限制

- **插件不调用模型，也不记账**：token 用量、限流、重试策略都在主会话/子代理那边；报告的 token 字段为 0。
- **子代理开销**：每个子代理都带自己的系统提示和工具 schema；按 10 页一段摊销，不要一页一个。
- **插图只在模型给出可用 bbox 时裁切**：`figure` 块带 `bbox`（归一化四元组）才会按图裁进 EPUB；没有 bbox、bbox 越界或裁切失败时只保留图注。
- **扫描件无文本层**，每页都走图片；复核要主会话自己决定是否开。
- **目录页与正文章题不一致时**，只有带印刷页码的条目会按最近的章标题校正（编辑距离 ≤2、长度差 ≤3）。
- **公式未特殊处理**：没有 MathML / OMML 通道，只能按纯文本近似。
- **未支持加密 PDF**：报 `PDF is password protected: <路径>`。
- **阅读视图不解析 EPUB 2 NCX**：生成的书同时带 `OEBPS/toc.ncx` 与 `<spine toc="ncx">`，那是给只认 NCX 的导入器的兼容回退。

## 测试

```bash
npm ci               # 锁文件安装（prepare 会顺带构建 dist/）
npm run build        # tsc -p tsconfig.json      → dist/
npm run build:test   # tsc -p tsconfig.test.json → dist-test/
npm test             # pretest 先跑两次构建，再跑 6 套编译后的测试
npm run test:harness # 宿主路由 / 客户端 / 预览 / 安全（7 套）
npm run check        # 静态检查 + npm pack 清单（不联网、不发模型调用）
npm run ci           # 完整门禁：check + test + test:harness
```

源码全是 TypeScript：插件入口 `index.ts` / `client.ts` 与 `src/**/*.ts` 编译到 `dist/`，测试脚本是 `src/**/*.test.mts`、`test/**/*.mts`，编译到 `dist-test/`。

`npm test`：`src/pdf/smoke.mts`、`src/model/test.mts`、`src/epub/test.mts`、`src/epub/hardening.test.mts`、`src/service/test.mts`（12，页服务全程：begin/status/page/submit/assemble、缓存复用、缺页拒绝、空白页、插图）、`test/e2e.mts`（块→书的装配回归：假宿主给逐页块，`test/support/book-driver.mts` 直接走 `flattenPages → buildChapters → renderChapterHtml → buildEpub` 与 `buildReport`）。
`npm run test:harness`：`host-check`（五个工具 + skill + 唯一路由）、`epub-route-check`、`client-check`、`locale-check`、`preview-check`、`route-path`、`security-check`。

## 持续集成与合并门禁

`.github/workflows/ci.yml` 在 `push: main`、`pull_request: main` 和手动触发时运行：`static`（静态 + 打包清单）、`test`（Linux Node 20/22/24 + Windows Node 24 跑完整两套测试，真浏览器解析层强制开启）、`ci-ok`（聚合门禁）。

`main` 已开启分支保护：只能通过 PR 合入，必须 `ci-ok` 为绿且分支基于最新 `main`；合并方式固定为平铺（Rebase / Squash and merge，禁止 merge commit）。本地复现与排查见 [docs/CI.md](https://github.com/Solaris136/dsh-pdf2epub/blob/main/docs/CI.md)。

## 许可证

本项目以 **Apache-2.0** 发布（见 `LICENSE`）。

核心依赖 `mupdf`（MuPDF.js，Artifex Software）是 **AGPL-3.0-or-later**，与本项目许可不同。因此**再分发包含该依赖的产物时须遵守 AGPL**。第三方组件清单与各自许可见 `NOTICE`。

若在意许可证兼容性，可替换渲染后端：`src/pdf/index.ts` 是对 mupdf 的唯一耦合点。
