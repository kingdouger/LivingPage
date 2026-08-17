#!/usr/bin/env node
/**
 * ============================================================
 * M3.1 混合检索框架测试（无需真实 Key）(hybrid_framework_test.js)
 * ============================================================
 * 验证 LPRag v3（searchHybrid）四件事：
 *   ① 降级链：未挂接/无向量/查询嵌入失败 → mode:'lexical' 且结果=词面基线
 *   ② 融合数学：词面分与余弦 minmax 归一后 α/β 加权的排序正确性
 *   ③ 召回提升（mock 语义信号）：金标准章节向量贴近查询 → 词面 miss 被顶进 top3
 *   ④ 多实例隔离：theater 式 Object.create 实例的向量挂接互不污染
 * mock 策略：直接向 LPEmbedding._mem 注入合成向量 + 临时替换 embedQuery
 *   （仅测试内 monkey-patch，不落任何产品代码）
 * 用法: node ai_modules/eval/hybrid_framework_test.js
 * ============================================================
 */
'use strict';
globalThis.window = globalThis;
require('../lp-voice-engine.js');
require('../lp-teachboard.js');     // LPRag v3
require('../lp-semantic.js');
require('../lp-embedding.js');      // LPEmbedding

const fs = require('fs');
const path = require('path');
const LPRag = globalThis.LPRag;
const LPEmbedding = globalThis.LPEmbedding;
const LPSemantic = globalThis.LPSemantic;

let pass = 0, total = 0;
const ok = (cond, name) => { total++; if (cond) { pass++; console.log('  ✓ PASS ' + name); } else console.log('  ✗ FAIL ' + name); return cond; };

const bookPath = path.join(__dirname, '..', '..', 'books', '人性的弱点.json');
const evalPath = path.join(__dirname, 'RAG_EVALSET.json');
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const evalset = JSON.parse(fs.readFileSync(evalPath, 'utf8')).cases;

// 语料（与 LivingPage buildCorpusFromBook / rag_eval corpusV1 同构）
const isNoise = p => (p.chapter || '').indexOf('版权') === 0 || (p.section || '').indexOf('版权') === 0;
LPSemantic.reset(); LPSemantic.enrich(book);
const corpus = (book.pages || []).filter(p => (p.text || '').trim() && !isNoise(p)).map(p => ({
    id: 'p' + p.no,
    source: ((p.chapter || p.section || '正文') + ' · 第' + p.no + '页'),
    text: p.text.trim().slice(0, 400),
    keywords: p.keywords || []
}));
const byNo = {}; (book.pages || []).forEach(p => { byNo[p.no] = p; });
const pageVecKey = c => {
    const p = byNo[parseInt(String(c.id).slice(1), 10)];
    return p ? LPEmbedding.hash(LPEmbedding.pageSearchText(p)) : null;
};

(async () => {
    LPRag.setCorpus(corpus);

    /* ==================== 1. 降级链 ==================== */
    console.log('\n===== 1. 降级链（永远有词面结果） =====');
    let r = await LPRag.searchHybrid('怎么夸人', 2);
    ok(r.mode === 'lexical' && r.reason === 'not_attached', 'T1a 未挂接 → lexical/not_attached');
    ok(r.results.length > 0 && r.results[0].source.includes(' · 第'), 'T1b 词面结果完整（' + (r.results[0] || {}).source + '）');

    LPRag.setVectorKeys(pageVecKey);   // 挂接了键，但 _mem 空 → 覆盖率 0
    r = await LPRag.searchHybrid('怎么夸人', 2);
    ok(r.mode === 'lexical' && r.results.length > 0, 'T1c 挂接但无向量缓存 → lexical 兜底');
    ok(LPRag.vectorCoverage() === 0, 'T1d 覆盖率=0 正确上报');

    /* ==================== 2. 融合数学 ==================== */
    console.log('\n===== 2. 融合数学（minmax 归一 + α/β 加权） =====');
    // ★ 钉死测试配置（α/β/mode）：融合数学断言与团队默认调参解耦，测完还原
    const savedHybrid = Object.assign({}, LPRag.hybrid);
    LPRag.hybrid.alpha = 0.4; LPRag.hybrid.beta = 0.6; LPRag.hybrid.mode = 'page'; LPRag.hybrid.minCoverage = 0.3;
    // 合成 2 维向量：查询 (1,0)；金标准页 (0.99,0.02) 其余全量 (0,1)
    const goldNo = 208;   // 任选一页作"语义金标准"
    corpus.forEach(c => {
        const k = pageVecKey(c);
        const gold = parseInt(String(c.id).slice(1), 10) === goldNo;
        LPEmbedding._mem.set(k, Float32Array.from(gold ? [0.99, 0.02] : [0, 1]));
    });
    LPRag.setVectorKeys(pageVecKey);
    ok(LPRag.vectorCoverage() > 0 && LPRag.hasVectors(), 'T2a 覆盖率 ' + (LPRag.vectorCoverage() * 100).toFixed(1) + '% ≥ 30% 门槛（hasVectors=true）');
    const origEmbed = LPEmbedding.embedQuery;
    LPEmbedding.embedQuery = async () => Float32Array.from([1, 0]);   // mock：查询向量
    r = await LPRag.searchHybrid('怎么夸人夸到心里去', 3);
    ok(r.mode === 'hybrid', 'T2b 混合模式生效（coverage=' + r.coverage + '）');
    ok(r.results[0].cosScore > 0.98 && r.results[0].lexScore >= 0, 'T2c 余弦信号生效（top1 cos=' + r.results[0].cosScore + '）');
    ok(typeof r.results[0].hybrid === 'number' && r.results.every(x => x.hybrid >= x.lexScore * 0 - 1), 'T2d 融合分字段存在');
    // 手工核对一条融合分：hybrid = 0.4*nLex + 0.6*nCos（用返回的 lex/cos 与全量 minmax 重算）
    const full = LPRag._lastFull;
    const lexS = full.map(s => s.score);
    const cosS = full.map(s => { const k = LPRag._vecKeys[s._i]; const v = k ? LPEmbedding._mem.get(k) : null; return v ? LPEmbedding.cosine([1, 0], v) : 0; });
    const mm = a => { const mn = Math.min(...a), mx = Math.max(...a); const d = mx - mn; return a.map(v => d < 1e-9 ? 0 : (v - mn) / d); };
    const nL = mm(lexS), nC = mm(cosS);
    const expect = full.map((s, i) => LPRag.hybrid.alpha * nL[i] + LPRag.hybrid.beta * nC[i]);
    const got = r.results.map(x => x.hybrid);
    const topExpect = Math.max(...expect);
    ok(Math.abs(got[0] - topExpect) < 1e-6, 'T2e 融合分 = α·minmax(lex) + β·minmax(cos) 精确成立（' + got[0].toFixed(6) + '）');

    /* ==================== 3. 召回提升（语义信号救词面 miss） ==================== */
    console.log('\n===== 3. 召回提升（mock 语义信号顶回金标准章节） =====');
    // 选词面 miss 的评估题；把金标准章节的页全部注入贴近查询的向量
    const hitOf = (cs, res) => res.some(h => h.source.startsWith(cs.chapter) || (cs.alt || []).some(a => h.source.startsWith(a)));
    const miss = evalset.filter(cs => !hitOf(cs, LPRag.search(cs.q, 3).results));
    ok(miss.length > 0, 'T3a 找到词面 miss 样本 ' + miss.length + ' 个（用于验证向量救回）');
    const case1 = miss[0];
    // 清空并重建 mock 向量：金标准章节页 = (1,0.05)，其余 = (-1,1)
    LPEmbedding._mem.clear();
    corpus.forEach(c => {
        const p = byNo[parseInt(String(c.id).slice(1), 10)];
        const isGold = p && (p.chapter || '').startsWith(case1.chapter);
        LPEmbedding._mem.set(pageVecKey(c), Float32Array.from(isGold ? [1, 0.05] : [-1, 1]));
    });
    LPRag.setVectorKeys(pageVecKey);
    LPEmbedding.embedQuery = async () => Float32Array.from([1, 0]);
    const rLex = LPRag.search(case1.q, 3);
    const rHyb = await LPRag.searchHybrid(case1.q, 3);
    const hitLex = hitOf(case1, rLex.results);
    const hitHyb = hitOf(case1, rHyb.results);
    ok(!hitLex && hitHyb, 'T3b 「' + case1.q + '」词面 miss → 混合命中「' + case1.chapter + '」（top1=' + rHyb.results[0].source.split(' · ')[0] + '）');

    // 反向保护：无语义差（全同向量）时，排序退化为词面序（β 项 minmax 全 0）
    LPEmbedding._mem.clear();
    corpus.forEach(c => LPEmbedding._mem.set(pageVecKey(c), Float32Array.from([1, 0])));
    LPRag.setVectorKeys(pageVecKey);
    const rFlat = await LPRag.searchHybrid(case1.q, 3);
    const sameOrder = rFlat.results.every((h, i) => h.source === LPRag.search(case1.q, 3).results[i].source);
    ok(rFlat.mode === 'hybrid' && sameOrder, 'T3c 向量无区分度 → 排序退回词面序（不劣化）');

    /* ==================== 4. 多实例隔离（theater 模式） ==================== */
    console.log('\n===== 4. 多实例隔离 =====');
    const ragB = Object.create(LPRag);
    ragB.setCorpus([{ id: 'p1', source: 'X章 · 第1页', text: '完全不同的语料内容测试' }]);
    const nB = ragB.setVectorKeys(() => null);
    ok(ragB.corpus.length === 1 && nB === 0 && ragB.vectorCoverage() === 0, 'T4a 子实例语料/挂接独立');
    ok(LPRag.hasVectors(), 'T4b 主实例挂接不受子实例 setCorpus 影响（setCorpus 只清自身）');

    // 还原 monkey-patch 与钉死的测试配置
    LPEmbedding.embedQuery = origEmbed;
    LPEmbedding._mem.clear();
    Object.assign(LPRag.hybrid, savedHybrid);

    console.log('\n===== 结果：' + pass + '/' + total + ' =====');
    process.exit(pass === total ? 0 : 1);
})().catch(e => { console.error('框架测试异常:', e); process.exit(1); });
