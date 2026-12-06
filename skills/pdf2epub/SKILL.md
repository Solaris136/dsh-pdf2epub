---
name: pdf2epub
description: 把 PDF 转成可重排 EPUB 3 的页服务协议：主会话用 pdf2epub_begin/status 决定批次与子代理数量，子代理调 pdf2epub_page/submit 逐页转写，最后 pdf2epub_assemble 出书。适用于整本书、扫描件、分批转写、失败页重试和接着跑转了一半的书。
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

## 1. begin：建 run，拿协议

```text
pdf2epub_begin(input="/abs/book.pdf", model="provider/vision-model", pages="1-40")
```

- `pages` / `excludePages` 决定这次 run 覆盖哪些页；省略就是整本。**页缓存按书和设置共享**，所以一批的缓存会被后面的批次和最终整本 run 复用。
- 返回 `runId`（之后每个工具都要带）、页数、已缓存/待转页数、`system.image` 与 `system.text` 两段系统提示、书眉提示。
- 想换模型或 DPI 就开新 run；旧缓存还在，只是不命中。

## 2. status：拿事实，做调度

```text
pdf2epub_status(runId)
```

返回 `cached` / `pending` / `failed`、`failedPages`、`nextPages`、`ready`。**这是唯一权威的进度来源**；子代理的自我汇报只当提示。

调度建议（可以按书的实际情况调整）：

- 一轮 40 页，页段 10 页；同时 3–6 个子代理，按 provider 限流增减。
- 先处理 `nextPages` 的前 40 页；一轮结束再 `status`，决定下一轮。
- `failed` 不为 0 时，失败页仍在 `nextPages` 之外：它们需要重新 `pdf2epub_page` 再提交，或开复核。
- `ready:true` 之前不要 `assemble`。

## 3. 子代理：每段一个短循环

给每个子代理的任务里必须包含：`runId`、页段、模型、两段系统提示、以及下面这套规则。可以直接用这个模板：

```text
把 runId=<RUN_ID> 的第 <A>-<B> 页转成结构化块。只做这几步：

1. 对每一页调 pdf2epub_page(runId, page)。
2. cached:true → 这一页已有答案，跳过，不要重复提交。
3. mode=image → 用下面的 system.image 作为规则，看工具结果里附带的页图；
   mode=text  → 用下面的 system.text 作为规则，转写 prompt 里的文本行。
4. 只输出一个 JSON 对象 {"blocks":[...],"notes":"..."}，然后调
   pdf2epub_submit(runId, page, blocks)。blocks 的第一项必须覆盖这一页的第一段，
   页眉/页脚/页码也要按规则标成 header/footer/page-number。
5. accepted:false → 读 retryNote，再答一次并重新 submit（同一页最多重试一次）。
   accepted:true 但 degraded:true → 记下来，不要自己重试。
6. 最后返回 {"done":[页号],"failed":[页号],"degraded":[页号]}。

system.image:
<把 begin 返回的 system.image 原样放这里>

system.text:
<把 begin 返回的 system.text 原样放这里>
```

注意：子代理不需要、也不应该自己装配；装配只由主会话在 `status.ready` 之后做。

## 4. 失败页与复核

- `submit` 拒绝的页**不会写缓存**，所以下次 `page` 会重新给图；这不是重复收费，是真正的重试。
- 一页连试两次仍不过，或者 `status.degraded` 里出现可疑页：开 1–2 个复核子代理，各自用同一套提示转写同一页，把它们的 `blocks` 作为 `reviews` 传给同一个 `pdf2epub_submit`：

```text
pdf2epub_submit(runId, page, blocks=<你的答案>, reviews=[{blocks:<复核1>},{blocks:<复核2>}])
```

  工具会取 medoid 并记录 `agreement`；低于 0.9 会标 `degraded`，但页仍进书。

- 整页始终失败（例如模型一直返回空块）：这页会留在失败状态。要么换模型/重试，要么在最终整本 run 里用 `excludePages` 明确排除它——不要假装它已经转好。

## 5. assemble：缺页就拒绝

```text
pdf2epub_assemble(runId)
```

- 选中页有任何一页没缓存，返回 `ok:false` + `missingPages`；补完再调。
- 成功返回 `.epub`、`.report.json`、`.book.json` 的绝对路径，以及页数/章数/degraded/blank。
- 报告里的 token 计数是 0：转写发生在 agent 会话里，插件看不到用量；用每页字符数和报告里的 page 记录做质量检查。

## 6. 整本书的收尾

分批跑完后，再 `pdf2epub_begin(pages:"1-N", model=同一个)`，再 `assemble`。所有页命中缓存，**零模型调用**，只重裁插图和装配。

## 不要做的事

- 不要为了分批复制、改名或切片 PDF：输入指纹含绝对路径、大小和 mtime，一变整本缓存作废。
- 不要在没调用 `pdf2epub_page` 的页上直接 `submit`：工具会按页号校验，但答案必须来自这一页的输入。
- 不要在 `status.ready` 为 false 时反复 `assemble`；先补 `missingPages`。
- 不要把 `system.image` / `system.text` 删掉或改写后再给子代理：它们和缓存里的 `PROMPT_VERSION` 是一套。
