#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
文档解析转译器 —— 把常见文档转译成 AI 可理解的结构化 JSON。

支持格式：
  - PDF（PyMuPDF/fitz）：逐页提取文本 + 目录 + 章节映射
  - Word（python-docx）：按段落分块（Word 无物理页，按段落近似分页）
  - CSV / TSV（csv）：表格文档 → 结构化行/列
  - EPUB（仅标准库 zipfile/ElementTree）：按 spine 顺序解析章节 + 自动目录　← M3.2
  - HTML / HTM（仅标准库）：网页正文抽取（去脚本/样式/导航噪声）　　　　　← M3.2
  - TXT / MD（仅标准库）：纯文本与 Markdown（# 标题自动成目录）　　　　　← M3.2

★ M3.2 设计约束：EPUB/HTML/TXT/MD 全部只用 Python 标准库实现，不引入 ebooklib /
  beautifulsoup4 等第三方依赖 —— 保证解析链在任何干净环境（含比赛现场）都能直接跑。

输出 JSON 结构（即「AI 可理解编码」，可直接喂给 RAG / LLM）：
  {
    "meta":    { "title", "source", "type", "totalPages", "totalChunks" },
    "toc":     [ { "level", "title", "page" } ],
    "pages":   [ { "no", "chapter", "section", "paragraphs": [...], "text" } ]
  }

用法：
  python pdf_parser.py <输入文件> [输出.json]
"""
import sys, os, json, re, csv, html, zipfile
import xml.etree.ElementTree as ET

# 每「页」段落数（Word/EPUB/TXT 等无物理分页的格式共用此约定，便于 3D 书稳定分页）
PARAS_PER_PAGE = 18

def _clean_title(path):
    """从文件名提取书名（去掉括号内的作者/来源/备份等噪声）"""
    name = os.path.splitext(os.path.basename(path))[0]
    name = re.sub(r'[\(（].*?[\)）]', '', name)   # 去括号内容
    name = re.sub(r'[_-]+', ' ', name).strip()
    return name or '未命名文档'

# ============================================================
# M3.2 公共工具：HTML 正文抽取 / 段落分页 / 标题识别
# ============================================================

# 这些标签的内容是噪声，整段丢弃（含标签内部所有文本）
_DROP_TAGS = ('script', 'style', 'noscript', 'svg', 'head', 'nav', 'footer', 'header', 'aside', 'form')
# 这些标签是块级，闭合处视为段落边界
_BLOCK_END = ('p', 'div', 'section', 'article', 'br', 'li', 'tr', 'blockquote',
              'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'td', 'figcaption')


def _html_to_paragraphs(markup):
    """HTML/XHTML → 段落列表（纯标准库；去噪声标签、按块级标签切段、解实体）"""
    if not markup:
        return []
    s = markup
    # 1) 整段丢弃噪声标签（含内容）；DOTALL 跨行匹配
    for tag in _DROP_TAGS:
        s = re.sub(r'<%s\b[^>]*>.*?</%s\s*>' % (tag, tag), ' ', s, flags=re.I | re.S)
        s = re.sub(r'<%s\b[^>]*/?>' % tag, ' ', s, flags=re.I)   # 自闭合/未闭合残留
    s = re.sub(r'<!--.*?-->', ' ', s, flags=re.S)                 # 注释
    # 2) 块级边界 → 占位换行符（用 \x00 避免与正文换行混淆）
    for tag in _BLOCK_END:
        s = re.sub(r'</%s\s*>' % tag, '\x00', s, flags=re.I)
        s = re.sub(r'<%s\b[^>]*/>' % tag, '\x00', s, flags=re.I)  # <br/>
    s = re.sub(r'<br\b[^>]*>', '\x00', s, flags=re.I)
    # 3) 去掉剩余全部标签 → 解 HTML 实体
    s = re.sub(r'<[^>]+>', ' ', s)
    s = html.unescape(s)
    # 4) 按占位符切段并清洗
    out = []
    for seg in s.split('\x00'):
        seg = seg.replace('\u3000', ' ')
        seg = re.sub(r'\s+', ' ', seg).strip()
        if len(seg) < 2:
            continue
        if re.fullmatch(r'[\d\s\-—–·•/|]+', seg):    # 纯页码/分隔噪声
            continue
        out.append(seg)
    return out


def _paginate(paragraphs, per_page=PARAS_PER_PAGE, start_no=1):
    """段落列表 → 页数组（无物理分页格式的统一近似分页）"""
    pages = []
    for i in range(0, len(paragraphs), per_page):
        chunk = paragraphs[i:i + per_page]
        pages.append({"no": start_no + len(pages),
                      "paragraphs": chunk,
                      "text": "\n\n".join(chunk)})
    return pages


# 中文书稿常见标题式样：第X章/第X篇/第X节 · 一、二、 · 1. 1.1 · Chapter N
_HEADING_PATTERNS = (
    (1, re.compile(r'^第[一二三四五六七八九十百零〇\d]{1,8}[篇部]\s*[:：、.]?\s*\S')),
    (2, re.compile(r'^第[一二三四五六七八九十百零〇\d]{1,8}[章回]\s*[:：、.]?\s*\S')),
    (2, re.compile(r'^(?:Chapter|CHAPTER)\s+\d{1,3}\b')),
    (2, re.compile(r'^[一二三四五六七八九十]{1,3}[、.]\s*\S')),
    (3, re.compile(r'^第[一二三四五六七八九十百零〇\d]{1,8}节\s*[:：、.]?\s*\S')),
    (3, re.compile(r'^\d{1,2}(?:\.\d{1,2}){0,2}[、.]?\s+\S')),
)


def _looks_like_heading(text):
    """按正则判断一行是否是标题；返回层级 int 或 None。
    约束：标题一般短、不以句末标点结尾 —— 避免把正文首句误判成标题。"""
    t = (text or '').strip()
    if not t or len(t) > 40:
        return None
    if t[-1] in '。！？；，,.!?;:：、':
        return None
    for level, pat in _HEADING_PATTERNS:
        if pat.match(t):
            return level
    return None


def synthesize_toc(pages, existing_toc=None):
    """★ M3.2：目录合成兜底 —— 文档自身无书签目录时，按标题正则从正文合成。
    （固化原先针对 docx 的一次性内联补丁，使任何无目录格式都能获得章节导航）
    去重规则：同一标题只保留首次出现，避免页眉重复污染目录。"""
    if existing_toc:
        return existing_toc
    toc, seen = [], set()
    for p in pages:
        for para in p.get("paragraphs", []):
            level = _looks_like_heading(para)
            if level is None:
                continue
            key = re.sub(r'\s+', '', para)
            if key in seen:
                continue
            seen.add(key)
            toc.append({"level": level, "title": para.strip(), "page": p["no"]})
    return toc


# ---------- PDF ----------
def parse_pdf(path):
    import fitz
    doc = fitz.open(path)
    total = doc.page_count
    toc = [{"level": l, "title": t.strip(), "page": p} for l, t, p in doc.get_toc() if t and t.strip()]
    pages = []
    for i in range(total):
        page = doc[i]
        # 用 blocks 提取段落块（每个 block ≈ 一个段落/标题），块内换行合并
        paragraphs = []
        for b in page.get_text("blocks"):
            txt = (b[4] or "").strip()
            if not txt:
                continue
            txt = re.sub(r'\s*\n\s*', '', txt)  # 块内换行 → 合并为一段
            txt = re.sub(r'\s+', ' ', txt).strip()
            # 过滤页眉/页码（纯数字或极短噪声）
            if len(txt) < 2 or re.fullmatch(r'[\d\s\-—–·•\u3000]+', txt):
                continue
            paragraphs.append(txt)
        text = "\n\n".join(paragraphs)
        pages.append({"no": i + 1, "paragraphs": paragraphs, "text": text})
    meta = doc.metadata or {}
    return {"totalPages": total, "toc": toc, "pages": pages,
            "author": meta.get("author") or "", "type": "pdf"}

# ---------- Word ----------
def parse_docx(path):
    import docx
    d = docx.Document(path)
    paragraphs, style_heads = [], []
    for p in d.paragraphs:
        t = p.text.strip()
        if not t:
            continue
        # ★ M3.2：优先用 Word 自带的 Heading 样式识别标题（比正则更可靠）
        try:
            sname = (p.style.name or '') if p.style is not None else ''
        except Exception:
            sname = ''
        hm = re.match(r'^(?:Heading|标题)\s*(\d)', sname)
        if hm:
            style_heads.append((int(hm.group(1)), t, len(paragraphs)))
        paragraphs.append(t)

    pages = _paginate(paragraphs)
    # 有 Heading 样式就据此建目录；没有则留空，交由 synthesize_toc 用正则兜底
    toc = [{"level": min(3, lv), "title": t, "page": idx // PARAS_PER_PAGE + 1}
           for lv, t, idx in style_heads]
    return {"totalPages": len(pages), "toc": toc, "pages": pages,
            "author": "", "type": "docx"}

# ---------- CSV / TSV（表格文档） ----------
def parse_csv(path):
    delim = '\t' if path.lower().endswith('.tsv') else ','
    rows = []
    with open(path, encoding='utf-8-sig', errors='ignore') as f:
        for r in csv.reader(f, delimiter=delim):
            rows.append(r)
    if not rows:
        return {"totalPages": 0, "toc": [], "pages": [], "author": "", "type": "csv"}
    header = rows[0]
    data_rows = rows[1:]
    # 表格文档 → 每 40 行一"页"，列用 | 连接，AI 可读
    PER_PAGE = 40
    pages = []
    for i in range(0, len(data_rows), PER_PAGE):
        chunk = data_rows[i:i + PER_PAGE]
        lines = [(" | ".join(header))]
        lines += [(" | ".join(r) if r else '') for r in chunk]
        pages.append({"no": len(pages) + 1,
                      "paragraphs": lines,
                      "text": "\n".join(lines)})
    return {"totalPages": len(pages), "toc": [], "pages": pages,
            "author": "", "type": "csv"}

# ---------- EPUB（★ M3.2，仅标准库 zipfile + ElementTree） ----------
def _epub_opf_path(zf):
    """从 META-INF/container.xml 找到 OPF（包文档）路径"""
    try:
        root = ET.fromstring(zf.read('META-INF/container.xml'))
        for el in root.iter():
            if el.tag.endswith('rootfile'):
                fp = el.get('full-path')
                if fp:
                    return fp
    except Exception:
        pass
    # 兜底：在包内直接找第一个 .opf
    for n in zf.namelist():
        if n.lower().endswith('.opf'):
            return n
    raise SystemExit('EPUB 解析失败：找不到 OPF 包文档')


def parse_epub(path):
    """EPUB → 按 spine 阅读顺序解析各章节 XHTML，章标题进目录。"""
    with zipfile.ZipFile(path) as zf:
        opf_path = _epub_opf_path(zf)
        opf_dir = os.path.dirname(opf_path)
        opf = ET.fromstring(zf.read(opf_path))

        # manifest: id → href；spine: 阅读顺序的 idref
        manifest, title, author = {}, '', ''
        spine_ids = []
        for el in opf.iter():
            tag = el.tag.split('}')[-1]
            if tag == 'item':
                iid, href = el.get('id'), el.get('href')
                if iid and href:
                    manifest[iid] = (href, el.get('media-type') or '')
            elif tag == 'itemref':
                if el.get('idref'):
                    spine_ids.append(el.get('idref'))
            elif tag == 'title' and not title:
                title = (el.text or '').strip()
            elif tag == 'creator' and not author:
                author = (el.text or '').strip()

        names = set(zf.namelist())

        def _resolve(href):
            """把 OPF 内的相对 href 解析为 zip 内的真实路径"""
            href = href.split('#')[0]
            cand = os.path.normpath(os.path.join(opf_dir, href)).replace('\\', '/')
            if cand in names:
                return cand
            if href in names:
                return href
            base = os.path.basename(href)          # 兜底：按文件名匹配
            for n in names:
                if n.endswith('/' + base) or n == base:
                    return n
            return None

        # 无 spine 时兜底：按包内出现顺序取所有 xhtml
        docs = []
        if spine_ids:
            for sid in spine_ids:
                if sid in manifest:
                    docs.append(manifest[sid][0])
        else:
            docs = [n for n in zf.namelist() if re.search(r'\.x?html?$', n, re.I)]

        pages, toc = [], []
        for href in docs:
            real = _resolve(href)
            if not real:
                continue
            try:
                raw = zf.read(real).decode('utf-8', errors='ignore')
            except Exception:
                continue
            # 章标题：优先 <h1>~<h3>，退而用 <title>
            chap = ''
            m = re.search(r'<h[1-3]\b[^>]*>(.*?)</h[1-3]\s*>', raw, re.I | re.S)
            if not m:
                m = re.search(r'<title\b[^>]*>(.*?)</title\s*>', raw, re.I | re.S)
            if m:
                chap = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', m.group(1)))).strip()

            paras = _html_to_paragraphs(raw)
            if not paras:
                continue                            # 跳过封面/空白等无正文文档
            first_no = len(pages) + 1
            for pg in _paginate(paras, start_no=first_no):
                if chap:
                    pg["chapter"] = chap            # 章名直接落到页上（EPUB 天然有章边界）
                pages.append(pg)
            if chap and len(chap) <= 60:
                toc.append({"level": 2, "title": chap, "page": first_no})

    return {"totalPages": len(pages), "toc": toc, "pages": pages,
            "author": author, "type": "epub", "titleHint": title}


# ---------- HTML / 网页正文（★ M3.2，仅标准库） ----------
def parse_html(path):
    """网页正文抽取：优先 <article>/<main>/正文容器，退而用整个 <body>。"""
    with open(path, encoding='utf-8', errors='ignore') as f:
        raw = f.read()

    title = ''
    m = re.search(r'<title\b[^>]*>(.*?)</title\s*>', raw, re.I | re.S)
    if m:
        title = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', m.group(1)))).strip()

    # 正文容器优先级：article > main > role=main > body
    body = None
    for pat in (r'<article\b[^>]*>(.*?)</article\s*>',
                r'<main\b[^>]*>(.*?)</main\s*>',
                r'<div\b[^>]*role=["\']main["\'][^>]*>(.*?)</div\s*>',
                r'<body\b[^>]*>(.*?)</body\s*>'):
        mm = re.search(pat, raw, re.I | re.S)
        if mm and len(mm.group(1)) > 200:      # 太短的容器不算正文
            body = mm.group(1)
            break
    src = body if body is not None else raw          # 正文抽取与标题扫描用同一来源
    paras = _html_to_paragraphs(src)
    pages = _paginate(paras)

    # ★ M3.2：从正文来源里抓 h1~h3 作为目录（与 EPUB 一致，提升网页导航体验）
    toc = []
    for hm in re.finditer(r'<h([1-3])\b[^>]*>(.*?)</h[1-3]\s*>', src, re.I | re.S):
        htext = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', hm.group(2)))).strip()
        if not htext:
            continue
        # 在段落列表里定位该标题首次出现的页码
        pno = 1
        for pi, p in enumerate(paras):
            if p == htext or htext in p:
                pno = pi // PARAS_PER_PAGE + 1
                break
        toc.append({"level": int(hm.group(1)), "title": htext, "page": pno})

    return {"totalPages": len(pages), "toc": toc, "pages": pages,
            "author": "", "type": "html", "titleHint": title}


# ---------- TXT / Markdown（★ M3.2，仅标准库） ----------
def parse_text(path):
    """纯文本 / Markdown：空行分段；Markdown 的 # 标题直接成目录。"""
    with open(path, encoding='utf-8', errors='ignore') as f:
        raw = f.read()
    is_md = path.lower().endswith(('.md', '.markdown'))

    # 空行分段（单换行视为同段内折行，合并）
    blocks = re.split(r'\n\s*\n', raw)
    paras, md_heads = [], []
    for b in blocks:
        b = b.strip()
        if not b:
            continue
        if is_md:
            hm = re.match(r'^(#{1,4})\s+(.+)$', b.split('\n')[0].strip())
            if hm:
                level = len(hm.group(1))
                text = hm.group(2).strip()
                md_heads.append((level, text, len(paras)))     # 记标题所在段序
                paras.append(text)
                rest = '\n'.join(b.split('\n')[1:]).strip()
                if rest:
                    paras.append(re.sub(r'\s*\n\s*', ' ', rest))
                continue
            b = re.sub(r'^[>\-*+]\s+', '', b)                  # 去引用/列表符号
        paras.append(re.sub(r'\s*\n\s*', ' ', b))

    pages = _paginate(paras)
    # Markdown 标题 → 目录（按段序换算页码）
    toc = [{"level": min(3, lv), "title": t, "page": idx // PARAS_PER_PAGE + 1}
           for lv, t, idx in md_heads]
    return {"totalPages": len(pages), "toc": toc, "pages": pages,
            "author": "", "type": "md" if is_md else "txt"}


# ---------- 章节映射：为每页分配所属「篇/章」 ----------
def assign_chapters(pages, toc):
    if not toc:
        return pages
    for p in pages:
        no = p["no"]
        section = ""   # 一级（篇）
        chapter = ""   # 二级（章）
        for t in toc:
            if t["page"] <= no:
                if t["level"] == 1:
                    section = t["title"]
                elif t["level"] == 2:
                    chapter = t["title"]
        p["section"] = section
        p["chapter"] = chapter
    return pages

def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    inp = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else None
    ext = os.path.splitext(inp)[1].lower()

    if ext == '.pdf':
        data = parse_pdf(inp)
    elif ext in ('.docx', '.doc'):
        data = parse_docx(inp)
    elif ext in ('.csv', '.tsv'):
        data = parse_csv(inp)
    elif ext == '.epub':
        data = parse_epub(inp)
    elif ext in ('.html', '.htm'):
        data = parse_html(inp)
    elif ext in ('.txt', '.md', '.markdown'):
        data = parse_text(inp)
    else:
        raise SystemExit('不支持的格式: ' + ext +
                         '（支持 pdf/docx/doc/csv/tsv/epub/html/htm/txt/md/markdown）')

    # ★ M3.2：任何格式只要自身没目录，就按标题正则从正文合成兜底目录
    data["toc"] = synthesize_toc(data.get("pages", []), data.get("toc"))
    pages = assign_chapters(data["pages"], data["toc"])
    total_chunks = sum(len(p["paragraphs"]) for p in pages)
    # 书名优先级：EPUB/HTML 自带元数据(titleHint) > 从文件名推断
    title = data.get("titleHint") or _clean_title(inp)
    final = {
        "meta": {
            "title": title,
            "author": data.get("author", ""),
            "source": os.path.basename(inp),
            "type": data.get("type", ext),
            "totalPages": data["totalPages"],
            "totalChunks": total_chunks,
        },
        "toc": data["toc"],
        "pages": pages,
    }
    if not out:
        out = os.path.join("books", _clean_title(inp) + ".json")
    os.makedirs(os.path.dirname(out) if os.path.dirname(out) else "books", exist_ok=True)
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(final, f, ensure_ascii=False, indent=1)
    print(f'✅ 解析完成: {inp}')
    print(f'   书名: {final["meta"]["title"]}  类型: {final["meta"]["type"]}')
    print(f'   页数: {final["meta"]["totalPages"]}  段落块: {final["meta"]["totalChunks"]}')
    print(f'   目录: {len(final["toc"])} 条')
    print(f'   输出: {out}')

if __name__ == '__main__':
    main()
