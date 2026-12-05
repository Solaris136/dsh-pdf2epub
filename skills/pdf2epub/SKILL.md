---
name: pdf2epub
description: 用 pdf2epub 工具把 PDF 转成可重排 EPUB 3 的分批工作流：抽样定批次 → 每批 40 页左右转写（页缓存可中断续跑）→ 读 report 决定下一批与重试点 → 全量装配。用于大书、扫描件、批量转书、以及接着跑转了一半的书。
---

# PDF → EPUB（分批）

工具同步返回即出书；页缓存 `<bookDir>/pages/<dpi>-<model>/NNNNN.json` 让批次可续：**页选择不进缓存键**，失败页不写缓存（重跑即重试）。765 页的书全量跑一次约 2 小时，所以**大书必须分批**。

## 三步

**1. 抽样**（同时拿到全书页数、单页耗时、单页 token）

```jsonc
{ "input": "C:/books/book.pdf", "pages": "1-3" }
```

`node <本技能目录>/report-summary.mjs "<reportPath>"` 看单页成本，按 8s / 20s / 出现 429 三档定批次：40–60 / 25–40 / 20–25 页，429 时把 `concurrency` 降到 2–3。

**2. 循环**

```jsonc
{ "input": "C:/books/book.pdf", "pages": "1-40" }
```

每批返回后跑摘要脚本，只做三件事：

- 有失败页 → 用脚本给的合并表达式并进下一批：`pages:"624-646,647-686"`；
- 同一类失败连续两批 → 按下面故障表处理，别盲重跑；
- 没有失败 → 直接下一批。

**3. 收尾**（全命中缓存，`tokens.calls` 接近 0）

```jsonc
{ "input": "C:/books/book.pdf", "pages": "1-764", "excludePages": "765" }
```

验收：`stats.pagesFailed === 0`、`book.pagesSelected === book.pages`、`chapters` 量级合理（765 页约 90 章）。

## 摘要脚本

```
node <本技能目录>/report-summary.mjs <book.report.json> [--batch 40]
```

打印本批页数/token/耗时、失败页清单，以及下一批的 `pages:"…"` 表达式（含重试合并）和剩余批数。工具只回路径与总数，细节只在 report 里。

## 故障表

| `pages[].failure` | 怎么办 |
| --- | --- |
| `transport` | 429 降并发、隔批再跑；持续失败是额度/鉴权问题，停下问用户 |
| `unparsable` | 换更能守 JSON 的主模型 |
| `empty-blocks` | 页有墨迹才算失败，重试一次；整本如此则是图片页 |
| `reasoning-budget` | 提高 `maxTokens` |
| `blank-page` | 正常空白页，不用管 |

## 红线

1. 绝不复制/改名/切片 PDF——缓存指纹含路径+大小+mtime，改了整本重付。分批只用 `pages`/`excludePages`。
2. 批次之间不改 `dpi` / `model`（换缓存命名空间）；`maxTokens`、`concurrency` 可调。
3. 每批结束必须读 report，不要连跑十几批。
4. 同一本书不要并行开多个 agent（限流会放大）；多本书才一本一个 subagent，无人值守用定时任务每轮跑一批。

## 成本基准

每页 ≈ 4,500 token（图 ≈ 1,390 / 前缀 ≈ 480 / 输出 ≈ 2,620），40 页一批 ≈ 18 万；765 页整本 ≈ 340 万 token、约 2 小时（并发 4）。数字版书走文本层快路径时更省，看 `stats.pagesFromTextLayer`。
