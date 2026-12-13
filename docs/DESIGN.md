# dsh-pdf2epub 设计说明

面向实现者。以代码为真相源：`src/service/`（页服务）、`index.ts`（工具面）、`src/model/`、`src/epub/`、`src/pdf/`。没核实的写「未验证」，不臆造。

## 1. 两段式：页服务 + 装配

转换不再是一次工具调用里跑完的循环，而是**主会话调度的一段协议**：

- **页服务**（`src/service/service.ts`）：`begin` 建 run；`status` 报进度；`page` 给一页的输入（缓存记录 / 文本层 prompt / 页图 + prompt）；`submit` 跑哨兵、裁图、写页缓存；`assemble` 在选中页全部缓存后装配。
- **模型工作**：在主会话或它派出的子代理的 agent turn 里完成。插件**不调用模型**，只在 `begin` 时向宿主查一次 `inputModalities`，拒绝明确不支持图片的路由。

页与页没有依赖，所以缓存粒度就是页；`pages` 选择决定这次 run 覆盖哪些页，但**不进缓存键**。

## 2. 工具面

| 工具 | 作用 | 关键返回 |
| --- | --- | --- |
| `pdf2epub_begin` | 解析 input / 页选择 / 设置，写 run 记录 | `runId`、`pages`、`pendingPages`、`system{image,text}`、`furniture` |
| `pdf2epub_status` | 只报事实，不做决策 | `cached` / `pending` / `failed` / `degraded` / `nextPages` / `ready` |
| `pdf2epub_page` | 一页的输入 | `cached`、`mode`（none/text/image）、`prompt`、`image`（image block） |
| `pdf2epub_submit` | 页级闸门 + 缓存 + 裁图 | `accepted`、`issues`、`retryNote`、`degraded`、`blank` |
| `pdf2epub_assemble` | 完整性检查 + 装配 | 三个产物路径，或 `missingPages` |

`runId` 是自描述的：base64url(绝对 `run.json` 路径)，前缀 `r1.`。每个工具都能只凭 token 找到 run，不需要全局注册表，也不要求调用方记住输出目录。

“开几个子代理、每段多少页”不在插件里：`status.nextPages` 只给候选页，主会话自己决定。

## 3. run 记录与并发

```text
<bookDir>/runs/<runId>/run.json          # 不可变设置、选择、提示词
<bookDir>/runs/<runId>/pages/00001.json  # 每页结果（最后一次 submit 覆盖）
```

- `run.json` 由 `begin` 写一次；逐页结果各自一个文件，两个子代理同时提交不同页不会互相覆盖。
- 所有写入走 `writeJsonAtomic()`（同目录临时文件 + rename）。Windows 上目标被读者占用时删除后重试一次。
- `status` 先读页缓存（合法且有正文 / 真空白才算命中），再读失败结果；两者都没有才是 pending。
- 失败页**不写页缓存**，只写 `status: failed` 的结果，所以重试是真正的重新转写，不是 replay。

## 4. 缓存键与失效

| 组成 | 取值 | 存在哪 |
| --- | --- | --- |
| 输入指纹 | `sha256(绝对路径 \0 size \0 mtime)` 前 12 位 | 每条载荷的 `input` |
| 设置指纹 | 生效 dpi + 模型 `provider/model` | 页缓存**目录名** |
| 提示词版本 | `PROMPT_VERSION`（当前 `4`） | 每条载荷的 `version` |

`readPageEntry()` 的校验顺序：JSON 可解析 → `version` → `model` → `dpi` → `input` → 页号 → 无 `error` → 块非空且格式正确（`blank: true` 的 `blocks: []` 是唯一例外）→ `pageHasBookText()`。任何一项不符就 `unlink` 该条再按未命中重转。

- **「同名不同书」靠载荷校验，不靠目录名**：两本同名 PDF 共用一个目录；后跑的书会覆盖前一本的页缓存。
- **空白页例外**：只有 `blocks: [] + blank: true`（实测墨迹 < 0.5% 页面）可缓存。
- **旧布局迁移**：`begin` 第一次建 `<bookDir>` 时把 `<outputDir>/.pdf2epub-<inputKey>/pages` 搬进来，失败只产生一条 `warnings`。
- `bookId = sha256(绝对路径).slice(0,12)` 只用于 EPUB `dc:identifier`。

## 5. 页级闸门（submit 的真实规则）

| 闸门 | 规则 | 后果 |
| --- | --- | --- |
| 页级哨兵 | 空块 / `raw` 全空白 / 只剩家具 / 文本非字符串 / 单块 >12000 字符 / 控制字符；基线 ≥120 且有字数时 `\|ratio−1\|>0.15` | 不通过 → 返回 `issues` + `retryNote`，**不写缓存** |
| 交叉复核 | `reviews` 多候选；medoid 由去空白、截 6000 字符的 Levenshtein 相似度选出；`agreement` 取对 medoid 的**最小**相似度 | `agreement < 0.9` 或哨兵不过 → `degraded`，页仍进书 |
| 空白页 | 零块、无错误，实测墨迹 < 0.5% | 记 `blank-page`，`ok: true`，可缓存 |
| 可缓存 | 有正文块，或已证明是空白页；带 `error` 的页不写 | 失败页不缓存，天然是下一轮的重试点 |

伪标题降级、书眉降级、叶码四护栏、页码等值规则、标点归一化、标题 clamp、括号配对、跨页/跨家具续接、注文跨页、脚注去处、空章、目录校正，全部仍是装配期的确定性规则，代码在 `src/model/assemble.ts`，规则表与旧版一致：

- 伪标题：`h1`–`h6` 结尾是句末标点、开头不是编号/标签、上一块是没结句的 `p` → 改回 `p` 并接上。
- 书眉：`h1`/`h2` 与同页 `header` 同名，或与同层已开章同名且该文本在全书任意 `header` 里出现 → 当家具丢弃。
- 叶码：形状 `\d{1,4}[ab]`、独立性、CJK 上下文、引用护栏四条全过才删；位置护栏只能否决删除。
- 跨页续接：只有 `p`/`verse`、页码相邻、前半未结句、后半不像列表/编号/新句首才缝。
- 脚注：`footnotePlacement: chapter` 收进章末 `<div class="endnotes">`，正文标记 ↔ 注文双向链接；刻意不用 `epub:type="endnotes"` 语义（微信读书会把整块抽走）。
- 目录：`toc` 块解析成 `<nav epub:type="toc">`；带印刷页码的条目按最近章标题校正。

## 6. 文本层快路径

`pageTextOnly()` 用 `assessTextLayer()` 判这一页的文本层能不能顶替页图，任一不过就渲染：

| 判据 | 不过的理由 |
| --- | --- |
| 显著字符 ≥ 20 | 太少，不值得省页图 |
| 至少报出一个字体名 | 没有字体信息就无法为字符背书 |
| 字体名不是合成字体（`/glyphless\|tesseract\|ocr\|notdef/i`） | OCR 叠层是"对一张图的猜测"，而那张图还在手上 |
| 控制字符 + 私用区字符占比 < 2% | 缺 `/ToUnicode`：有字形没字符 |
| 文本层总长 ≤ 12000 字符 | 超长的"页"不是书页 |

走文本时不 `renderPage()`、不存 PNG，prompt 换成 `textTranscriptionPrompt()`（一行一条，行首印该行字号 `[15]`）。`PageRecord.source` 有三个值：`text-layer` / `vlm+text-layer` / `vlm`。

“文本调用失败才回退图片”那条旧逻辑在页服务里变成：`page` 给的就是文本行或页图，模型答不出来就是 submit 被拒或没有提交；下一次 `page` 会重新给同一输入。

## 7. 装配

`assemble` 的顺序是：`flattenPages → buildChapters → renderChapterHtml → buildEpub`，额外做两件事：

1. **完整性闸门**：选中页任何一页没有合法缓存就返回 `ok:false` + `missingPages`，不写任何产物。
2. **插图重裁**：缓存只存 `{bbox, href, bytes}`，装配时按同一 bbox 从页图重裁，保证同一份缓存装配出的 EPUB 字节一致（`buildEpub` 固定 zip 时间戳）。

报告由 `buildReport()` 生成（`src/pipeline.ts`），字段与旧版相同，但 `tokens` 全 0 且 `estimated: true`，并额外写一条 warning 说明用量不可观测；`models.reviewers` 为空，复核体现在逐页 `reviewed` / `agreement`。

## 8. 已知取舍

1. **token 不可观测**：模型调用发生在 agent 会话里，插件拿不到 usage；报告只能给 0，用每页字符数做代理。
2. **子代理固定开销**：每个子代理都带系统提示和工具 schema；按 5–10 页一段摊销。
3. **跨页段没有上一页结尾**：段内顺序跑时 `page` 能从缓存取上一页结尾；跨段没有。`begin` 的书眉提示来自文本层采样，与完成顺序无关。
4. **并发由主会话控制**：插件只保证工具并发安全与原子写，不提供池；provider 限流要靠主会话调整子代理数量。
5. **公式与整页图缺席**：没有 MathML/OMML 通道；插图只在模型给出可用 bbox 时裁切。
6. **文本层「读得通但读错」看不出来**：劣质 OCR 叠层只能靠 `textLayer: false` 重跑。
7. **目录校正依赖印刷页码**：没有页码的条目不参与校正。

## 9. `src/pipeline.ts` 还剩什么

一次性工具的 `runConversion()` 已经删掉，`src/pipeline.ts` 现在只留页服务与测试共用的那一半：页缓存格式（`writePageEntry` / `readPageEntry` / `pageCacheable`）、页选择（`resolvePageSelection` / `parsePageList`）、产物目录（`prepareBookDirectory`）、两份指纹（`inputFingerprint` / `settingsFingerprint`）、报告构造（`buildReport`），以及 `figureWarning` / `textLinesOf` / `pageTail` / `errorText` 几个小工具。插件注册表里仍然只有 `pdf2epub_*` 五个工具。

`test/e2e.mts` 不再驱动任何「整本转写」入口：它用 `test/support/book-driver.mts` 把假宿主给的逐页块直接送进 `flattenPages → buildChapters → renderChapterHtml → buildEpub`（再加 `buildReport`），所以装配与渲染的回归仍然全在。缓存配额、token 账本、session 头、重试与复核这些机制由 `src/service/test.mts` 在页服务自己那一层验证。

## 10. 入口：五个工具 + skill，没有面板

- **工具**：`pdf2epub_begin` / `status` / `page` / `submit` / `assemble`，唯一执行入口。
- **随包 skill**（`skills/pdf2epub/SKILL.md`）：调度协议、子代理提示模板、失败页与复核建议。包的 `skills/` 目录**不会被自动发现**，`index.ts` 的 `apply` 调 `registerBundledSkill()`（`src/host/skill.ts`）通过宿主 `skills` 服务注册一个 provider。
- 配套脚本 `skills/pdf2epub/report-summary.mjs` 读 `<book>.report.json`，打印本批页数/质量/耗时、失败页清单和下一批建议。
- 客户端只保留 `.epub` 文档预览（`documentPreviews` + `sidebar.right.tab.document`）。`GET /epub` 是插件唯一的路由。
