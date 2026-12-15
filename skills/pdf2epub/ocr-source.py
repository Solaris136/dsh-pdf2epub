#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把页面图片变成 pdf2epub 能直接收下的页内容。两种模式：

`--layout`（推荐，零模型）：调 PaddleOCR 的版面解析模型 PP-StructureV3，它给出
的是**块**（标题、正文段、页脚注、书眉、表格、插图框），不是散行。块标签、
框坐标、表格 HTML 到插件 block 类型的映射是纯确定性的，所以扫描件从此不需要
视觉模型来分块：脚本直接写出 `submit` 能吃的 blocks JSON。

默认（散行模式）：只取「按阅读顺序排好的文字行」，分块仍由模型做。OCR 引擎给的
是**检测顺序**，在两栏索引上会把左右栏交错成碎片，在正文页上会把书眉、页码插进
句子中间。每行都带坐标，所以顺序可以纯几何还原：按 x 中心分栏、栏内按 y 排序、
丢掉页边距里的书眉页码。

用法：
    python ocr-source.py --manifest m.json --out r.json
    python ocr-source.py --manifest m.json --out blocks/ --layout
    python ocr-source.py --check
    python ocr-source.py --selftest

manifest: {"dpi": 200, "pages": [{"page": 12, "png": "C:/tmp/00012.png"}, ...]}
（`render-pages.mjs` 直接产出这个文件；每页可带自己的 `dpi`，被缩过的页要用它。）
out（散行）: {"version": 1, "engine": "...", "pages": {"12": {"type": "body",
             "lines": [{"text": "...", "size": 10.5}], "dropped": 3}}}
out（版面）: 一个目录，每页写 `00012.json`：
             {"version": 1, "page": 12, "width": 1654, "height": 2418,
              "blocks": [{"type": "p", "text": "..."}, ...]}
             文件名与块内容都是给 `pdf2epub_submit` 的 `blocksPath` 用的。

只有一条路：远端的 PaddleOCR 官方 API（本地不装模型、不占 CPU）。令牌只有一处
来源：插件设置页（pdf2epub → OCR API Key）写下的
`~/.dsh-pdf2epub/ocr-credentials.json`。没有环境变量开关：服务地址、模型、
超时都写在下面固定的常量里。

出错时 out 里是 {"version": 1, "error": "..."}，进程返回非零：调用方只读这个
文件，不读 stdout（Windows 沙箱下管道可能不可用）。
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

VERSION = 1

# 一页里落在这些位置上、字号又不超过正文的行，是书眉/页脚，不是正文。
MARGIN_TOP = 0.055
MARGIN_BOTTOM = 0.945

# 页码/叶码的形态：`12`、`131b`、`24b*`、`1b`。
import re
FOLIO = re.compile(r'^\s*\d{1,4}\s*[a-z*]?\s*$', re.IGNORECASE)

# 被 OCR 并进正文行的叶码，两种形态：
#   `55a 人的欺骗之词`（叶码后带空格）
#   `42a金，白银…`（叶码直接贴着下一个字）
# 粘连的那种要同时满足两条才算叶码：带字母后缀（裸数字开头的是「1947 年」这类
# 正文），且紧跟着的是汉字。第二条把索引页挡在外面——索引的页码列长这样
# `10b,17ab,110b,138a`，形状和叶码一模一样，但后面接的是逗号和数字。
FOLIO_PREFIX = re.compile(r'^(\d{1,4}[a-z*]?)\s+(.+)$', re.IGNORECASE)
FOLIO_GLUED = re.compile(r'^(\d{1,4}[a-z]\*?)([\u4e00-\u9fff].*)$', re.IGNORECASE)

# 叶码落在左右各这么宽的一条页边距里，才算家具而不是正文。
FOLIO_MARGIN_SHARE = 0.12

# 补页码时，行框高度至少要正文行高的一半。徽记、花饰上误读出来的 `0` 只有正文字高
# 的六分之一，过了这条才不会被当成页码。
FOLIO_MIN_BODY_SHARE = 0.5

# 一页最多补这么多个叶码：正常书页最多两三个（左右各一两个，再加一个页码）。
FOLIO_MAX_RECOVERED = 3

# 表格页的判据：短行比例高，且行左边缘落在多个互不相同的列上。
TABLE_SHORT = 0.45
TABLE_COLUMNS = 4


def fail(out_path, message):
    payload = {'version': VERSION, 'error': message}
    if out_path:
        with open(out_path, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, ensure_ascii=False)
    sys.stderr.write('ocr-source: %s\n' % message)
    return 1


CREDENTIALS_PATH = os.path.join(os.path.expanduser('~'), '.dsh-pdf2epub', 'ocr-credentials.json')

# 固定的官方服务参数：插件页只暴露一个 API Key，其余都不该让用户调。
AISTUDIO_BASE = 'https://paddleocr.aistudio-app.com'
AISTUDIO_MODEL = 'PP-OCRv6'
# 版面解析：同一个作业接口，`model` 换成它，结果从「行」变成「块」。
AISTUDIO_LAYOUT_MODEL = 'PP-StructureV3'
AISTUDIO_REQUEST_TIMEOUT = 120.0
AISTUDIO_POLL_TIMEOUT = 300.0


def resolve_token():
    """令牌只有一处来源：插件设置页写下的凭据文件。

    不做环境变量回退：一个设置页能改、shell 里还能覆盖的值，最后没人说得清
    到底在用哪个令牌。插件页清空即删除文件，这里读不到就是没配。

    @returns 令牌，或空字符串。
    """
    try:
        with open(CREDENTIALS_PATH, encoding='utf-8') as fh:
            payload = json.load(fh)
    except (OSError, ValueError):
        return ''
    if not isinstance(payload, dict):
        return ''
    return str(payload.get('token') or '').strip()


class AistudioEngine:
    """PaddleOCR 官方 API（AI Studio 令牌）：异步作业，返回行框。

    为什么直连 HTTP 而不用 `paddleocr` 那个 SDK：云 API 的 SDK 为了一个
    「提交 → 轮询 → 读 JSONL」也要装一堆依赖，而这个脚本只需要标准库。协议照
    paddleocr 3.8 的 `_api_client/_http.py`：

        POST {base}/api/v2/ocr/jobs          Bearer 令牌 + multipart（本地文件）
        GET  {base}/api/v2/ocr/jobs/{jobId}  state: pending|running|done|failed
        GET  {resultUrl.jsonUrl}             每页一行的 JSONL

    `prunedResult` 里的键名随产线版本在 snake_case / camelCase 之间摆，所以这里
    递归找名字，不写死层级：只要有一处 `rec_texts` + 一处框列表就能读出。

    一图一单是服务端硬限制（2026-12 实测三形态）：`file` 字段重复放多文件
    只处理第一个，`files` 字段 400、zip 打包 400。所以并发只能靠多作业
    并行提交（`--workers`），不要试图把多页塞进一个作业。

    令牌来自插件设置页（`~/.dsh-pdf2epub/ocr-credentials.json`）；申请入口
    https://aistudio.baidu.com/paddleocr ，令牌在
    https://aistudio.baidu.com/account/accessToken 创建。
    """

    name = 'aistudio'

    def __init__(self, model=None):
        token = resolve_token()
        if not token:
            raise RuntimeError(
                '没有 OCR API Key：在 DSH 的插件设置页（pdf2epub）粘贴 PaddleOCR 访问令牌；'
                '申请入口：https://aistudio.baidu.com/paddleocr ，令牌在'
                ' https://aistudio.baidu.com/account/accessToken 创建')
        self.token = token
        self.base = AISTUDIO_BASE
        # 散行取 PP-OCRv6，版面解析取 PP-StructureV3；协议、鉴权、轮询都一样。
        self.model = model or AISTUDIO_MODEL
        self.request_timeout = AISTUDIO_REQUEST_TIMEOUT
        self.poll_timeout = AISTUDIO_POLL_TIMEOUT
        self.name = 'aistudio:%s' % self.model

    def read(self, png):
        job = self.submit(png)
        return lines_of_pruned(self.wait(job))

    def layout(self, png):
        """版面解析：返回这一页的 `prunedResult`（块列表就在 `parsing_res_list`）。

        和 `read()` 走同一个提交/轮询/JSONL 协议，只是结果信封从
        `ocrResults` 换成 `layoutParsingResults`。

        @param png - 页面图片。
        @returns 每页一个 prunedResult 字典，按返回顺序。
        """
        job = self.submit(png)
        pages = []
        for entry in self.wait(job):
            result = entry.get('result') if isinstance(entry, dict) else None
            if not isinstance(result, dict):
                continue
            for page in result.get('layoutParsingResults') or []:
                pruned = page.get('prunedResult') if isinstance(page, dict) else None
                if isinstance(pruned, str):
                    try:
                        pruned = json.loads(pruned)
                    except ValueError:
                        pruned = None
                if isinstance(pruned, dict):
                    pages.append(pruned)
        return pages

    # -- 协议 ---------------------------------------------------------------

    def submit(self, png):
        boundary = '----pdf2epub%s' % uuid.uuid4().hex
        fields = {'model': self.model, 'optionalPayload': '{}'}
        with open(png, 'rb') as fh:
            data = fh.read()
        chunks = []
        for key, value in fields.items():
            chunks.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n'
                           % (boundary, key, value)).encode('utf-8'))
        chunks.append(('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\n'
                       'Content-Type: image/png\r\n\r\n'
                       % (boundary, os.path.basename(png))).encode('utf-8'))
        chunks.append(data)
        chunks.append(('\r\n--%s--\r\n' % boundary).encode('utf-8'))
        body = b''.join(chunks)
        response = self.request(
            'POST', '%s/api/v2/ocr/jobs' % self.base, body,
            {'Content-Type': 'multipart/form-data; boundary=%s' % boundary})
        job = unwrap(response).get('jobId')
        if not isinstance(job, str) or not job:
            raise RuntimeError('提交成功但响应里没有 jobId：%s' % short_json(response))
        return job

    def wait(self, job):
        started = time.monotonic()
        interval = 2.0
        while True:
            if time.monotonic() - started > self.poll_timeout:
                raise RuntimeError(
                    '作业 %s 在 %d 秒内没完成；调大 AISTUDIO_POLL_TIMEOUT（脚本顶部常量），'
                    '或先用 --pages 少渲染几页试试' % (job, int(self.poll_timeout)))
            data = unwrap(self.request('GET', '%s/api/v2/ocr/jobs/%s' % (self.base, job)))
            state = data.get('state')
            if state == 'done':
                result_url = data.get('resultUrl')
                json_url = result_url.get('jsonUrl') if isinstance(result_url, dict) else None
                if not isinstance(json_url, str) or not json_url:
                    raise RuntimeError('作业完成但结果里没有 jsonUrl：%s' % short_json(data))
                return self.fetch_jsonl(json_url)
            if state == 'failed':
                raise RuntimeError('远端作业失败：%s' % (data.get('errorMsg') or '没有错误信息'))
            if state not in ('pending', 'running'):
                raise RuntimeError('作业状态无法识别：%r' % (state,))
            time.sleep(interval)
            interval = min(interval * 1.5, 15.0)

    def fetch_jsonl(self, url):
        # 结果是预签名链接，不带令牌也能取；带上反而可能被某些存储拒绝。
        raw = self.request('GET', url, None, {}, authorize=False).decode('utf-8')
        lines = []
        for line in raw.splitlines():
            line = line.strip()
            if line:
                try:
                    lines.append(json.loads(line))
                except ValueError:
                    raise RuntimeError('结果 JSONL 解析失败：%s' % line[:200])
        return lines

    def request(self, method, url, body=None, headers=None, authorize=True, attempts=4):
        merged = dict(headers or {})
        if authorize:
            merged['Authorization'] = 'Bearer %s' % self.token
        for attempt in range(attempts):
            try:
                request = urllib.request.Request(url, data=body, method=method, headers=merged)
                with urllib.request.urlopen(request, timeout=self.request_timeout) as response:
                    return response.read()
            except urllib.error.HTTPError as error:
                try:
                    detail = short_body(error.read())
                except OSError:
                    # 服务端在读完请求体之前就关了连接，状态码已经拿到，正文没了。
                    detail = '(响应体不可读)'
                if error.code in (401, 403):
                    raise RuntimeError(
                        'AI Studio 令牌无效或过期（HTTP %s：%s）；重新取令牌后再试'
                        % (error.code, detail))
                if error.code in (429, 503, 504) and attempt + 1 < attempts:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                raise RuntimeError('HTTP %s：%s' % (error.code, detail))
            except OSError as error:
                # 含 URLError 与 ConnectionAborted/Reset：大图上传时服务端可能提前
                # 关连接（令牌不对、图片过大都会这样），所以把两种可能都说出来。
                if attempt + 1 < attempts:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                reason = getattr(error, 'reason', error)
                raise RuntimeError(
                    '连接失败：%s（检查网络；'
                    '若一直如此，先核对访问令牌是否有效、页图是否过大）' % reason)


def unwrap(body):
    """拆 `{code, data}` 信封；code 非 0 就是远端报错。"""
    try:
        payload = json.loads(body.decode('utf-8'))
    except ValueError:
        raise RuntimeError('响应不是 JSON：%s' % short_body(body))
    if not isinstance(payload, dict):
        raise RuntimeError('响应不是 JSON 对象：%s' % short_body(body))
    code = payload.get('code')
    if code not in (0, None):
        message = payload.get('msg') or payload.get('errorMsg') or payload.get('message') or ''
        raise RuntimeError('远端返回错误 %s：%s' % (code, message or short_body(body)))
    data = payload.get('data')
    if not isinstance(data, dict):
        raise RuntimeError('响应缺少 data 对象：%s' % short_body(body))
    return data


def short_body(body):
    text = body.decode('utf-8', 'replace').strip().replace('\n', ' ')
    return text[:300] if text else '(空响应)'


def short_json(value):
    return json.dumps(value, ensure_ascii=False)[:300]


def find_key(value, names):
    """在嵌套结构里找第一个命中 `names` 的列表，返回它和它所在的对象。"""
    if isinstance(value, dict):
        for name in names:
            candidate = value.get(name)
            if isinstance(candidate, list):
                return candidate, value
        for nested in value.values():
            found = find_key(nested, names)
            if found is not None:
                return found
    elif isinstance(value, list):
        for nested in value:
            found = find_key(nested, names)
            if found is not None:
                return found
    return None


def box_of_points(box):
    """把 4 点框（或 8 个数字）收成 (x0, y0, x1, y1)。"""
    if isinstance(box, dict):
        box = [box]
    points = []
    for point in box or []:
        if isinstance(point, dict):
            points.append((float(point.get('x', 0)), float(point.get('y', 0))))
        elif isinstance(point, (list, tuple)) and len(point) >= 2:
            points.append((float(point[0]), float(point[1])))
    if not points and isinstance(box, (list, tuple)) and len(box) == 8:
        points = [(float(box[i]), float(box[i + 1])) for i in range(0, 8, 2)]
    if not points:
        return None
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return min(xs), min(ys), max(xs), max(ys)


def lines_of_pruned(payload):
    """从 JSONL 的每一行里取出「文字 + 框」，跨产线版本都认。"""
    lines = []
    for entry in payload:
        result = entry.get('result') if isinstance(entry, dict) else None
        if not isinstance(result, dict):
            continue
        for page in result.get('ocrResults') or []:
            pruned = page.get('prunedResult') if isinstance(page, dict) else None
            if isinstance(pruned, str):
                try:
                    pruned = json.loads(pruned)
                except ValueError:
                    pruned = None
            if not isinstance(pruned, dict):
                continue
            texts = find_key(pruned, ('rec_texts', 'recTexts', 'texts', 'words'))
            boxes = find_key(pruned, ('dt_polys', 'dtPolys', 'rec_polys', 'recPolys',
                                      'text_boxes', 'textBoxes', 'boxes'))
            if texts is None:
                raise RuntimeError(
                    '识别结果里找不到文字列表；这通常是官方接口改了字段名，需要更新 lines_of_pruned()')
            text_list = texts[0]
            box_list = boxes[0] if boxes is not None else []
            for index, text in enumerate(text_list):
                value = str(text).strip()
                if not value:
                    continue
                raw_box = box_list[index] if index < len(box_list) else None
                box = box_of_points(raw_box)
                if box is None:
                    # 没有框就排不了阅读顺序，宁可不猜：整页报错比静默乱序强。
                    raise RuntimeError(
                        '识别结果缺少第 %d 行的框；无法还原阅读顺序' % (index + 1))
                x0, y0, x1, y1 = box
                lines.append({'text': value, 'x0': x0, 'x1': x1, 'y0': y0, 'y1': y1})
    return lines


def load_engine(model=None):
    """唯一的引擎：远端的 PaddleOCR 官方 API。

    本地那两套（rapidocr-onnxruntime / paddleocr）已经删掉：每套都要自己装模型和
    运行库，paddlepaddle 还卡在 3.2.x 才不崩，跟「插件页填一个 Key 就能用」不是
    一回事。删掉的不只是入口——它们的取框、版本判定和 `box_of()` 一并没了。

    @param model - 覆盖模型名（版面解析传 PP-StructureV3），省略用散行模型。
    @returns 引擎实例。
    @throws RuntimeError 插件页还没填 Key 时。
    """
    return AistudioEngine(model)


def median(values):
    ordered = sorted(values)
    if not ordered:
        return 0.0
    middle = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return float(ordered[middle])
    return (ordered[middle - 1] + ordered[middle]) / 2.0


def column_gutter(lines, width):
    """找出两栏之间的那道沟，找不到就返回 None。

    只看「行中心的最大空缺」判不准：单栏正文里一个居中的章标题、或缩进两格的段落
    首行，都会让中心序列出现一个像样的空缺，从而被误判成双栏；而放宽阈值又会漏掉
    真的双栏页。

    真正的判据是**有没有行跨过那道沟**：单栏页每一行都横穿页心，双栏页没有一行会
    越过中间。所以先按最大空缺猜一条沟，只要有行横跨它就否掉。
    """
    if len(lines) < 6:
        return None
    centers = sorted((line['x0'] + line['x1']) / 2.0 for line in lines)
    widest = median([line['x1'] - line['x0'] for line in lines])
    if widest <= 0:
        return None
    gap, at = 0.0, 0.0
    for index in range(len(centers) - 1):
        delta = centers[index + 1] - centers[index]
        if delta > gap:
            gap, at = delta, (centers[index] + centers[index + 1]) / 2.0
    if gap <= widest * 0.35:
        return None
    if not width * 0.25 < at < width * 0.75:
        return None
    # 一整页没有一行横穿页心，才叫双栏。居中的书眉、页心的页码会横穿，但那是
    # 一行两行的短行；单栏正文是十几行都横穿。所以只数「宽到像正文行」的横穿。
    span = width * 0.01
    crossings = 0
    for line in lines:
        if line['x0'] + span < at < line['x1'] - span and (line['x1'] - line['x0']) > width * 0.45:
            crossings += 1
    if crossings >= 3:
        return None
    left = sum(1 for center in centers if center < at)
    right = len(centers) - left
    floor = max(3, int(len(centers) * 0.2))
    if min(left, right) < floor:
        return None
    return at


def page_type(lines, width, height):
    """判页型：`table` 表格、`columns` 双栏、`body` 单栏正文。

    表格页不能套用「纯数字行就是页码」的规则，双栏页必须按栏重排，单栏页只要
    丢掉页边距。三种页型的规则互相冲突，所以先判型再分别处理。
    """
    if len(lines) < 6:
        return 'body'
    short = sum(1 for line in lines if len(line['text']) <= 10)
    lefts = {int(line['x0'] // max(1.0, width * 0.05)) for line in lines}
    if short / len(lines) >= TABLE_SHORT and len(lefts) >= TABLE_COLUMNS:
        return 'table'
    if column_gutter(lines, width) is not None:
        return 'columns'
    return 'body'


def order_lines(lines, kind, width):
    """按阅读顺序排：表格按行带、双栏按栏、单栏按 y。"""
    if kind == 'columns':
        gutter = column_gutter(lines, width)
        if gutter is None:
            gutter = width / 2.0
        return sorted(lines, key=lambda line: (0 if (line['x0'] + line['x1']) / 2.0 < gutter else 1,
                                               line['y0'], line['x0']))
    if kind == 'table':
        # 同一行的格子高度接近：先按 y 聚成行带，行带内按 x 从左到右。
        bands = []
        for line in sorted(lines, key=lambda item: item['y0']):
            height = max(1.0, line['y1'] - line['y0'])
            for band in bands:
                if abs(band['y'] - line['y0']) <= height * 0.6:
                    band['lines'].append(line)
                    band['y'] = min(band['y'], line['y0'])
                    break
            else:
                bands.append({'y': line['y0'], 'lines': [line]})
        ordered = []
        for band in sorted(bands, key=lambda item: item['y']):
            ordered.extend(sorted(band['lines'], key=lambda line: line['x0']))
        return ordered
    return sorted(lines, key=lambda line: (line['y0'], line['x0']))


def furniture(line, width, height, body_size, kind):
    """书眉、页脚、页码：留不留由位置和字号决定，表格页不动数字。"""
    small = line['size'] <= body_size * 1.15
    in_top = line['y1'] < height * MARGIN_TOP
    in_bottom = line['y0'] > height * MARGIN_BOTTOM
    if small and (in_top or in_bottom):
        return 'header' if in_top else 'footer'
    if kind == 'table':
        return None
    if FOLIO.match(line['text']):
        left_margin = line['x1'] < width * 0.10
        right_margin = line['x0'] > width * 0.90
        if left_margin or right_margin or in_top or in_bottom:
            return 'page-number'
    return None


def quantize_sizes(lines):
    """把行框算出来的高度收成几个字号档位。

    行框高度随标点、上下伸部浮动（同一段正文能读出 17.2 到 20.4 五个值），直接
    当字号交给模型，`[字号]` 这行提示就变成了噪声。做法是老派的聚类：把相差
    不超过 12% 的值并成一档，每档取中位数——正文落在同一档，标题另起一档。
    """
    values = sorted({line['size'] for line in lines})
    clusters = []
    for value in values:
        if clusters and value <= clusters[-1][-1] * 1.12:
            clusters[-1].append(value)
        else:
            clusters.append([value])
    levels = [round(median(group), 1) for group in clusters]

    def nearest(size):
        best = levels[0]
        for level in levels:
            if abs(level - size) < abs(best - size):
                best = level
        return best

    for line in lines:
        line['size'] = nearest(line['size'])
    return lines


def read_page(engine, entry, dpi):
    # 一页可能被 render-pages.mjs 缩过（长边/字节上限），所以优先信页自己记录的
    # DPI：框高换算成 pt 用的是它，用错就会把正文字号估成标题。
    page_dpi = float(entry.get('dpi') or dpi or 200)
    raw = []
    for line in engine.read(entry['png']):
        text = line['text']
        if text == '':
            continue
        # 行框高度 ≈ 字面高度；换算成 pt 后给模型当字号提示。
        size = round((line['y1'] - line['y0']) * 72.0 / page_dpi, 1)
        raw.append({'text': text, 'size': size,
                    'x0': line['x0'], 'x1': line['x1'], 'y0': line['y0'], 'y1': line['y1']})
    if not raw:
        return {'type': 'body', 'lines': [], 'dropped': 0}
    width = max(line['x1'] for line in raw)
    height = max(line['y1'] for line in raw)
    body_size = median([line['size'] for line in raw])
    kind = page_type(raw, width, height)
    kept = []
    dropped = 0
    for line in raw:
        if furniture(line, width, height, body_size, kind) is not None:
            dropped += 1
            continue
        kept.append(line)
    ordered = order_lines(kept, kind, width)
    quantize_sizes(ordered)
    lines = [{'text': line['text'], 'size': line['size']} for line in ordered]
    return {'type': kind, 'lines': lines, 'dropped': dropped}


# 版面模型的块标签 → 插件的 block 类型。没列出的标签按正文段落处理：多保留一段
# 文字，代价是一点结构不完美；丢掉它，代价是整页少一句话。
LAYOUT_LABELS = {
    'doc_title': 'h1',
    'paragraph_title': 'h2',
    'text': 'p',
    'content': 'p',
    'abstract': 'p',
    'reference': 'p',
    'vertical_text': 'p',
    'list': 'list',
    'header': 'header',
    'footer': 'footer',
    'number': 'page-number',
    'footnote': 'footnote',
    'figure_title': 'caption',
    'table_title': 'caption',
    'formula': 'p',
    'formula_number': 'page-number',
    'seal': 'watermark',
    'aside_text': 'p',
}


def layout_lines(pruned):
    """把版面结果里的行框摊平：条码那条通道要的位置信息在这里只用来剔叶码。"""
    ocr = pruned.get('overall_ocr_res') or {}
    texts = ocr.get('rec_texts') or []
    polys = ocr.get('dt_polys') or []
    lines = []
    for text, poly in zip(texts, polys):
        points = [(float(point[0]), float(point[1]))
                  for point in poly if isinstance(point, list) and len(point) >= 2]
        if not points:
            continue
        xs = [point[0] for point in points]
        ys = [point[1] for point in points]
        lines.append({'text': str(text), 'x0': min(xs), 'x1': max(xs), 'y0': min(ys), 'y1': max(ys)})
    return lines


def column_left(lines, width):
    """版心左边缘：长行的第一个 x 决定它，短行（居中标题、行尾）不参与。"""
    longs = sorted(line['x0'] for line in lines if len(line['text']) >= 12)
    if not longs:
        return width * 0.08
    return longs[len(longs) // 2]


def strip_folios(text, lines, width):
    """剔掉钻进正文块的叶码。

    两种形态：整行只有叶码（删掉那一行）；叶码落在页面外侧页边距、又和正文同高，
    被 OCR 拼进了行首——`55a 人的欺骗之词`（带空格）、`42a金，白银…`（不带空格），
    切掉叶码前缀，句子留下。

    粘连形必须带字母后缀才认：裸数字开头的可能是「1947 年」这类正文，也可能是
    表格的行号（第 537 页的 `4 首府德里…`）。位置关也照旧卡在版心左边缘之外，
    两种防护各自都不足以单独放行。

    @returns (清理后的文字, 剔掉的个数)
    """
    removed = 0
    left = column_left(lines, width)
    kept = []
    for raw in text.split('\n'):
        trimmed = raw.strip()
        if trimmed and FOLIO.match(trimmed):
            in_margin = any(line['text'].strip() == trimmed
                            and (line['x1'] < width * FOLIO_MARGIN_SHARE
                                 or line['x0'] > width * (1 - FOLIO_MARGIN_SHARE))
                            for line in lines)
            if in_margin:
                removed += 1
                continue
        kept.append(raw)
    body = '\n'.join(kept)
    for line in lines:
        raw = line['text']
        if FOLIO.match(raw) or len(raw) < 8 or raw not in body:
            continue
        match = FOLIO_PREFIX.match(raw) or FOLIO_GLUED.match(raw)
        if match and line['x0'] < left - width * 0.015:
            body = body.replace(raw, match.group(2))
            removed += 1
    return body, removed


def html_table_to_pipes(html):
    """版面模型给表格 HTML，插件渲染的是 Markdown 管道表格：这里做最小转换。"""
    rows = re.findall(r'<tr[^>]*>(.*?)</tr>', html, re.S | re.I)
    if not rows:
        return ''
    out = []
    for row in rows:
        cells = re.findall(r'<t[dh][^>]*>(.*?)</t[dh]>', row, re.S | re.I)
        cleaned = []
        for cell in cells:
            text = re.sub(r'<[^>]+>', ' ', cell)
            text = (text.replace('&nbsp;', ' ').replace('&amp;', '&')
                    .replace('&lt;', '<').replace('&gt;', '>'))
            cleaned.append(re.sub(r'\s+', ' ', text).strip())
        if cleaned:
            out.append('| ' + ' | '.join(cleaned) + ' |')
    if not out:
        return ''
    # 有 n 个格子的行写出来是 `| a | b | … |`，管道符 n+1 个，所以列数是 n = 管道数 - 1。
    width = max(row.count('|') for row in out) - 1
    return '\n'.join([out[0], '| ' + ' | '.join(['---'] * width) + ' |'] + out[1:])


def layout_box(box, width, height):
    """块框 → 插件要的归一化 bbox；面积离谱的不给框，图注照留。"""
    if not isinstance(box, list) or len(box) != 4 or not width or not height:
        return None
    try:
        x0, y0, x1, y1 = [float(value) for value in box]
    except (TypeError, ValueError):
        return None
    bbox = [round(x0 / width, 4), round(y0 / height, 4), round(x1 / width, 4), round(y1 / height, 4)]
    area = max(0.0, bbox[2] - bbox[0]) * max(0.0, bbox[3] - bbox[1])
    if area < 0.02 or area > 0.95:
        return None
    return bbox


def body_line_height(lines):
    """正文字高：长行框高的中位数。

    叶码、页码、标题这些短行不参与，否则一页只有几行时就容易被一个短行带偏。

    @returns 中位行高；没有像样的行时返回 0。
    """
    heights = sorted(line['y1'] - line['y0'] for line in lines if len(line['text']) >= 8)
    if not heights:
        return 0.0
    return float(heights[len(heights) // 2])


def recover_folios(blocks, lines, width):
    """把版面模型漏掉的叶码/页码补成 `page-number` 块。

    版面模型给 `number` 块这件事并不稳定：同一本书里有的页给，有的页不给，
    《巴布尔回忆录》第 100 页的页码就整个消失了。行框这一层只能兜住「它确实读出
    了一行纯数字」的情况，所以判据收得很紧，三条同时成立才补：

      * 文本是纯叶码（`68`、`54b`、`292b`）；
      * 框落在左右页边距里，不在版心内（表格格子里全是数字）；
      * 框高接近正文行高（徽记、花饰上误读出来的 `0` 只有正文的零头）；
      * 框没有被页边裁掉（第 137 页在右边距里读出一个贴着图边的 `10`，
        真页码是 `105`——被裁掉的字太容易只看半截，宁可不补）。

    补出来的是家具块，装配时整类丢弃，所以补错不会往书里加字；但不补，页记录里
    就少一条事实，`status` 也无法解释「这页为什么只有正文」。

    @param blocks - 已经映射好的块，原地追加。
    @param lines - 这一页的行框（{@link layout_lines} 的输出）。
    @param width - 页宽（像素）。
    @returns 补上的个数。
    """
    if not width or not lines:
        return 0
    floor = body_line_height(lines) * FOLIO_MIN_BODY_SHARE
    known = set()
    for block in blocks:
        if block['type'] in ('header', 'footer', 'page-number'):
            known.update(part.strip() for part in block['text'].split('\n'))
    added = 0
    seen = set()
    for line in lines:
        if added >= FOLIO_MAX_RECOVERED:
            break
        text = line['text'].strip()
        if not text or not FOLIO.match(text) or text in known or text in seen:
            continue
        if floor and line['y1'] - line['y0'] < floor:
            continue
        if line['x0'] < 1 or line['x1'] > width - 1:
            continue
        if not (line['x1'] < width * FOLIO_MARGIN_SHARE
                or line['x0'] > width * (1 - FOLIO_MARGIN_SHARE)):
            continue
        seen.add(text)
        blocks.append({'type': 'page-number', 'text': text})
        added += 1
    return added


def blocks_of_layout(pruned):
    """版面解析结果 → `pdf2epub_submit` 的 block 列表。

    纯规则，没有模型：标签决定类型，框决定插图，位置决定哪些数字是叶码。
    相邻的 `caption` 合成一条（标题常被版面模型拆成两行）；最后用行框把版面模型
    漏标的叶码补成 `page-number`，见 {@link recover_folios}。

    @returns (blocks, stats)；stats 记剔掉和补回的叶码数，供调用方报告。
    """
    width = float(pruned.get('width') or 0)
    height = float(pruned.get('height') or 0)
    lines = layout_lines(pruned)
    blocks = []
    folios = 0
    for entry in pruned.get('parsing_res_list') or []:
        label = str(entry.get('block_label') or '').strip()
        content = str(entry.get('block_content') or '')
        if label in ('header_image', 'footer_image'):
            continue
        if lines and width:
            content, removed = strip_folios(content, lines, width)
            folios += removed
        if label in ('image', 'chart'):
            bbox = layout_box(entry.get('block_bbox'), width, height)
            if bbox is None:
                # 有框但小得离谱 = 出版社徽标/装饰小方块，不是插图；留个无框
                # 图块只会把误读的乱码当图注写进正文，直接丢弃。
                raw = entry.get('block_bbox')
                if isinstance(raw, list) and len(raw) == 4 and width and height:
                    try:
                        x0, y0, x1, y1 = [float(value) for value in raw]
                        if 0 <= (x1 - x0) / width * ((y1 - y0) / height) < 0.02:
                            continue
                    except (TypeError, ValueError):
                        pass
            block = {'type': 'figure', 'text': content.strip()}
            if bbox is not None:
                block['bbox'] = bbox
            blocks.append(block)
            continue
        if label == 'table':
            pipes = html_table_to_pipes(content)
            text = pipes or re.sub(r'<[^>]+>', ' ', content).strip()
            if text:
                blocks.append({'type': 'table', 'text': text})
            continue
        kind = LAYOUT_LABELS.get(label, 'p')
        text = re.sub(r'[ \t\u00a0]+', ' ', content).strip()
        if kind == 'p':
            text = re.sub(r'\s*\n\s*', ' ', text).strip()
        if text == '':
            continue
        if kind == 'caption' and blocks and blocks[-1]['type'] == 'caption':
            blocks[-1]['text'] = (blocks[-1]['text'] + ' ' + text).strip()
            continue
        blocks.append({'type': kind, 'text': text})
    recovered = recover_folios(blocks, lines, width)
    return blocks, {'folios': folios, 'recovered': recovered}


def run_layout(engine, manifest, out_dir, force=False, workers=1, retries=1):
    """逐页跑版面解析，每页写一个 blocks 文件（给 submit 的 `blocksPath`）。

    已经写好的页直接跳过：一整本书中途断掉，重跑同一条命令只补缺的页，不会把
    已经付过的 OCR 额度再付一遍。要重做某一页，删掉那个文件，或者加 `--force`。

    远端每页是一个异步作业（提交后轮询到完成），单页常要几十秒；作业之间没有
    依赖且服务端并行处理，所以 `--workers N` 用线程池同时压 N 页，墙上时间约
    按 N 的倍数缩短。线程只等网络，引擎实例没有可变状态，可以共享。远端偶发
    500 是常态，所以失败页默认自动再跑一轮（`--retries`），不用整本重跑命令。
    """
    if not out_dir:
        return fail(None, '--layout 需要 --out 目录')
    os.makedirs(out_dir, exist_ok=True)
    workers = max(1, int(workers or 1))
    skipped = 0
    tasks = []
    for entry in manifest.get('pages', []):
        png = entry.get('png')
        page = entry.get('page')
        if not png or not os.path.exists(png):
            return fail(None, '找不到页图 %s' % png)
        target = os.path.join(out_dir, '%05d.json' % int(page))
        if not force and os.path.exists(target):
            try:
                with open(target, encoding='utf-8') as fh:
                    done = json.load(fh)
            except (OSError, ValueError):
                done = None
            if isinstance(done, dict) and isinstance(done.get('blocks'), list):
                skipped += 1
                sys.stdout.write('page %s: already done -> %s\n' % (page, target))
                continue
        tasks.append((entry, target))

    def process(task):
        entry, target = task
        page = entry.get('page')
        try:
            results = engine.layout(entry.get('png'))
            if not results:
                raise RuntimeError('作业没有返回版面结果')
            blocks, stats = blocks_of_layout(results[0])
            payload = {'version': VERSION, 'engine': engine.name, 'page': int(page),
                       'width': results[0].get('width'), 'height': results[0].get('height'),
                       'folios': stats['folios'], 'recovered': stats['recovered'],
                       'blocks': blocks}
            with open(target, 'w', encoding='utf-8') as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=1)
            return True, 'page %s: %d blocks (%d folio(s) removed, %d recovered) -> %s\n' % (
                page, len(blocks), stats['folios'], stats['recovered'], target)
        except Exception as error:  # noqa: BLE001 - 单页失败不该中断整批
            with open(target, 'w', encoding='utf-8') as fh:
                json.dump({'version': VERSION, 'page': int(page), 'error': str(error)},
                          fh, ensure_ascii=False)
            return False, 'page %s failed: %s\n' % (page, error)

    def run_pass(current):
        failed = []
        if workers > 1 and len(current) > 1:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                by_future = {pool.submit(process, task): task for task in current}
                for future in as_completed(by_future):
                    try:
                        ok, message = future.result()
                    except Exception as error:  # noqa: BLE001 - 写错误文件本身都失败了
                        failed.append(by_future[future])
                        sys.stderr.write('page failed: %s\n' % error)
                        continue
                    if ok:
                        sys.stdout.write(message)
                    else:
                        failed.append(by_future[future])
                        sys.stderr.write(message)
        else:
            for task in current:
                ok, message = process(task)
                if ok:
                    sys.stdout.write(message)
                else:
                    failed.append(task)
                    sys.stderr.write(message)
        return failed

    pending = tasks
    for attempt in range(max(0, int(retries or 0)) + 1):
        if not pending:
            break
        if attempt:
            sys.stdout.write('retrying %d failed page(s), pass %d\n' % (len(pending), attempt + 1))
        pending = run_pass(pending)
    if skipped:
        sys.stdout.write('skipped %d page(s) already on disk\n' % skipped)
    return 1 if pending else 0


def run_checks():
    """离线自检：不联网、不读令牌，只验「版面块 → 插件 block」这条纯规则。

    断言来自真实缺陷：第 100 页的 `黄42a金` 漏网（叶码和下文之间没有空格），以及
    版面模型不给 `number` 块时页码整个消失。两条都不需要模型参与，所以能在这里
    固定下来——改映射规则的人先跑一遍，不必等一本扫描件跑完才发现。

    @returns 进程退出码：0 全过，1 有失败。
    """
    problems = []

    def want(name, got, expected):
        if got != expected:
            problems.append('%s\n      得到 %r\n      期望 %r' % (name, got, expected))

    def line(text, x0, y0, x1, y1):
        return {'text': text, 'x0': x0, 'x1': x1, 'y0': y0, 'y1': y1}

    width = 1654
    # 三条正常正文行：x0 一百三十几到一百五十几，框高 58。
    body = [line('麓的普利·奇拉格草地。赖买丹月一日(5月2日)，礼拜三，阿布', 138, 493, 1580, 551),
            line('克和一支骑兵前进。甚至还没有开始真正的战斗，巴迪斡思咱蛮', 138, 672, 1580, 730),
            line('亲信、随从，甚至家奴园丁，皆锦衣肉食，生活奢华。他有大量用黄', 155, 1650, 1580, 1708)]

    # 1. 粘连形叶码：第 100 页「黄42a金」，叶码和下文之间没有空格。
    glued = '42a金，白银制成的酒杯和器皿；锦绣坐垫与良种马匹，则不计其数。'
    want('粘连叶码切掉前缀',
         strip_folios('他有大量用黄' + glued, body + [line(glued, 74, 1736, 1591, 1794)], width),
         ('他有大量用黄金，白银制成的酒杯和器皿；锦绣坐垫与良种马匹，则不计其数。', 1))

    # 2. 空格式叶码：第 100 页「41b 迪斡思咱蛮」。
    spaced = '41b 迪斡思咱蛮·米儿咱从上方(即从巴里黑)，都来到了噶尔扎万山'
    want('空格式叶码切掉前缀',
         strip_folios('(即从赫拉特)，巴' + spaced, body + [line(spaced, 39, 399, 1601, 457)], width),
         ('(即从赫拉特)，巴' + spaced[4:], 1))

    # 3. 版心里的裸数字不动：第 537 页的 `4 首府德里…` 是表格行号，不是叶码。
    row = '4 首府德里与米扬·杜阿卜'
    want('版心内裸数字行不动',
         strip_folios(row + '，这一段是正文。', body + [line(row, 120, 800, 1500, 858)], width),
         (row + '，这一段是正文。', 0))

    # 4. 没有字母后缀的粘连带不动：行首是年份，位置再靠左也不能切。
    year = '1947年的统计数字保存在这一章的末尾，后面还有一段说明。'
    want('年份开头不切', strip_folios(year, body + [line(year, 60, 900, 1500, 958)], width), (year, 0))

    # 5. 索引页的页码列（第 730 页）：形状和叶码一样，后面接的是逗号和数字，不动。
    refs = '10b,17ab,110b,115b,126b,127b,138a,139b，144a,145b'
    want('索引页码列不切', strip_folios(refs, body + [line(refs, 40, 900, 900, 958)], width), (refs, 0))

    # 6. 版面模型漏标页码：页边距里的纯叶码补成 page-number。
    blocks = [{'type': 'header', 'text': '费尔干纳'}, {'type': 'p', 'text': '正文。'}]
    added = recover_folios(blocks, body + [line('54b', 48, 582, 129, 633)], width)
    want('补回页边距里的叶码',
         (added, [block['text'] for block in blocks if block['type'] == 'page-number']), (1, ['54b']))

    # 7. 徽记上误读出来的 `0`：框高 11，正文行高 58，补进去等于凭空造页码。
    blocks = [{'type': 'p', 'text': '正文。'}]
    want('徽记碎片不补成页码', recover_folios(blocks, body + [line('0', 2, 1099, 10, 1110)], width), 0)

    # 8. 被图边裁掉的叶码（第 137 页右边距读出 `10`，真页码是被裁掉的 `105`）：
    #    只看见半截字，宁可不补。
    blocks = [{'type': 'p', 'text': '正文。'}]
    want('被裁掉的叶码不补',
         recover_folios(blocks, body + [line('10', 1470, 1218, width, 1258)], width), 0)

    # 9. 表格格子里的数字（第 537 页）：在版心内，不是页码。
    blocks = [{'type': 'p', 'text': '正文。'}]
    want('版心内数字不补页码',
         recover_folios(blocks, body + [line('33', 1213, 585, 1271, 637),
                                        line('1', 1103, 684, 1132, 727)], width), 0)

    # 10. 标签映射、相邻 caption 合并、header_image 丢弃、表格 HTML 转管道表。
    table_html = '<table><tr><td>甲</td><td>乙</td></tr><tr><td>1</td><td>2</td></tr></table>'
    pruned = {
        'width': 1000,
        'height': 1400,
        'parsing_res_list': [
            {'block_label': 'header', 'block_content': '巴布尔回忆录'},
            {'block_label': 'header_image', 'block_content': ''},
            {'block_label': 'paragraph_title', 'block_content': '第二章 费尔干纳'},
            {'block_label': 'text', 'block_content': '第一段。'},
            {'block_label': 'figure_title', 'block_content': '图 1'},
            {'block_label': 'figure_title', 'block_content': '营帐'},
            {'block_label': 'table', 'block_content': table_html},
            {'block_label': 'number', 'block_content': '68'},
            {'block_label': 'aside_text', 'block_content': '旁注一行。'},
        ],
        'overall_ocr_res': {'rec_texts': [], 'dt_polys': []},
    }
    blocks, stats = blocks_of_layout(pruned)
    want('标签映射', [(block['type'], block['text']) for block in blocks], [
        ('header', '巴布尔回忆录'),
        ('h2', '第二章 费尔干纳'),
        ('p', '第一段。'),
        ('caption', '图 1 营帐'),
        ('table', '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |'),
        ('page-number', '68'),
        ('p', '旁注一行。'),
    ])
    want('统计', (stats['folios'], stats['recovered']), (0, 0))

    # 11. 过小图块（出版社徽标）丢弃；正常面积的图块保留并带框。
    pruned_small = {
        'width': 1000,
        'height': 1400,
        'parsing_res_list': [
            {'block_label': 'image', 'block_content': '徽标乱码', 'block_bbox': [900, 900, 950, 950]},
            {'block_label': 'image', 'block_content': '', 'block_bbox': [100, 200, 600, 800]},
            {'block_label': 'text', 'block_content': '正文。'},
        ],
        'overall_ocr_res': {'rec_texts': [], 'dt_polys': []},
    }
    blocks, _stats = blocks_of_layout(pruned_small)
    want('徽标小图块丢弃、正常图块保留', [(block['type'], block.get('bbox')) for block in blocks], [
        ('figure', [0.1, 0.1429, 0.6, 0.5714]),
        ('p', None),
    ])

    if problems:
        for problem in problems:
            sys.stderr.write('FAIL %s\n' % problem)
        sys.stdout.write('ocr-source: %d check(s) failed\n' % len(problems))
        return 1
    sys.stdout.write('ocr-source: all checks passed\n')
    return 0


def main():
    # Windows 上 sys.stdout/stderr 默认按控制台代码页（cp936）编码，而调用方
    # （DSH 的 shell、绝大多数 agent 宿主）按 UTF-8 解码，中文报错会变成乱码。
    # 这个脚本的输出是给人看的状态行，统一成 UTF-8 更省事；控制台要是 cp936，
    # 用户 chcp 65001 即可。管道被重定向时这样也稳定。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:  # noqa: BLE001 - 老 Python 或已包装的流就按原样来
            pass

    parser = argparse.ArgumentParser(description='OCR pages into ordered text lines')
    parser.add_argument('--manifest')
    parser.add_argument('--out')
    parser.add_argument('--layout', action='store_true',
                        help='layout parsing: write one blocks JSON per page instead of lines')
    parser.add_argument('--force', action='store_true',
                        help='layout mode: redo pages whose blocks file already exists')
    parser.add_argument('--workers', type=int, default=1,
                        help='layout mode: process pages in parallel (remote jobs run concurrently server-side) — recommended 8 for a whole book')
    parser.add_argument('--retries', type=int, default=3,
                        help='layout mode: extra passes over failed pages (remote 500s are usually transient); default 3, so a page is tried up to 4 times in one run')
    parser.add_argument('--check', action='store_true',
                        help='offline self-check of the layout -> block mapping (no network, no token)')
    parser.add_argument('--selftest', action='store_true')
    args = parser.parse_args()

    if args.check:
        return run_checks()

    if args.selftest:
        try:
            engine = load_engine(AISTUDIO_LAYOUT_MODEL if args.layout else None)
        except RuntimeError as error:
            return fail(args.out, str(error))
        payload = {'version': VERSION, 'engine': engine.name}
        if args.out:
            with open(args.out, 'w', encoding='utf-8') as fh:
                json.dump(payload, fh, ensure_ascii=False)
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
        return 0

    # 版面模式下 --out 是目录：报错不能往目录路径上写文件（会把之后的
    # makedirs 顶成 FileExistsError），只写 stderr。
    error_out = None if args.layout else args.out
    if not args.manifest or not args.out:
        return fail(error_out, '需要 --manifest 与 --out')

    try:
        with open(args.manifest, encoding='utf-8') as fh:
            manifest = json.load(fh)
    except Exception as error:  # noqa: BLE001
        return fail(error_out, '读不了 manifest：%s' % error)

    try:
        engine = load_engine(AISTUDIO_LAYOUT_MODEL if args.layout else None)
    except RuntimeError as error:
        return fail(error_out, str(error))

    if args.layout:
        return run_layout(engine, manifest, args.out, force=args.force, workers=args.workers, retries=args.retries)

    dpi = manifest.get('dpi') or 200
    pages = {}
    try:
        for entry in manifest.get('pages', []):
            if not os.path.exists(entry['png']):
                return fail(args.out, '找不到页图 %s' % entry['png'])
            pages[str(entry['page'])] = read_page(engine, entry, dpi)
    except Exception as error:  # noqa: BLE001
        return fail(args.out, 'OCR 失败：%s' % error)

    payload = {'version': VERSION, 'engine': engine.name, 'pages': pages}
    with open(args.out, 'w', encoding='utf-8') as fh:
        json.dump(payload, fh, ensure_ascii=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
