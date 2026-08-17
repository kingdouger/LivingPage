#!/usr/bin/env node
/**
 * ============================================================
 * M3.1 混合检索真实跑分 (hybrid_eval.js)
 * ============================================================
 * 前置：① 代理已带 --embedding-key 且模型可用
 *       ② 已预热：node ai_modules/lp-embedding.js books/人性的弱点.json --base <代理>
 * 用法：node ai_modules/eval/hybrid_eval.js [--base http://127.0.0.1:8092] [--sweep]
 * 输出：词面基线 vs 混合检索 的 hit@3 / MRR；--sweep 附 α 扫描表
 * 验收：hit@3 ≥ 85% 且 MRR ≥ 词面基线 0.672
 * ============================================================
 */
'use strict';
globalThis.window = globalThis;
require('../lp-voice-engine.js');
require('../lp-teachboard.js');
require('../lp-semantic.js');
require('../lp-embedding.js');

const fs = require('fs');
const path = require('path');
const LPRag = globalThis.LPRag;
const LPEmbedding = globalThis.LPEmbedding;
const LPSemantic = globalThis.LPSemantic;

const args = process.argv.slice(2);
const argOf = n => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : null; };
LPEmbedding.baseUrl = argOf('--base') || 'http://127.0.0.1:8092';
const SWEEP = args.includes('--sweep');

const bookPath = path.join(__dirname, '..', '..', 'books', '人性的弱点.json');
const vecPath = bookPath.replace(/\.json$/, '.vec.json');
const evalset = JSON.parse(fs.readFileSync(path.join(__dirname, 'RAG_EVALSET.json'), 'utf8')).cases;
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));

const isNoise = p => (p.chapter || '').indexOf('版权') === 0 || (p.section || '').indexOf('版权') === 0;
LPSemantic.reset(); LPSemantic.enrich(book);
const corpus = (book.pages || []).filter(p => (p.text || '').trim() && !isNoise(p)).map(p => ({
    id: 'p' + p.no,
    source: ((p.chapter || p.section || '正文') + ' · 第' + p.no + '页'),
    text: p.text.trim().slice(0, 400),
    keywords: p.keywords || []
}));
const byNo = {}; (book.pages || []).forEach(p => { byNo[p.no] = p; });
const keyOf = c => {
    const p = byNo[parseInt(String(c.id).slice(1), 10)];
    return p ? LPEmbedding.hash(LPEmbedding.pageSearchText(p)) : null;
};

const hitOf = (cs, res) => res.some(h => h.source.startsWith(cs.chapter) || (cs.alt || []).some(a => h.source.startsWith(a)));
const rankOf = (cs, res) => {
    for (let i = 0; i < res.length; i++) {
        if (res[i].source.startsWith(cs.chapter) || (cs.alt || []).some(a => res[i].source.startsWith(a))) return 1 / (i + 1);
    }
    return 0;
};

async function runEval(mode) {
    let hit = 0, mrr = 0;
    const misses = [];
    for (const cs of evalset) {
        const res = mode === 'lex' ? LPRag.search(cs.q, 3).results : (await LPRag.searchHybrid(cs.q, 3)).results;
        const h = hitOf(cs, res); const r = rankOf(cs, res);
        if (h) hit++; else misses.push(cs.q);
        mrr += r;
    }
    return { hit: (hit / evalset.length * 100).toFixed(1), mrr: (mrr / evalset.length).toFixed(3), misses };
}

(async () => {
    // 服务与向量文件检查
    if (!(await LPEmbedding.probe())) {
        console.error('✗ embedding 服务不可用（' + LPEmbedding.baseUrl + '）——检查代理 --embedding-key 与 --embedding-model');
        process.exit(2);
    }
    console.log('✓ embedding 服务可用 · model=' + LPEmbedding.model);
    const meta = await LPEmbedding.loadVecFile(vecPath);
    LPRag.setCorpus(corpus);
    const attached = LPRag.setVectorKeys(keyOf);
    console.log(attached ? `✓ 向量挂接 ${attached}/${corpus.length} 页（覆盖率 ${(LPRag.vectorCoverage() * 100).toFixed(0)}%）` : '✗ 向量缓存未命中（先预热）');
    if (!attached) process.exit(2);

    const base = await runEval('lex');
    console.log(`\n词面基线（M2.2） : hit@3 ${base.hit}%  MRR ${base.mrr}`);
    const hyb = await runEval('hyb');
    console.log(`混合检索(α=${LPRag.hybrid.alpha}) : hit@3 ${hyb.hit}%  MRR ${hyb.mrr}  → ${parseFloat(hyb.hit) >= 85 ? '✅ 达标(≥85%)' : '❌ 未达标'}`);
    if (hyb.misses.length) console.log('  仍 miss：' + hyb.misses.join(' / '));

    if (SWEEP) {
        console.log('\nα 扫描（词面权重）:');
        for (const a of [0.25, 0.3, 0.35, 0.4, 0.45, 0.5]) {
            LPRag.hybrid.alpha = a; LPRag.hybrid.beta = +(1 - a).toFixed(2);
            const r = await runEval('hyb');
            console.log(`  α=${a.toFixed(2)} β=${LPRag.hybrid.beta} → hit@3 ${r.hit}%  MRR ${r.mrr}`);
        }
        LPRag.hybrid.alpha = 0.4; LPRag.hybrid.beta = 0.6;   // 还原默认
    }
})().catch(e => { console.error('跑分异常:', e.message); process.exit(1); });
