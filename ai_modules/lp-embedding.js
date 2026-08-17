/**
 * ============================================================
 * LivingPage Embedding 客户端 + 页级向量缓存 (lp-embedding.js)
 * ============================================================
 * 职责：M3.1 —— 方舟 embedding 的统一调用入口与三层缓存：
 *   ① 内存缓存：hash(text) → Float32Array（会话级，查询/文档共用）
 *   ② 文件缓存：books/<书名>.vec.json（Node 预热生成，浏览器 fetch 复用，
 *      增量只嵌缺失页 —— 换书零等待）
 *   ③ 代理路由：POST /api/embeddings（Key 只在代理进程，前端永不接触）
 *
 * 【优雅降级】无 Key / 代理不可达 → probe()=false → embedTexts 抛
 *   {code:'no_key'} → 宿主降级词面检索（M2.2 行为，hit@3 76.5% 兜底）。
 *
 * ------------------ 接口契约 ------------------
 * LPEmbedding.probe()                     // → bool 服务可用性（结果缓存）
 * LPEmbedding.embedTexts(texts, {textType})  // → Float32Array[]（'query'|'document'）
 * LPEmbedding.embedQuery(text)            // 单条查询便捷入口（textType='query'）
 * LPEmbedding.cosine(a, b)                // 余弦相似度
 * LPEmbedding.hash(text)                  // fnv1a-32+长度 → 缓存键（双环境一致）
 * LPEmbedding.loadVecFile(urlOrPath)      // 载入 .vec.json → 内存缓存（浏览器传 URL，Node 传路径）
 *
 * Node 专有（预热 CLI）：
 *   node ai_modules/lp-embedding.js <书.json> [--base http://127.0.0.1:8090]
 *   LPEmbedding.warmupBook(bookPath, outPath?)   // 语料与 rag_eval corpusV2 同构
 *
 * .vec.json schema：{ version, model, dim, count, vecs: { <hash>: [4位小数...] } }
 * ============================================================
 */
(function (global) {
'use strict';

// 注意：eval 脚本会 globalThis.window = globalThis 桥接，故不能以 window 判定环境
const IS_NODE = typeof process !== 'undefined' && !!(process.versions && process.versions.node) && typeof require === 'function';

const LPEmbedding = {
    version: '1.0',
    model: 'doubao-embedding',
    baseUrl: IS_NODE ? (process.env.LP_EMBED_BASE || 'http://127.0.0.1:8090') : '', // 浏览器同源
    batchSize: 16,        // 方舟单批上限内保守值
    _avail: null,         // null=未知 true/false（probe 结果缓存）
    _mem: new Map(),      // hash → Float32Array
    fileMeta: null,       // loadVecFile 的元信息 {model, dim, count}

    /* ---------- 缓存键：fnv1a-32 + 文本长度（浏览器/Node 计算一致） ---------- */
    hash(text) {
        const s = String(text);
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = (h * 0x01000193) >>> 0; // 32位无符号回卷
        }
        return ('0000000' + h.toString(16)).slice(-8) + '-' + s.length;
    },

    /* ---------- 可用性探测（GET /api/embeddings；结果缓存整个会话） ---------- */
    async probe() {
        if (this._avail !== null) return this._avail;
        try {
            const ctrl = IS_NODE ? undefined : AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined;
            const r = await fetch(this.baseUrl + '/api/embeddings', { method: 'GET', signal: ctrl });
            const j = await r.json().catch(() => ({}));
            this._avail = !!(j && j.ok);
            if (j && j.model) this.model = j.model;
        } catch (e) { this._avail = false; }
        return this._avail;
    },

    /* ---------- 批量嵌入（缓存命中直取；缺失批量化拉取） ---------- */
    async embedTexts(texts, opts) {
        opts = opts || {};
        const textType = opts.textType === 'query' ? 'query' : 'document';
        const out = new Array(texts.length);
        const missIdx = [];
        // ① 内存缓存分流
        texts.forEach((t, i) => {
            const v = this._mem.get(this.hash(t));
            if (v) out[i] = v; else missIdx.push(i);
        });
        if (!missIdx.length) return out;
        // ② 服务可用性（不可用 → 抛 no_key，宿主降级词面检索）
        if (!(await this.probe())) {
            const err = new Error('embedding 服务不可用（无 Key 或代理未启动）');
            err.code = 'no_key';
            throw err;
        }
        // ③ 分批拉取缺失项
        for (let b = 0; b < missIdx.length; b += this.batchSize) {
            const idxSlice = missIdx.slice(b, b + this.batchSize);
            const vecs = await this._call(idxSlice.map(i => String(texts[i])), textType);
            idxSlice.forEach((i, j) => {
                out[i] = vecs[j];
                this._mem.set(this.hash(texts[i]), vecs[j]);
            });
        }
        return out;
    },

    async embedQuery(text) {
        const v = await this.embedTexts([String(text)], { textType: 'query' });
        return v[0];
    },

    /* ---------- 底层调用（代理 → 方舟） ---------- */
    async _call(input, textType) {
        const r = await fetch(this.baseUrl + '/api/embeddings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ input, text_type: textType })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j || !j.ok || !Array.isArray(j.data)) {
            const err = new Error((j && j.error) || ('embed_http_' + r.status));
            err.code = (j && j.error) || ('http_' + r.status);
            throw err;
        }
        const out = new Array(input.length);
        j.data.forEach(d => { if (d && d.index < input.length) out[d.index] = Float32Array.from(d.embedding); });
        if (out.some(v => !v)) { const err = new Error('embed_data_missing'); err.code = 'bad_data'; throw err; }
        return out;
    },

    /* ---------- 余弦相似度 ---------- */
    cosine(a, b) {
        if (!a || !b || a.length !== b.length) return 0;
        let n = 0, x = 0, y = 0;
        for (let i = 0; i < a.length; i++) { n += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
        return (x && y) ? n / Math.sqrt(x * y) : 0;
    },

    /* ---------- 文件缓存载入（浏览器 fetch URL / Node 读路径） ---------- */
    async loadVecFile(urlOrPath) {
        let txt;
        if (IS_NODE) {
            const fs = require('fs');
            if (!fs.existsSync(urlOrPath)) return null;
            txt = fs.readFileSync(urlOrPath, 'utf8');
        } else {
            const r = await fetch(urlOrPath);
            if (!r.ok) return null; // 404 = 无缓存文件，正常（首次预热前）
            txt = await r.text();
        }
        try {
            const j = JSON.parse(txt);
            if (!j || !j.vecs) return null;
            let n = 0;
            for (const k in j.vecs) { this._mem.set(k, Float32Array.from(j.vecs[k])); n++; }
            this.fileMeta = { model: j.model, dim: j.dim, count: n };
            return this.fileMeta;
        } catch (e) { return null; }
    },

    /* ---------- 页级检索文本（★ M3.1 共享口径，浏览器/Node 必须逐字符一致）
     * 向量缓存键 = hash(pageSearchText(p))。改这个函数 = 全部 .vec.json 失效，慎重。 */
    pageSearchText(p) {
        const extra = [];
        if (p.summary) extra.push(p.summary);
        if (p.keywords && p.keywords.length) extra.push(p.keywords.join('，'));
        return (extra.join('\n') + '\n' + p.text).slice(0, 700);
    }
};

/* ==================== Node 专有：预热与 CLI ==================== */
if (IS_NODE) {
    const fs = require('fs');
    const path = require('path');

    // 语料构造与 rag_eval.js corpusV2 同构：search 面 = 摘要+关键词+正文（前700字）
    LPEmbedding.buildCorpus = function (book) {
        let LPSemantic = global.LPSemantic;
        if (!LPSemantic) { try { require('./lp-semantic.js'); LPSemantic = global.LPSemantic; } catch (e) { /* 保持未定义 */ } }
        if (!LPSemantic) throw new Error('需先 require lp-semantic.js');
        LPSemantic.reset();
        LPSemantic.enrich(book);
        const isNoise = p => ((p.chapter || '').indexOf('版权') === 0) || ((p.section || '').indexOf('版权') === 0);
        return (book.pages || []).filter(p => (p.text || '').trim() && !isNoise(p)).map(p => ({
            id: 'p' + p.no,
            search: this.pageSearchText(p)   // ★ M3.1：与浏览器端挂接共用同一口径
        }));
    };

    // 预热：增量嵌入书的全部页向量 → 写 .vec.json
    LPEmbedding.warmupBook = async function (bookPath, outPath, base) {
        if (base) this.baseUrl = base;
        outPath = outPath || bookPath.replace(/\.json$/, '') + '.vec.json';
        const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
        const docs = this.buildCorpus(book);
        const texts = docs.map(d => d.search);
        const keys = texts.map(t => this.hash(t));

        // 载入旧缓存（增量）
        let existing = {};
        if (fs.existsSync(outPath)) {
            try { existing = JSON.parse(fs.readFileSync(outPath, 'utf8')).vecs || {}; } catch (e) {}
        }
        const todoIdx = keys.map((k, i) => (existing[k] || this._mem.has(k)) ? null : i).filter(i => i !== null);
        console.log(`[warmup] 《${(book.meta && book.meta.title) || path.basename(bookPath)}》语料 ${docs.length} 页 · 缓存已有 ${docs.length - todoIdx.length} · 待嵌入 ${todoIdx.length}`);

        if (todoIdx.length) {
            const vecs = await this.embedTexts(todoIdx.map(i => texts[i]), { textType: 'document' });
            todoIdx.forEach((i, j) => {
                // 4位小数落盘（余弦精度足够，文件体积 ~40% 缩减）
                existing[keys[i]] = Array.from(vecs[j], v => Math.round(v * 10000) / 10000);
            });
        }
        // 同步内存缓存里的既有项（旧文件+本次批量）统一落盘结构
        const dim = (() => { const v = this._mem.get(keys[0]); return v ? v.length : (this.fileMeta ? this.fileMeta.dim : 0); })();
        fs.writeFileSync(outPath, JSON.stringify({
            version: 1, model: this.model, dim, count: Object.keys(existing).length, vecs: existing
        }));
        console.log(`[warmup] 已写入 ${outPath}（${Object.keys(existing).length} 向量, dim=${dim}）`);
        return outPath;
    };

    // CLI：node ai_modules/lp-embedding.js <书.json> [--base http://127.0.0.1:8090]
    if (require.main === module) {
        const args = process.argv.slice(2);
        const bookPath = args.find(a => !a.startsWith('--'));
        const baseIdx = args.indexOf('--base');
        const base = baseIdx > -1 ? args[baseIdx + 1] : undefined;
        if (!bookPath) {
            console.log('用法: node ai_modules/lp-embedding.js <书.json> [--base http://127.0.0.1:8090]');
            process.exit(1);
        }
        (async () => {
            try {
                await LPEmbedding.warmupBook(path.resolve(bookPath), undefined, base);
            } catch (e) {
                if (e.code === 'no_key') {
                    console.error('\n[未嵌入] Embedding 服务不可用：代理未启动或未配 --embedding-key。');
                    console.error('  启动代理: node doubao_proxy_server.js --embedding-key <方舟Key>');
                    process.exit(2);
                }
                console.error('[失败]', e.message);
                process.exit(1);
            }
        })();
    }
}

global.LPEmbedding = LPEmbedding;

})(typeof window !== 'undefined' ? window : globalThis);
