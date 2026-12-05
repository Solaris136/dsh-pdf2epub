# dsh-pdf2epub

[![CI](https://github.com/Solaris136/dsh-pdf2epub/actions/workflows/ci.yml/badge.svg)](https://github.com/Solaris136/dsh-pdf2epub/actions/workflows/ci.yml)

把整本 PDF 转成可重排 EPUB 3 的 DSH 插件：每页渲染成图交给视觉模型转录，弱页自动多模型交叉复核，逐页磁盘缓存可断点续跑，最后连 token 账单一起交代。

- **一本一目录**：一本书的全部产物落在 `<PDF 所在目录>/<PDF 文件名>/` 里——EPUB、两个 JSON 边车、`pages/` 页缓存、`images/` 插图。一起找得到，一起删得掉。
- **全自动**：给一个 PDF 就跑到底；坏页不阻塞成书，页级哨兵 + 交叉复核把可疑页标成 `degraded`，不假装通过。
- **可分批**：`pages` / `excludePages` 把 700 页的书拆成任意批次慢慢跑；页缓存与批次无关，最后全量跑一轮几乎零模型调用即可出书。
- **token 账单分账**：`report.tokens` 只记本次消耗，缓存命中的历史花费单独放在 `tokens.reused`。
- **`.epub` 直接在 DSH 里读**：文件树点开任意 `.epub` 走文档预览渲染器（`documentPreviews` 的 `epub` 扩展名），不需要外部阅读软件。

## 工作原理

PDF 按 `dpi`（有效上限 150）渲染成页图，每页一次视觉转录，模型按 `src/model/prompt.ts` 的 14 条铁律返回结构化块（标题、段落、列表、表格、图注、脚注、页眉页脚等）。**页图不是每页都发**：PDF 自带可信文本层时（数字版书），这一页从文本转写，渲染和上传都省掉，见下面「文本层快路径」。页级哨兵做确定性检查：块非空、无控制字符、单块不超过 12000 字符；该页有文本层且基线不少于 120 字符时，转录字数还须落在基线 ±15% 内。哨兵不过先在主模型上带问题重试一次；仍不过、或页面本就没有文本层，则交给 `reviewModels` 交叉复核，按字符相似度选 medoid，一致性低于 0.9 记 `degraded`。装配阶段再做确定性的修复（书眉逐页降级、页码 / 叶码清除、标点归一、标题层级 clamp、括号配对、跨页与跨家具续接），按 `splitLevel` 切章，写出 EPUB 3、`book.json` 和 `report.json`。

前 3 页按顺序跑：它们的页眉页脚给全书做提示，第 2、3 页还各自拿到上一页的结尾；其余页按 `concurrency` 并发。页与页没有依赖，所以缓存粒度就是页。

```mermaid
flowchart TD
  A[PDF] --> B[渲染页图 dpi≤150]
  B --> C[逐页视觉转录 primaryModel]
  C --> D{页级哨兵}
  D -- 通过且有文本层 --> F[装配 / 切章 / 确定性修复]
  D -- 失败或无文本层 --> E[弱页交叉复核 reviewModels + medoid]
  E --> F
  F --> G[EPUB 3 + book.json + report.json]
```

## 产物目录布局

一本一目录，目录名取自 PDF 文件名（去扩展名，按 Windows 规则清洗），默认就放在 PDF 旁边：

```text
<PDF 所在目录>/<PDF 文件名>/
    <PDF 文件名>.epub                              # 可重排 EPUB 3
    <PDF 文件名>.book.json                         # 阅读视图的数据源
    <PDF 文件名>.report.json                       # 质量报告 + token 账本
    pages/<dpi>-<provider>_<model>/00001.json …    # 逐页缓存，五位补零
    images/fig-<页码>-<序号>.png, cover.png        # 裁切出的插图与封面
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

**必须配置 `primaryModel` 才能转换。** 留空不阻止插件加载（工具仍在），调用时才报 `primaryModel is not configured`。单次调用传 `model` 可以覆盖配置。

## 配置项

配置在 `index.ts` 的 `Config` 里声明（发布包里只有编译产物 `dist/index.js`，`src/` 不在 tarball 内）；单次转换的同名字段优先于配置。

| 键 | 类型 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `primaryModel` | string | 空 | — | 主转录模型，`provider/model`，须支持图片输入 |
| `reviewModels` | string[] | `[]` | — | 弱页交叉复核模型；为空时弱页只标 `degraded` |
| `dpi` | integer | `150` | 72–300 | 页图渲染 DPI；有效值上限 150（平台把 A4 页缩到约 1092×1540），超出部分只记 `requestedDpi` |
| `maxTokens` | integer | `4000` | 512–16000 | 单页转录的输出上限 |
| `concurrency` | integer | `4` | 1–16 | 同时转录的页数（每批前 3 页仍顺序跑） |
| `splitLevel` | integer | `2` | 1–6 | 从哪级标题开始新章节 |
| `footnotePlacement` | chapter / inline | `chapter` | — | 页脚注的去处：`chapter` 收进本章末尾的「注释」小节，正文标记与注文双向链接；`inline` 保留原位置，就地渲染成 `<aside>` |
| `footnoteLinks` | boolean | `true` | — | 仅 `chapter` 生效：正文标记 ↔ 注文序号互链；关掉后两侧都只是普通字符 |
| `textLayer` | boolean | `true` | — | PDF 自带可信文本层时，从文本转写而不是渲染并上传页图（见下面「文本层快路径」）；关掉强制每页都走图片 |
| `language` | string | `zh-CN` | — | 写入 EPUB 的语言标记；也是注释小节标题的语言（中文「注 释」，其他 `Notes`） |
| `outputDir` | string | 空（PDF 所在目录） | — | 产物根目录，不存在会自动创建 |

数值经 `index.ts` 归一化后再由 pipeline clamp 一次；传无法转成数字的值时落到区间下界。

## 使用入口

**只有一个：agent 工具 `pdf2epub`**（对话里调用，同步等到成书才返回）。侧边栏面板已退役——转书是批量活，点面板反而是打扰；大书按批转的流程写在 `skills/pdf2epub/SKILL.md` 里，配套 `report-summary.mjs` 读报告、算下一批。

转换完的书在文件树里点开就能读（见下面「`.epub` 在 DSH 里阅读」），这是客户端仍然保留的唯一界面。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `input` | string | 必填，PDF 路径（绝对，或相对工作目录） |
| `outputDir` | string | 产物根目录；缺省用配置，再缺省用 PDF 所在目录 |
| `model` | string | 覆盖 `primaryModel`，须支持图片输入 |
| `reviewModels` | string[] | 覆盖 `reviewModels`；空数组表示弱页只标 `degraded` |
| `dpi` | number | 72–300，有效值封顶 150；报告记 `requestedDpi` / `effectiveDpi` |
| `maxTokens` | number | 单页输出上限，512–16000 |
| `concurrency` | number | 同时转录页数，1–16 |
| `splitLevel` | number | 切章标题级别，1–6 |
| `footnotePlacement` | string | `chapter` / `inline`，覆盖 `footnotePlacement`；见下面「脚注怎么放」 |
| `footnoteLinks` | boolean | 覆盖 `footnoteLinks`：`false` 时不生成任一次跳转 |
| `textLayer` | boolean | 覆盖 `textLayer`：`false` 时每一页都渲染成图再转录 |
| `pages` | string | 要转换的页，语法 `"1-5,31-35,73"`（1 起、逗号分隔、闭区间）；省略即全书 |
| `excludePages` | string | 要排除的页，语法同 `pages`；在 `pages` 之后生效（`pages: "1-3"` + `excludePages: "2"` 只转 1、3） |
| `cover` | boolean | 用第 1 页渲染封面 PNG（长边约 1400px）并声明为包封面；默认关 |
| `title` / `author` / `publisher` | string | 覆盖 EPUB 元数据；优先级为 调用方 > PDF 自身 `/Title`、`/Author` > 文件名 |
| `force` | boolean | 忽略页缓存全部重转 |

返回 `ok`、`epubPath`、`reportPath`、`bookJsonPath`、`pages`、`chapters`、`tokens{input,output,total}`、`degradedPages`。细节（逐页失败、缓存命中、token 账本）在 `reportPath` 指向的 JSON 里，用 `skills/pdf2epub/report-summary.mjs` 一行看完。页数硬上限 5000。

大书按批转：`pages:"1-40"` → 读报告 → `pages:"41-80"` …… 最后 `pages:"1-764"` 装配（全命中缓存，零模型调用）。完整流程和验收标准见 `skills/pdf2epub/SKILL.md`。

## 脚注怎么放

纸上的页脚注印在**这一页最后一行下面**，而重排后没有"页"了：注文留在原地，就等于插在下一页接着写的那句话中间。真实样张（《巴布尔回忆录》第 21 页）读出来是 `…巴拉·库赫山发现带有白` | `① 舒勒《突厥斯坦》…` | `色和红色纹理的石头。`——一段话被劈成两半，中间还夹着一条注。

所以默认 `footnotePlacement: "chapter"`，做三件事：

1. **接回被劈开的段落**。页脚注不是段落边界，跨过它把两半缝回去（`flattenPages` 把 `footnote` 当作可以跨越的空隙，和页边页码同等对待）；跨页被劈成两截的同一条注也接回成一条。
2. **整章收口**。一章的所有注文按印刷顺序收进章末一个 `<div class="endnotes">`，标题按 `language` 取「注 释」或 `Notes`；每条注文是一个普通段落 `<p class="endnote" id="fnN">`。这里刻意**不用** `epub:type="endnotes"` / `epub:type="endnote"` 和 `role="doc-endnotes"` / `role="doc-endnote"`：微信读书把带这组语义的集合当成「注释页」，一章的注文被拆成一条一页、正文也随之消失；纯文本块在微信读书里按普通段落分页，在 Apple Books / Kobo 里链接照样可用。正文里不再出现 `<aside>`，读者读到的正文从头到尾是完整的。
3. **双向链接**。正文里的 `①` 变成 `<a class="noteref" id="fnref1" href="#fn1" epub:type="noteref" role="doc-noteref">`，注文开头的 `①` 变成 `<a class="noteback" href="#fnref1" epub:type="backlink">`（`id="fnref1"` 是回链的落点，去掉它回链就指空）。配对靠**字符相等 + 出现顺序**，不靠位置：纸上一页的编号从 `①` 重新数，整章里 `①` 会出现十几次，只有顺序能区分。找不到标记的注（转录时标记丢了，或 `＊` 这类无编号注）照样列出，只是那一侧不带链接。

`footnotePlacement: "inline"` 保留旧行为，把注文就地渲染成 `<aside class="footnote" epub:type="footnote">`，适合只想弹出脚注、不想跳到章末的阅读器。`footnoteLinks: false` 则保留章末小节但不生成任何跳转，适合正文里所有 `<a>` 都会被染色的阅读器。

## 文本层快路径（省页图）

数字版 PDF 的文字本来就是文件里的字符，渲染成图再让模型"看图读字"等于把已有信息丢掉重买一遍。所以只要这一页的文本层可信，插件就从文本转写：**不渲染、不存 PNG、不上传页图**，只把文字交给模型判断块类型——一行一条，行首带这一行的字号（`[18] Chapter Three` / `[10] In the year 1494…`），标题层级就靠这个字号差来判断。

什么算"可信"由 `assessTextLayer()`（`src/pdf/index.ts`）按文本层自己的证据决定，三条任一不过就走图片：

| 判据 | 拒绝理由 |
| --- | --- |
| 字体不是扫描件的合成字体 | 印刷页会写出它真正用的字体（`SimSun`、`Helvetica`）；Tesseract 之类的 OCR 叠层只能用 `GlyphLessFont` 这种编出来的名字，那种"文字"是对一张图的猜测，而那张图还在手上 |
| 至少报了一个字体名 | 取不到字体信息就无法为字符背书；不为未知的层省这一页 |
| 控制字符 / 私用区字符少于 2% | 缺 `/ToUnicode` 的层有字形没字符，照抄会把乱码印进书里 |

页标记为 `text-layer`；被判不信任、或用 `textLayer: false` 关掉时是 `vlm+text-layer`（有文本层但读的是图），纯扫描件是 `vlm`。`report.stats.pagesFromTextLayer` 只数 `text-layer`。

**快路径不会弄丢页**：文本调用彻底失败（传输错误 / 不是 JSON / 推理吃光预算）时会立刻改用页图重做一次；只是哨兵不过（漏段、控制字符）不会重发图——模型手上已经有这一页的全部文字，漏读是它的问题，看图也救不回来。

**什么时候该关掉**：文本层"读得通但读错了"的书（劣质 OCR 叠层，字体名看起来正常）。自动判据看不见这种情况，传 `textLayer: false` 让每页都走图片——已经按文本层缓存过的页会被判为未命中、重新转录，不用再传 `force`。

## 分批转写大书

`pages` / `excludePages` 是分批的基础：不在选择里的页既不会渲染也不会送模型，也不进 EPUB。页缓存**不含**页选择，缓存键是「这本书的第 N 页 + 这套设置」，所以

```text
pages: "1-40"  →  pages: "41-80"  →  …  →  pages: "1-764"
```

最后一次全量运行几乎不发模型调用，只是把已转写的页装配成书。选择表达式也接受全角数字、`，`、`、` 和全角/长破折号（中文输入法直接打出来的就是这些），越界或倒序会直接报错、不花模型调用。

**绝不能靠复制、改名、切片 PDF 来分批**：缓存指纹含绝对路径 + 文件大小 + mtime，动任一项就整本缓存作废，重烧全部 token。要排除下载站封面页之类的东西，用 `excludePages`，不要动文件。

## `.epub` 在 DSH 里阅读

文件树点开任意 `.epub`（文件 ≤64 MiB）即可：客户端注册 `documentPreviews` 的 `epub` 扩展名（`extensions` / `binaryExtensions` 均为 `['epub']`，`loading: 'renderer'`），宿主 `GET /dsh-pdf2epub/epub?path=…` 解包 OPF、spine 和 nav，返回标题、目录、章节 HTML、CSS 和图片。图片作为 data URL 内联（单图 ≤2 MiB、累计 ≤24 MiB、解压总量 ≤256 MiB，超预算的图跳过），客户端把书的样式作用到 `.p2e-book` 容器并按标签 / 属性白名单重建正文，正文与图片不发起外部请求。路径可绝对；工作区相对路径要带 `sessionId`，宿主按该会话工作目录解析。宿主没有 `documentPreviews` 服务时预览跳过，插件其余部分不受影响。

> **实测状态**：desktop profile 下从文件树或 `present` 卡片点开 `.epub` 可正常阅读（左侧目录、顶部书名作者、切目录后正文与高亮同步）。

## 产出物

| 文件 | 内容 |
| --- | --- |
| `<name>.epub` | 可重排 EPUB 3，可直接分发或用别的阅读器打开 |
| `<name>.book.json` | 阅读视图数据源：`{ title, author?, language, publisher?, cover, chapters: [{ id, title, level, html }] }`，与 EPUB 用同一批章节组装 |
| `<name>.report.json` | 逐页质量、模型、缓存与 token 账本 |
| `pages/<settings>/NNNNN.json` | 逐页缓存，断点续跑的中间产物 |
| `images/*.png` | 裁切的插图（`fig-<页码>-<序号>.png`）与封面（`cover.png`） |

## report 字段

顶层另有 `schema`（`dsh-pdf2epub/report@1`）、`generatedAt`、`input`、`outputs{epub,report,book}`、`bookJsonPath`、`limitations`。

| 字段 | 内容 |
| --- | --- |
| `book` | `title` / `author?` / `publisher?` / `language` / `pages` / `pagesSelected` / `chapters` / `cover` / `directory` / `outputName` / `alongsideInput`（`author`、`publisher` 缺失时 JSON 直接不出现该键） |
| `selection` | 全书运行时为 `null`；否则 `{ pages, excludePages, resolved: [...] }`，把批次报告对应回请求 |
| `models` | `primary` 与 `reviewers[]`，均为 `provider/model` |
| `stats` | `pagesTranscribed` / `pagesFromTextLayer` / `pagesCrossReviewed` / `pagesDegraded` / `pagesFailed` / `pagesBlank` / `pagesEmpty` / `pagesUnparsable` / `pagesTransportFailed` / `pagesReasoningBudget` / `blocks` / `blocksDropped` / `demotedHeadings` / `headingsAsProse` / `blocksJoined` / `blocksRejectedJoins` / `chapters` / `figuresExtracted` |
| `tokens` | `input` / `output` / `cached` / `cacheWrite` / `reasoning` / `total` / `calls` / `estimated` / `reused` / `byPage[]`。`cached`/`cacheWrite` 是模型侧提示词缓存，与页缓存无关；页缓存省下的历史消耗在 `reused`（未实际发生的消耗）；`byPage[].cached` 标出本次没花钱的页 |
| `rendering` | `requestedDpi` / `effectiveDpi` / `maxEffectiveDpi` / `note` |
| `timing` | `totalMs` |
| `warnings` | 字符串数组，见下 |
| `pages` | 逐页，见下 |

`stats.pagesFailed` 统计没产出正文的页（空块、带 `error`、只剩页眉页脚），不是「调用抛异常」。`pagesBlank` 是真空白页（实测墨迹低于页面 0.5%），不计失败、也不进 `pagesEmpty`。`demotedHeadings` 是被判定为书眉而丢弃的 `h1`/`h2` 数（判据见 DESIGN 的质量闸门表：同页有同名 `header`，或与同层已开章同名且该文本出现在全书书眉里），缺陷被识别而不是被静默吞掉。`headingsAsProse` 是被识破的「伪标题」数：某一句被页断劈开、后半句在新页上被排版成独立一行，模型就把它报成 `h2`/`h3`（`…他真是` | `一个勇士！`），这类块结尾带句末标点、前面又是没写完的段落，判定后接回上一段而不是当标题（判据见 DESIGN 质量闸门表）。`figuresExtracted` 是真正嵌入的图片数，只有图注的图不算。

`warnings` 里可能出现的几类：页失败的汇总句（最多列 10 个页码 + 归因，并说明失败页没进缓存、重跑会重试）、推理预算专用建议、逐条插图裁切回落、路径类（旧缓存迁移、封面落盘失败、封面渲染失败），以及「未产出书」那份报告独有的一句声明。

`pages[]` 逐页字段：`page` / `source` / `chars` / `baselineChars` / `ratio` / `ok` / `reviewed` / `degraded` / `agreement` / `models` / `finishKind` / `truncated` / `reasoningChars` / `image` / `issues` / `figures` / `failure` / `blank` / `error` / `raw` / `ms`。

- `failure` 五值：`empty-blocks`（答了但 `blocks` 为空）、`unparsable`（回复没解析成 JSON）、`transport`（调用本身失败：限流、超时、空流）、`reasoning-budget`（预算全被 thinking 吃掉，没有答案）、`blank-page`（实测真空白，`ok` 为 `true` 且会进缓存）；正常页为 `null`。
- `raw` 只在没产出正文的页上出现，是模型回复开头 400 字符；健康页不存，避免报告变成书的副本。
- `reasoningChars` 每页都有：thinking 到底跑了没有、跑了多少字，这是推理挤掉答案时唯一的痕迹。

## 失败诊断

整本都没产出正文时，进程会**先**写出 `<bookDir>/<name>.report.json` 再抛错，错误信息末尾带 `; diagnostics written to <绝对路径>`。那份报告与成功报告同结构（`chapters: []`、`outputs.book` 为 `null`、`warnings` 里多一句声明），逐页保留 `failure` 分类和 `raw` 摘录，所以「模型没说话」「说的不是 JSON」「调用挂了」「被推理挤掉」事后可分辨。失败页**不入缓存**，重跑会自动重试（唯一的例外是 `blank-page`：空白本来就是答案，缓存它不再花钱）。

## 缓存与重跑

位置：`<bookDir>/pages/<dpi>-<provider>_<model>/NNNNN.json`（五位补零页码）。

- **缓存键**：输入指纹（绝对路径 + 文件大小 + mtime，sha256 前 12 位）+ 设置指纹（生效 dpi + 主模型 `provider/model`）+ `PROMPT_VERSION`（当前 `4`，提示词或块 schema 改动时递增）。
- **校验方式**：目录名只带设置指纹；输入指纹与提示词版本写在每条记录里（`{ version, dpi, model, input, page, ledger, furniture }`），读回时逐项校验，不符即删掉该条并按未命中重转（自愈）。所以「同名不同书」的隔离靠 payload 校验而不是目录名：两本同名的 PDF 共用一个目录，后跑的那本会覆盖前一本的页缓存——这是「目录要人找得到」的刻意取舍。
- **写入条件**：只有产出正文的页才写（`blank-page` 例外，记 `blank: true`）；失败页、空页、只剩页眉页脚的页一律不写。
- **旧布局迁移**：老版本的 `<outputDir>/.pdf2epub-<inputKey>/pages/` 会在新建书目录时被搬进来，失败只记一条 `warnings`，不会中断转换。
- **`force: true`** 跳过读取，全部重转。

## 已知限制

- **插图只在模型给出可用 bbox 时裁切**：`figure` 块带 `bbox`（归一化四元组）才会按图裁进 EPUB；没有 bbox、bbox 越界或裁切失败时只保留图注，并在 `warnings` 留一行。页图本身永远不整页嵌入。
- **扫描件无文本层**，每页都会被判为弱页：配了 `reviewModels` 就是每页都交叉复核，成本 2–3 倍。**不建议给扫描书配 `reviewModels`**，把复核预算留给抽样质检。
- **模型关不掉 thinking 的路由**（如 `opencode-go/deepseek-v4.1-flash`）会给推理留 16384 的预算余量，答案仍可能被推理挤掉（记 `reasoning-budget`）；此时唯一的旋钮是调高 `maxTokens`。
- **目录页与正文章题不一致时**，只有带印刷页码的条目会按最近的章标题校正（编辑距离 ≤2、长度差 ≤3；两个标题等距并列则不猜，保留原文）。
- **公式未特殊处理**：没有 MathML / OMML 通道，只能按纯文本近似。
- **未支持加密 PDF**：报 `PDF is password protected: <路径>`。
- **阅读视图不解析 EPUB 2 NCX**：DSH 里的阅读视图按 EPUB 3 `nav.xhtml` 解析目录，没有 nav 时回退用 spine 生成。生成的书**同时**带 `OEBPS/toc.ncx` 与 `<spine toc="ncx">`，那是给只认 NCX 的 EPUB 2 时代导入器（Kindle、Adobe Digital Editions、部分国产阅读器）的兼容回退；`dtb:uid` 与 `dc:identifier` 相同。

## 测试

```bash
npm ci               # 锁文件安装（CI 用的就是这一步；prepare 会顺带构建 dist/，所以必须装 devDependencies）
npm run build        # tsc -p tsconfig.json      → dist/（运行时代码）
npm run build:test   # tsc -p tsconfig.test.json → dist-test/（测试代码）
npm test             # pretest 先跑两次构建，再跑 5 套编译后的测试
npm run test:harness # 宿主路由 / 客户端 / 预览 / 安全（7 套）
npm run check        # 静态检查 + npm pack 清单（不联网、不发模型调用）
npm run ci           # 完整门禁：check + test + test:harness
```

源码全是 TypeScript：插件入口 `index.ts` / `client.ts` 与 `src/**/*.ts` 编译到 `dist/`，测试脚本是 `src/**/*.test.mts`、`test/**/*.mts`，编译到 `dist-test/`。`dist/`、`dist-test/` 都是生成的、已 gitignore，仓库里没有手写 JavaScript。

`npm test`：`src/pdf/smoke.mts`、`src/model/test.mts`（64 tests）、`src/epub/test.mts`（31 checks，含 EPUB 2 NCX 回退）、`src/epub/hardening.test.mts`（32）、`test/e2e.mts`（63 场景 582 检查）；跑的是 `dist-test/` 里的编译产物。
`npm run test:harness`：`host-check`（13，工具 + skill + 唯一路由）、`epub-route-check`（18）、`client-check`（6，加载器契约 + 只注册 `.epub` 阅读器）、`locale-check`（4）、`preview-check`（11）、`route-path`（10）、`security-check`（75，本机无 Edge/Chrome 时浏览器层 SKIP；设置 `PDF2EPUB_REQUIRE_BROWSER=1` 则找不到浏览器即失败）。脚本在 `test/harness/`（`.mts`，编译到 `dist-test/test/harness/`），产物写 `.out/`（已 gitignore）；需要样例书的脚本用 `dist/src/epub/build.js` 运行时自建，读取的 `client.js` / `server.js` 等也是 `dist/` 里的编译产物。`pretest:harness` 负责先跑两次构建，所以干净克隆上直接 `npm run test:harness` 即可。e2e 需要的 `.out/test.pdf` 与 `.out/test-long.pdf` 由 `npm test` 的第一项（`node dist-test/src/pdf/smoke.mjs`）生成；只跑 e2e 前先 `npm run build:test && node dist-test/src/pdf/smoke.mjs`。
`npm run check`：`check-static` 用 `node --check` 解析 `dist/` + `dist-test/` 里的全部 JS 模块（当前 50 个），校验两个 locale 的键与占位符对齐、`package.json` / `dist/index.js` / `cordis.patch.yml` / 锁文件四处身份一致、`exports` 与 `files` 条目落盘存在；`check-package` 读 `npm pack --dry-run` 的真实清单，要求 17 个运行时条目（其中 `dist/**` 9 个）在包里且不混入 `src/`、`test/`、`dist-test/`、`notes/`、`docs/`、`.github/`、`.out/`、PDF/EPUB 产物。

## 持续集成与合并门禁

`.github/workflows/ci.yml` 在 `push: main`、`pull_request: main` 和手动触发时运行：`static`（静态 + 打包清单）、`test`（Linux Node 20/22/24 + Windows Node 24 跑完整两套测试，真浏览器解析层强制开启）、`ci-ok`（聚合门禁）。

`main` 已开启分支保护：只能通过 PR 合入，必须 `ci-ok` 为绿且分支基于最新 `main`，管理员也不能绕过；禁止 force push 与删除分支。合并方式固定为**平铺**（Rebase / Squash and merge，禁止 merge commit），`main` 的历史是一条直线、没有 merge 节点。也就是**CI 不过，合不进去**。本地复现、改 CI 的注意点和失败排查见 [docs/CI.md](https://github.com/Solaris136/dsh-pdf2epub/blob/main/docs/CI.md)。

## 许可证

本项目以 **Apache-2.0** 发布（见 `LICENSE`）。

核心依赖 `mupdf`（MuPDF.js，Artifex Software）是 **AGPL-3.0-or-later**，与本项目许可不同。因此**再分发包含该依赖的产物时须遵守 AGPL**（例如把插件和 `node_modules` 一起打包分发）。本仓库自身不含 mupdf 源码或二进制，它由用户 `npm install` 时安装。第三方组件清单与各自许可见 `NOTICE`。

若在意许可证兼容性，可替换渲染后端：`src/pdf/index.ts` 是对 mupdf 的唯一耦合点。
