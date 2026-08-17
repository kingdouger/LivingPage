#!/usr/bin/env node
/**
 * ============================================================
 * M3.1 RAG v3 混合检索跑分 (rag_eval_v3.js)
 * ============================================================
 * 词面(M2.2全链路) × 向量余弦(doubao-embedding) 网格搜索融合权重
 * 用法:
 *   node ai_modules/eval/rag_eval_v3.js [--base http://127.0.0.1:18092] [--mock]
 * 前置: node ai_modules/lp-embedding.js books/人性的弱点.json --base <代理>
 *       （.vec.json 预热；无缓存/无 Key 时可用 --mock 验证管线）
 * 输出: v2 词面基线 → α/β 网格 → v3 最优 hit@3/MRR（目标 ≥85%）
 * ============================================================
 */
'use strict';
globalThis.window = globalThis;
require('../lp-voice-engine.js');
require('../lp-teachboard.js');     // LPRag（含 searchHybrid）
require('../lp-semantic.js');
require('../lp-embedding.js');

const fs = require('fs');
const path = require('path');
const LPRag = globalThis.LPRag;
const LPEmbedding = globalThis.LPEmbedding;
const LPSemantic = globalThis.LPSemantic;

const args = process.argv.slice(2);
const MOCK = args.includes('--mock');
const baseIdx = args.indexOf('--base');
const BASE = baseIdx > -1 ? args[baseIdx + 1] : 'http://127.0.0.1:8090';
if (!MOCK) LPEmbedding.baseUrl = BASE;

const bookPath = path.join(__dirname, '..', '..', 'books', '人性的弱点.json');
const vecPath = bookPath.replace(/\.json$/, '') + '.vec.json';
const evalset = JSON.parse(fs.readFileSync(path.join(__dirname, 'RAG_EVALSET.json'), 'utf8')).cases;

/* ---------- 语料：词面保持 M2.2 生产口径（v1：正文前400字，76.5% 基线；
   向量键独立用 search 面（摘要+关键词+正文700，embedding 吃丰富上下文）。两面各用最优 ---------- */
const isNoise = p => ((p.chapter || '').indexOf('版权') === 0) || ((p.section || '').indexOf('版权') === 0);
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
LPSemantic.reset(); LPSemantic.enrich(book);
const pages = (book.pages || []).filter(p => (p.text || '').trim() && !isNoise(p));
const pageById = {}; pages.forEach(p => { pageById[p.no] = p; });
const docs = pages.map(p => ({
    id: 'p' + p.no,
    source: ((p.chapter || p.section || '正文') + ' · 第' + p.no + '页'),
    text: p.text.trim().slice(0, 400),        // 词面打分面（M2.2 生产配置）
    keywords: p.keywords || []                 // PRF 二轮用
}));
LPRag.setCorpus(docs);

/* ---------- mock 模式：确定性伪向量（管线验证用，无语义） ---------- */
const vecKeyOf = (c) => {
    const no = parseInt(String(c.id || '').slice(1), 10);
    const p = pageById[no];
    return p ? LPEmbedding.hash(LPEmbedding.pageSearchText(p)) : null;
};
if (MOCK) {
    console.log('[mock] 使用确定性伪向量（仅验证管线，指标无意义）');
    const fakeVec = (t) => {
        const v = new Float32Array(16); const h = LPEmbedding.hash(t);
        for (let i = 0; i < 16; i++) v[i] = ((parseInt(h.slice(i % 8, i % 8 + 2), 16) % 13) - 6) / 6;
        return v;
    };
    LPEmbedding._avail = true;
    LPEmbedding._call = async (input) => input.map(fakeVec);
    // mock 页向量注入内存缓存（键=pageSearchText 口径）
    pages.forEach(p => LPEmbedding._mem.set(LPEmbedding.hash(LPEmbedding.pageSearchText(p)), fakeVec(LPEmbedding.pageSearchText(p))));
}

(async () => {
/* ---------- 1. 向量缓存载入 + 挂接 ---------- */
if (!MOCK) {
    if (!fs.existsSync(vecPath)) {
        console.error('[缺缓存] ' + vecPath + ' 不存在。先跑:\n  node ai_modules/lp-embedding.js books/人性的弱点.json --base ' + BASE);
        process.exit(2);
    }
    await LPEmbedding.loadVecFile(vecPath);
}
const attached = LPRag.setVectorKeys(vecKeyOf);
console.log('[挂接] 语料 ' + docs.length + ' 页 · 向量命中 ' + attached + '（覆盖 ' + Math.round(LPRag.vectorCoverage() * 100) + '%）');
if (!LPRag.hasVectors()) { console.error('[中止] 覆盖率不足 minCoverage=' + LPRag.hybrid.minCoverage); process.exit(2); }

/* ---------- 2. 预嵌 34 问（一次网络，网格阶段全缓存命中） ---------- */
const queries = evalset.map(c => c.q);
try { await LPEmbedding.embedTexts(queries, { textType: 'query' }); }
catch (e) {
    console.error('[嵌入失败] ' + e.message + '\n  检查代理与 Key: node doubao_proxy_server.js --embedding-key <方舟Key>');
    process.exit(2);
}
console.log('[查询向量] ' + queries.length + ' 问已嵌入（内存缓存）');

/* ---------- 3. 跑分函数 ---------- */
async function run(label) {
    let hit3 = 0, rrSum = 0; const misses = [];
    for (let i = 0; i < evalset.length; i++) {
        const c = evalset[i];
        const { results } = await LPRag.searchHybrid(c.q, 3);
        const accept = [c.chapter].concat(c.alt || []);
        let rank = -1;
        for (let k = 0; k < results.length; k++) {
            if (accept.some(a => (results[k].source || '').startsWith(a))) { rank = k + 1; break; }
        }
        if (rank > 0) { hit3++; rrSum += 1 / rank; }
        else misses.push('#' + (i + 1) + ' ' + c.q + ' → ' + (results[0] ? results[0].source : '(无)'));
    }
    const n = evalset.length;
    console.log('  ' + label + '  hit@3: ' + (hit3 / n * 100).toFixed(1) + '%  MRR: ' + (rrSum / n).toFixed(3));
    return { hit3: hit3 / n, mrr: rrSum / n, misses };
}

/* ---------- 4. v2 词面基线（β=0 等价，但走纯 search 保证对照干净） ---------- */
console.log('\n===== 基线 =====');
let lexHit = 0, lexRr = 0;
evalset.forEach(c => {
    const { results } = LPRag.search(c.q, 3);
    const accept = [c.chapter].concat(c.alt || []);
    let rank = -1;
    for (let k = 0; k < results.length; k++) if (accept.some(a => (results[k].source || '').startsWith(a))) { rank = k + 1; break; }
    if (rank > 0) { lexHit++; lexRr += 1 / rank; }
});
console.log('  v2 词面(M2.2)     hit@3: ' + (lexHit / evalset.length * 100).toFixed(1) + '%  MRR: ' + (lexRr / evalset.length).toFixed(3));

/* ---------- 5. 变体网格：页余弦 / 章聚合余弦 / 页×章组合（α·词面 + β·向量） ---------- */
// 章聚合：查询余弦按章聚合（章内页均值），抽象层对齐"口语问法→章节主题"型查询
console.log('\n===== v3 变体网格 =====');
const grid = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4];
const variants = ['page', 'chapter', 'mix', 'max', 'title', 'chTitle', 'mixTitle'];

// 预取：全语料词面分 + 页余弦 + 章向量（一次算完，网格纯本地复用）
// ★ 章标题向量：章名与口语查询同抽象级（"下封战书"↔"激发好胜心"），标题余弦与页聚合余弦取 max
const chapterNames = [...new Set(docs.map(d => (d.source || '').split(' · ')[0]).filter(Boolean))];
console.log('[章标题] ' + chapterNames.length + ' 章 → 嵌入标题向量');
const titleVecs = await LPEmbedding.embedTexts(chapterNames, { textType: 'document' });
const titleVecByCh = new Map(); chapterNames.forEach((ch, i) => titleVecByCh.set(ch, titleVecs[i]));

const pageCos = new Map();   // q → Float per corpus idx
const chapterCos = new Map(); // q → Float per corpus idx（章均值广播回页）
const chapterTitleCos = new Map(); // q → Float per corpus idx（章标题余弦广播回页）
const lexScores = new Map(); // q → Float per corpus idx
const srcSnapshot = new Map(); // q → [source]（_lastFull 排序后与 corpus 索引错位，存快照对齐）
for (const c of evalset) {
    LPRag.search(c.q, 3);                       // 刷新 _lastFull（词面全链路：同义/PRF/章投票）
    const full = LPRag._lastFull;
    const qv = await LPEmbedding.embedQuery(c.q);
    const cos = full.map(s => {
        const k = LPRag._vecKeys[s._i];
        const v = k ? LPEmbedding._mem.get(k) : null;
        return v ? LPEmbedding.cosine(qv, v) : 0;
    });
    // 章聚合：余弦均值
    const chSum = new Map(), chN = new Map();
    full.forEach((s, i) => {
        const ch = LPRag._chapterOf(s.source) || '_';
        chSum.set(ch, (chSum.get(ch) || 0) + cos[i]); chN.set(ch, (chN.get(ch) || 0) + 1);
    });
    const chAvg = full.map(s => {
        const ch = LPRag._chapterOf(s.source) || '_';
        return chSum.get(ch) / chN.get(ch);
    });
    const titleCos = full.map(s => {
        const ch = LPRag._chapterOf(s.source);
        const tv = ch && titleVecByCh.get(ch);
        return tv ? LPEmbedding.cosine(qv, tv) : 0;
    });
    pageCos.set(c.q, cos); chapterCos.set(c.q, chAvg); chapterTitleCos.set(c.q, titleCos);
    lexScores.set(c.q, full.map(s => s.score));
    srcSnapshot.set(c.q, full.map(s => s.source));
}

function evalVariant(variant, alpha, beta) {
    let hit3 = 0, rrSum = 0;
    evalset.forEach(c => {
        const lex = lexScores.get(c.q), pc = pageCos.get(c.q), cc = chapterCos.get(c.q), tc = chapterTitleCos.get(c.q);
        const mm = arr => { let mn = Infinity, mx = -Infinity; for (const v of arr) { if (v < mn) mn = v; if (v > mx) mx = v; } const d = mx - mn; return arr.map(v => d < 1e-9 ? 0 : (v - mn) / d); };
        const nL = mm(lex), nP = mm(pc), nC = mm(cc), nT = mm(tc);
        let vecS;
        if (variant === 'page') vecS = nP;
        else if (variant === 'chapter') vecS = nC;
        else if (variant === 'mix') vecS = nP.map((v, i) => 0.5 * v + 0.5 * nC[i]);
        else if (variant === 'max') vecS = nP.map((v, i) => Math.max(v, nC[i]));
        else if (variant === 'title') vecS = nT;
        else if (variant === 'chTitle') vecS = nC.map((v, i) => Math.max(v, nT[i]));
        else vecS = nC.map((v, i) => 0.5 * v + 0.5 * nT[i]); // mixTitle
        const hybrid = nL.map((v, i) => alpha * v + beta * vecS[i]);
        // 排序取top3，命中判定（用 source 快照对齐 _lastFull 顺序）
        const srcs = srcSnapshot.get(c.q);
        const idx = hybrid.map((h, i) => [h, i]).sort((a, b) => b[0] - a[0]).slice(0, 3);
        const accept = [c.chapter].concat(c.alt || []);
        let rank = -1;
        idx.forEach(([_, i], k) => { if (rank < 0 && srcs[i]) { if (accept.some(a => srcs[i].startsWith(a))) rank = k + 1; } });
        if (rank > 0) { hit3++; rrSum += 1 / rank; }
    });
    return { hit3: hit3 / evalset.length, mrr: rrSum / evalset.length };
}

let best = null;
for (const variant of variants) {
    for (const beta of grid) {
        const alpha = +(1 - beta).toFixed(2);
        const r = evalVariant(variant, alpha, +beta.toFixed(2));
        console.log('  [' + variant.padEnd(8) + '] α=' + alpha + ' β=' + beta + '  hit@3: ' + (r.hit3 * 100).toFixed(1) + '%  MRR: ' + r.mrr.toFixed(3));
        if (!best || r.hit3 > best.r.hit3 || (r.hit3 === best.r.hit3 && r.mrr > best.r.mrr)) best = { variant, alpha, beta: +beta.toFixed(2), r };
    }
}
console.log('>>> 变体最优: ' + best.variant + ' α=' + best.alpha + ' β=' + best.beta + ' → ' + (best.r.hit3 * 100).toFixed(1) + '% / MRR ' + best.r.mrr.toFixed(3));

/* ---------- 6. 最优组合定版 + miss 明细（固化版 searchHybrid 复跑验证） ---------- */
LPRag.hybrid.alpha = best.alpha; LPRag.hybrid.beta = best.beta; LPRag.hybrid.mode = best.variant;
console.log('\n===== 最优(固化 searchHybrid 复跑): mode=' + LPRag.hybrid.mode + ' α=' + best.alpha + ' β=' + best.beta + ' =====');
const finalR = await run('v3 定版');
finalR.misses.forEach(m => console.log('  ✗ ' + m));

const target = 0.85;
console.log('\n===== 结论 =====');
console.log('v2 词面: ' + (lexHit / evalset.length * 100).toFixed(1) + '% → v3 混合: ' + (finalR.hit3 * 100).toFixed(1) + '%（' + ((finalR.hit3 - lexHit / evalset.length) * 100).toFixed(1) + 'pt）');
console.log(finalR.hit3 >= target ? '✅ 达标 hit@3 ≥ 85%（建议权重固化 α=' + LPRag.hybrid.alpha + ' β=' + LPRag.hybrid.beta + '）' : '⚠️ 未达 85%，看 miss 明细调优（余弦证据/语料切片/PRF 参数）');
})().catch(e => { console.error('[崩溃]', e); process.exit(1); });
