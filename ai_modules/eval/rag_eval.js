#!/usr/bin/env node
/**
 * ============================================================
 * M2.5 RAG 检索评估跑分脚本 (rag_eval.js)
 * ============================================================
 * 用法: node ai_modules/eval/rag_eval.js [书json路径]
 * 输出: v1基线 与 v2语义增强 两种语料下的 hit@3 / MRR 对比
 *
 * 语料构造与 LivingPage.html 的 buildCorpusFromBook 保持同构：
 *   v1: { id, source, text }                      —— 纯正文400字
 *   v2: { id, source, text, search, keywords }    —— 检索面加摘要+关键词，关键词命中加分
 * 命中判定: 结果 source 以 expected.chapter 开头（章节级，容忍页码漂移）
 * ============================================================
 */
'use strict';
const fs = require('fs');
const path = require('path');

// 浏览器模块桥接：lp-* 挂在 window → Node 用 globalThis 顶替
globalThis.window = globalThis;
require('../lp-voice-engine.js');   // LPTeachBoard 依赖其 LPVoiceSettings/LPToast
require('../lp-teachboard.js');     // LPRag
require('../lp-semantic.js');       // LPSemantic

const LPRag = globalThis.LPRag;
const LPSemantic = globalThis.LPSemantic;

const bookPath = process.argv[2] || path.join(__dirname, '..', '..', 'books', '人性的弱点.json');
const evalPath = path.join(__dirname, 'RAG_EVALSET.json');

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const evalset = JSON.parse(fs.readFileSync(evalPath, 'utf8')).cases;

/* ---------- 语料构造（与 LivingPage 同构；剔除版权/目录页噪声：chapter 或 section） ---------- */
const isNoise = (p) => (p.chapter || '').indexOf('版权') === 0 || (p.section || '').indexOf('版权') === 0;
function corpusV1(b) {
    // M2.2 生产配置（评估定稿）：单切片前400字（双切片实测-8.8pt被否决：总结章b切片是噪声放大器）
    // + keywords 字段（仅供 PRF 低置信二轮反馈，不进一轮打分面）
    LPSemantic.reset();
    LPSemantic.enrich(b);
    return (b.pages || []).filter(p => (p.text || '').trim() && !isNoise(p)).map(p => ({
        id: 'p' + p.no,
        source: ((p.chapter || p.section || '正文') + ' · 第' + p.no + '页'),
        text: p.text.trim().slice(0, 400),
        keywords: p.keywords || []
    }));
}
function corpusV2(b) {
    LPSemantic.reset();
    LPSemantic.enrich(b);
    return (b.pages || []).filter(p => (p.text || '').trim() && !isNoise(p)).map(p => {
        const extra = [];
        if (p.summary) extra.push(p.summary);
        if (p.keywords && p.keywords.length) extra.push(p.keywords.join('，'));
        return {
            id: 'p' + p.no,
            source: ((p.chapter || p.section || '正文') + ' · 第' + p.no + '页'),
            text: p.text.trim().slice(0, 400),                                  // 展示用
            search: (extra.join('\n') + '\n' + p.text).slice(0, 700),           // 检索用
            keywords: p.keywords || []
        };
    });
}

/* ---------- 跑分 ---------- */
function run(label) {
    let hit3 = 0, rrSum = 0;
    const misses = [];
    evalset.forEach((c, i) => {
        const { results } = LPRag.search(c.q, 3);
        const accept = [c.chapter].concat(c.alt || []);
        let rank = -1;
        for (let k = 0; k < results.length; k++) {
            const src = results[k].source || '';
            if (accept.some(a => src.startsWith(a))) { rank = k + 1; break; }
        }
        if (rank > 0) { hit3++; rrSum += 1 / rank; }
        else misses.push('#' + (i + 1) + ' ' + c.q + ' → ' + (results[0] ? results[0].source : '(无结果)'));
    });
    const n = evalset.length;
    console.log('\n===== ' + label + ' =====');
    console.log('hit@3: ' + hit3 + '/' + n + ' = ' + (hit3 / n * 100).toFixed(1) + '%   MRR: ' + (rrSum / n).toFixed(3));
    if (misses.length) {
        console.log('未命中(' + misses.length + '):');
        misses.forEach(m => console.log('  ✗ ' + m));
    }
    return { hit3: hit3 / n, mrr: rrSum / n };
}

const b1 = JSON.parse(fs.readFileSync(bookPath, 'utf8')); // 深拷贝隔离：v1 用干净书
LPRag.setCorpus(corpusV1(b1));
const r1 = run('v1 基线（正文 2-gram IDF）');

const b2 = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
LPRag.setCorpus(corpusV2(b2));
const r2 = run('v2 语义增强（+摘要/关键词检索面 + 关键词加分）');

console.log('\n===== 对比 =====');
console.log('hit@3: ' + (r1.hit3 * 100).toFixed(1) + '% → ' + (r2.hit3 * 100).toFixed(1) + '%  (' + (((r2.hit3 - r1.hit3) * 100)).toFixed(1) + 'pt)');
console.log('MRR:  ' + r1.mrr.toFixed(3) + ' → ' + r2.mrr.toFixed(3) + '  (' + ((r2.mrr - r1.mrr)).toFixed(3) + ')');
console.log(r2.hit3 > r1.hit3 ? '✅ v2 优于基线' : (r2.hit3 === r1.hit3 ? '➖ 持平' : '⚠️ v2 未见提升，需调参'));
