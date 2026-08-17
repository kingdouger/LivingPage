/**
 * ============================================================
 * LivingPage 语义结构化模块 (lp-semantic.js)  v2.0
 * ============================================================
 * 职责：M2.1 —— 把 books/*.json (v1: meta/toc/pages) 就地增强为 v2：
 *   page.keywords  每页关键词（中文 2-4 gram TF-IDF 提取，去子串合并）
 *   page.summary   每页一句话摘要（抽取式：关键词覆盖+位置加权）
 *   page.concepts  每页命中的书级概念（取自文档级概念表）
 *   book.__semantic { version, concepts[40], cooc[{a,b,w}], pages }
 *
 * 【零依赖·双环境】浏览器 (script) 与 Node (require) 均可加载；
 *   v1 书籍 enrich 后向后兼容（v1 消费方不读新字段照常工作）。
 *
 * ------------------ 接口契约 ------------------
 * LPSemantic.enrich(book)                 // 就地增强并返回 book
 * LPSemantic.extractKeywords(text, topN)  // 关键词提取（内部惰性用书级IDF）
 * LPSemantic.summarize(text, keywords)    // 抽取式一句摘要（≤70字）
 * LPSemantic.docConcepts(book, topN)      // 文档级概念表（惰性缓存）
 *
 * LPRag 消费方式（lp-teachboard.js v2 已适配）：
 *   corpus 项可带 { search, keywords } —— search=摘要+关键词+正文（检索用），
 *   text=原始正文（引用条展示用，UI 不变）；keywords 命中查询 gram 时加分。
 * ============================================================
 */
(function (global) {
'use strict';

/* ==================== 停用词（保守：仅过滤明显功能词） ==================== */
const SEM_STOP = new Set([
    '我们', '他们', '她们', '你们', '自己', '大家', '一个', '一些', '这种', '这种', '那样', '这样',
    '什么', '怎么', '为什么', '哪个', '哪些', '没有', '不是', '就是', '可是', '但是', '因为', '所以',
    '如果', '虽然', '然而', '并且', '或者', '以及', '而且', '于是', '后来', '当然', '其实', '真的',
    '非常', '特别', '十分', '已经', '还是', '只是', '一些', '一下', '一样', '所有', '其他', '任何',
    '时候', '地方', '东西', '事情', '问题', '方法', '方式', '情况', '方面', '可能', '应该', '必须',
    '能够', '可以', '这些', '那些', '这里', '那里', '出来', '起来', '过去', '开始', '最后', '第一',
    '第二', '第三', '的话', '的话', '对于', '根据', '通过', '关于', '以上', '以下', '本书', '章节'
]);

const isCJK = (ch) => ch >= '\u4e00' && ch <= '\u9fff';

/* 单字虚词表：n-gram 候选含任一虚词字即丢弃（杀碎片："得自己一/己一点儿"类）。
   注意不含 说/看/让/把/被/得 等动词字——"说服/故事"等实义词不能误伤。 */
const CHAR_STOP = new Set('的了是在有和就不都一我你他她它这也那也很要没去来会着与之其或而因所然于对从中后前先再又才只些每某此该等即便却曾已将未竟并且者什吗么怎为个吧呢啊呀哦嗯呗嘛啥'.split(''));

/* ==================== LPSemantic ==================== */
const LPSemantic = {
    version: '2.0',
    _idf: null,        // 书级 ngram IDF（enrich 时构建）
    _concepts: null,   // 文档级概念表

    /* ---------- ngram 频次统计（纯中文连续段） ---------- */
    _gramCounts(text, L) {
        const t = String(text || '').replace(/\s+/g, '');
        const counts = new Map();
        for (let i = 0; i + L <= t.length; i++) {
            let ok = true;
            for (let j = 0; j < L; j++) if (!isCJK(t[i + j])) { ok = false; break; }
            if (!ok) { i += L - 1 + (0); continue; } // 跳过非中文段：粗略推进
            const g = t.substr(i, L);
            // 碎片过滤：含单字虚词的 gram 直接丢弃（"得自己一"含"得/一"）
            let hasStop = false;
            for (let j = 0; j < L; j++) if (CHAR_STOP.has(t[i + j])) { hasStop = true; break; }
            if (hasStop) continue;
            counts.set(g, (counts.get(g) || 0) + 1);
        }
        return counts;
    },

    /* ---------- 书级 IDF：稀有 ngram 权重更高 ---------- */
    buildIdf(texts) {
        const N = texts.length, df = {};
        texts.forEach((text) => {
            const seen = new Set();
            for (let L = 2; L <= 4; L++) {
                const c = this._gramCounts(text, L);
                for (const g of c.keys()) seen.add(g);
            }
            seen.forEach((g) => { df[g] = (df[g] || 0) + 1; });
        });
        const idf = {};
        for (const g in df) idf[g] = Math.log(N / df[g]) + 1;
        return idf;
    },

    /* ---------- 关键词提取（TF-IDF × 长度加成 × 子串去重） ---------- */
    extractKeywords(text, topN) {
        topN = topN || 8;
        const idf = this._idf || {};
        const cands = [];
        for (let L = 2; L <= 4; L++) {
            const counts = this._gramCounts(text, L);
            for (const [g, f] of counts) {
                if (SEM_STOP.has(g)) continue;
                // 2-gram 需频次≥2（降低噪声）；3/4-gram 频次≥1
                if (L === 2 && f < 2) continue;
                const w = (idf[g] || 1.2) * (1 + (L - 2) * 0.35);
                cands.push({ g, f, s: f * w });
            }
        }
        cands.sort((a, b) => b.s - a.s);
        const out = [];
        for (const { g } of cands) {
            // 子串去重：已选更长词包含此词则跳过
            let dup = false;
            for (const k of out) if (k.includes(g)) { dup = true; break; }
            if (dup) continue;
            out.push(g);
            if (out.length >= topN) break;
        }
        return out;
    },

    /* ---------- 抽取式一句摘要 ---------- */
    summarize(text, keywords, maxLen) {
        maxLen = maxLen || 70;
        const sents = String(text || '')
            .split(/(?<=[。！？!?；;])/)                    // 按句末标点切分
            .map(s => s.replace(/\s+/g, '').trim())
            .filter(s => s.length >= 10 && s.length <= 120);
        if (!sents.length) return String(text || '').replace(/\s+/g, '').slice(0, maxLen);
        const kw = keywords || [];
        let best = null, bestScore = -1;
        sents.forEach((s, idx) => {
            let score = 0;
            kw.forEach((k, i) => { if (s.includes(k)) score += 1 + (kw.length - i) * 0.1; });
            if (idx < 3) score += 0.6;                     // 开头句信息密度高
            const len = s.length;
            if (len >= 15 && len <= 60) score += 0.5;       // 中等长度优先
            if (score > bestScore) { bestScore = score; best = s; }
        });
        return (best || sents[0]).slice(0, maxLen);
    },

    /* ---------- 文档级概念表（全书 topN 关键词，惰性缓存） ---------- */
    docConcepts(book, topN) {
        if (this._concepts && this._concepts.length) return this._concepts;
        let full = '';
        (book.pages || []).slice(0, 120).forEach(p => { full += (p.text || '') + '\n'; });
        this._concepts = this.extractKeywords(full, topN || 40);
        return this._concepts;
    },

    /* ---------- 概念共现图（top 概念在同一页共现的次数） ---------- */
    _cooccurrence(book, concepts, topM) {
        const top = concepts.slice(0, topM || 16);
        const pages = (book.pages || []).map(p => (p.text || ''));
        const edges = [];
        for (let i = 0; i < top.length; i++) {
            for (let j = i + 1; j < top.length; j++) {
                let w = 0;
                for (const t of pages) {
                    if (t.includes(top[i]) && t.includes(top[j])) w++;
                }
                if (w >= 2) edges.push({ a: top[i], b: top[j], w });
            }
        }
        edges.sort((a, b) => b.w - a.w);
        return edges.slice(0, 120);
    },

    /* ---------- 主入口：就地增强 book → v2 ---------- */
    enrich(book) {
        const pages = (book.pages || []).filter(p => p && (p.text || '').trim());
        const texts = pages.map(p => p.text);

        // 1) 书级 IDF + 概念表
        this._idf = this.buildIdf(texts);
        const concepts = this.docConcepts(book, 40);

        // 2) 逐页：关键词 / 摘要 / 命中概念
        pages.forEach(p => {
            p.keywords = this.extractKeywords(p.text, 8);
            p.summary = this.summarize(p.text, p.keywords, 70);
            p.concepts = concepts.filter(c => p.text.includes(c)).slice(0, 6);
        });

        // 3) 书级语义档案
        book.__semantic = {
            version: this.version,
            concepts: concepts,
            cooc: this._cooccurrence(book, concepts, 16),
            pages: pages.length,
            generatedAt: Date.now()
        };
        return book;
    },

    /* ---------- 供新书籍切换时重置缓存 ---------- */
    reset() {
        this._idf = null;
        this._concepts = null;
    }
};

/* ==================== 导出（浏览器 window / Node globalThis） ==================== */
global.LPSemantic = LPSemantic;

})(typeof window !== 'undefined' ? window : globalThis);
