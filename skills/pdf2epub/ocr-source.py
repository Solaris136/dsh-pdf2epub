#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""从页面图片里取出「按阅读顺序排好的文字行」，供 pdf2epub 的文本转录通道使用。

这个脚本只做一件事：**把图变成一堆带字号的文本行**，不做结构化、不写书。
分块（段落/标题/脚注/诗歌）由模型在这一行行文字上判断——那和文本层页面走的
是同一条通道，所以对插件来说，OCR 只是「另一种能产出 lines 的输入」。

为什么不是「跑个 OCR 就完事」：OCR 引擎给的是**检测顺序**，在两栏索引上会把
左右栏交错成碎片，在正文页上会把书眉、页码插进句子中间。每行都带坐标，所以
顺序可以纯几何还原：按 x 中心分栏、栏内按 y 排序、丢掉页边距里的书眉页码。

用法：
    python ocr-source.py --manifest m.json --out r.json
    python ocr-source.py --selftest

manifest: {"dpi": 200, "pages": [{"page": 12, "png": "C:/tmp/00012.png"}, ...]}
（`render-pages.mjs` 直接产出这个文件；每页可带自己的 `dpi`，被缩过的页要用它。）
out:      {"version": 1, "engine": "...", "pages": {"12": {"type": "body",
           "lines": [{"text": "...", "size": 10.5}], "dropped": 3}}}

只有一条路：远端的 PaddleOCR 官方 API（本地不装模型、不占 CPU）。令牌只有一处
来源：插件设置页（pdf2epub → OCR API Key）写下的
`~/.dsh-pdf2epub/ocr-credentials.json`。没有环境变量开关：服务地址、模型、
超时都写在下面固定的常量里。

出错时 out 里是 {"version": 1, "error": "..."}，进程返回非零：调用方只读这个
文件，不读 stdout（Windows 沙箱下管道可能不可用）。
"""

import argparse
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

    令牌来自插件设置页（`~/.dsh-pdf2epub/ocr-credentials.json`）；申请入口
    https://aistudio.baidu.com/paddleocr ，令牌在
    https://aistudio.baidu.com/account/accessToken 创建。
    """

    name = 'aistudio'

    def __init__(self):
        token = resolve_token()
        if not token:
            raise RuntimeError(
                '没有 OCR API Key：在 DSH 的插件设置页（pdf2epub）粘贴 PaddleOCR 访问令牌；'
                '申请入口：https://aistudio.baidu.com/paddleocr ，令牌在'
                ' https://aistudio.baidu.com/account/accessToken 创建')
        self.token = token
        self.base = AISTUDIO_BASE
        self.model = AISTUDIO_MODEL
        self.request_timeout = AISTUDIO_REQUEST_TIMEOUT
        self.poll_timeout = AISTUDIO_POLL_TIMEOUT
        self.name = 'aistudio:%s' % self.model

    def read(self, png):
        job = self.submit(png)
        return lines_of_pruned(self.wait(job))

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


def load_engine():
    """唯一的引擎：远端的 PaddleOCR 官方 API。

    本地那两套（rapidocr-onnxruntime / paddleocr）已经删掉：每套都要自己装模型和
    运行库，paddlepaddle 还卡在 3.2.x 才不崩，跟「插件页填一个 Key 就能用」不是
    一回事。删掉的不只是入口——它们的取框、版本判定和 `box_of()` 一并没了。

    @returns 引擎实例。
    @throws RuntimeError 插件页还没填 Key 时。
    """
    return AistudioEngine()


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
    parser.add_argument('--selftest', action='store_true')
    args = parser.parse_args()

    if args.selftest:
        try:
            engine = load_engine()
        except RuntimeError as error:
            return fail(args.out, str(error))
        payload = {'version': VERSION, 'engine': engine.name}
        if args.out:
            with open(args.out, 'w', encoding='utf-8') as fh:
                json.dump(payload, fh, ensure_ascii=False)
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
        return 0

    if not args.manifest or not args.out:
        return fail(args.out, '需要 --manifest 与 --out')

    try:
        with open(args.manifest, encoding='utf-8') as fh:
            manifest = json.load(fh)
    except Exception as error:  # noqa: BLE001
        return fail(args.out, '读不了 manifest：%s' % error)

    try:
        engine = load_engine()
    except RuntimeError as error:
        return fail(args.out, str(error))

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
