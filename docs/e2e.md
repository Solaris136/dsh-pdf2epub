# E2E 冒烟（无真实 API、无 DSH 运行时）

这一套覆盖的是**旧 `runConversion()` 的回归行为**（缓存、哨兵、复核、文本层、装配、报告）；页服务的测试在 `src/service/test.mts`，不经过这里。

`npm run build && npm run build:test && node dist-test/test/e2e.mjs`：假宿主 + 真 pipeline，产物落在 `.out/e2e/`，结尾打印 `E2E OK` / `E2E FAILED`（失败时 exit 1）。
前置：`.out/test.pdf`、`.out/test-long.pdf` 已存在；缺失时先跑 `node dist-test/src/pdf/smoke.mjs` 重新生成。
只依赖 node 内置模块与 `fflate`，不改 `src/`；直接 `import(dist/src/pipeline.js)`（`test/e2e.mts` 里的 `PIPELINE`），模块加载失败即整轮失败（不做任何修补、不走 data: URL）。

## 代表场景（完整清单见 `test/e2e.mts` 里的 `SCENARIOS`，当前 63 个）

| 场景 | 证明 |
| --- | --- |
| (a) happy path | 1 页 PDF → EPUB 与 report 都落盘；`fflate` 能解包；`OEBPS/text/ch001.xhtml` 含「第1章」，且正文里的字面量 `<p>` 被转义为 `&lt;p&gt;`；report 的 `tokens.input > 0`、`stats.blocks > 0`、`stats.blocksDropped >= 1`（footer 被剔除）；该 PDF 有可信文本层，所以 `source === 'text-layer'`、`page.image === null`、宿主一次页图都没收到。 |
| (b) 坏页走交叉复核 | 主模型输出带控制字符 → 哨兵不通过 → 重试后进 `fake/a`、`fake/b` 复核（三份正文长度各异）→ `pages[0].reviewed === true`、`tokens.calls >= 3` 且 `tokens.input/output > 0`、`degraded` 是布尔值，整次转换不抛错、仍产出正文。 |
| (c) 模型不吃图 | `resolveModelInfo` 返回 `inputModalities:['text']` 时 `runConversion` 立即 reject，错误信息含 `image`，且一次模型调用都没发出。 |
| (d) 缓存可复用 | 用 (a) 的完全相同参数再跑：`status:'cached'` 事件出现、宿主零调用、`tokens.calls` 不再增加，且重建的 EPUB 与首次逐字节一致。 |
| (e) 表格与列表 | 一页含 3 行管道表（表头/分隔/1 行数据）和 3 项列表：解压后的章节必须是 `<table>` + `<tbody>` + 1 个 `<td>`、1 个 `<th>`、3 个 `<li>`，且不残留 `---`；塌成一行会立刻失败。 |
| (bi) `textLayer:false` | 和 (a) 同一份 PDF：关掉开关后 `source` 变回 `vlm+text-layer`、页图又交给宿主一次、没有任何纯文本调用。 |
| (bj) 文本调用失败回退 | 假宿主拒绝一切纯文本 turn：该页必须改用页图重做（`calls === 2`、`imageSaves === 1`），仍产出正文、`source === 'vlm+text-layer'`，不许因为走了快路径就丢页。 |
| (bk) OCR 叠层被拒 | 文本层字体是 `GlyphLessFont` 的页：不算文本层页、仍然渲染发图，且 `report.warnings` 里写明「有文本层但没用，原因是什么」。 |

## 覆盖盲区

1. **假宿主太宽容**：从不返回流错误、限流、`finish.failure`、坏 JSON 或缺失 usage（除少数注入场景外），所以 `estimated` 兜底、真实 provider 的 usage 字段拼写仍未验证。
2. **验结构不验质量**：断言的是路径、字段、转义、分类，不是 EPUB 排版正确性或块语义对不对；真实扫描件、真实 OCR 叠层、真实 provider 都没有样本。
3. **PDF 是手搓的**：`buildMultiPagePdf` 只写单字体、纯 ASCII 的线性文本，没有分栏、旋转文字、Type3 字体、ToUnicode 缺失等真实排版坑。

断言失败时会逐条打印 `cause：src/...`，指向具体 file:line；**不要为了让日志变绿去改软断言**。
