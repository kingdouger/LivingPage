#!/usr/bin/env node
/**
 * ============================================================
 * M3.1 Embedding 框架自测（无需真实 Key）(embed_framework_test.js)
 * ============================================================
 * 验证：hash 一致性 / 余弦 / 批量+缓存 / .vec.json 往返 / 代理路由
 *       （无Key 503 + 优雅降级 / 假Key 探测 + 上游转发 / 静态白名单不受影响）
 * 用法: node ai_modules/eval/embed_framework_test.js
 * ============================================================
 */
'use strict';
globalThis.window = globalThis;
require('../lp-semantic.js');
require('../lp-embedding.js');

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const LPEmbedding = globalThis.LPEmbedding;

let pass = 0, total = 0;
const ok = (cond, name) => { total++; if (cond) { pass++; console.log('  ✓ PASS ' + name); } else console.log('  ✗ FAIL ' + name); return cond; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {

/* ==================== 1. hash 一致性 ==================== */
console.log('\n===== 1. hash 缓存键 =====');
const h1 = LPEmbedding.hash('怎么批评人不招人恨'), h2 = LPEmbedding.hash('怎么批评人不招人恨'), h3 = LPEmbedding.hash('另一个问题');
ok(h1 === h2, 'T1a hash 确定性（同文本同键）');
ok(h1 !== h3, 'T1b hash 区分度（不同文本不同键）');
ok(/^[0-9a-f]{8}-\d+$/.test(h1), 'T1c 键格式 fnv1a-32+长度: ' + h1);

/* ==================== 2. 余弦 ==================== */
console.log('\n===== 2. 余弦相似度 =====');
ok(LPEmbedding.cosine([1, 0], [0, 1]) === 0, 'T2a 正交=0');
ok(Math.abs(LPEmbedding.cosine([1, 2, 3], [1, 2, 3]) - 1) < 1e-9, 'T2b 同向量=1');
ok(LPEmbedding.cosine([1, 0], [1, 1]) - Math.SQRT1_2 < 1e-9, 'T2c 45°=√½');

/* ==================== 3. 批量 + 内存缓存（mock 传输层） ==================== */
console.log('\n===== 3. 批量嵌入 + 缓存（mock） =====');
let callCount = 0;
const realCall = LPEmbedding._call;
LPEmbedding._call = async (input) => {
    callCount++;
    // 确定性伪向量：由首字符生成的 8 维
    return input.map(t => { const v = new Float32Array(8); for (let i = 0; i < 8; i++) v[i] = ((t.charCodeAt(0) + i) % 7) - 3; return v; });
};
LPEmbedding._avail = true; // mock 可用
const five = ['甲一', '甲二', '甲三', '甲四', '甲五'];
const v5 = await LPEmbedding.embedTexts(five);
ok(v5.length === 5 && v5.every(v => v instanceof Float32Array), 'T3a 5条全部返回向量');
ok(callCount === 1, 'T3b 批量合并（batch=16，5条→1次调用）');
const again = await LPEmbedding.embedTexts(five);
ok(callCount === 1 && again[0] === v5[0], 'T3c 内存缓存命中（二次调用零请求，同引用）');
// 缓存部分命中 → 只嵌缺失
await LPEmbedding.embedTexts(['甲一', '新文本']);
ok(callCount === 2, 'T3d 增量嵌入（部分命中只补缺失）');
LPEmbedding._call = realCall;

/* ==================== 4. .vec.json 往返 + 无Key增量warmup ==================== */
console.log('\n===== 4. .vec.json 文件缓存 =====');
const tmpVec = path.join(__dirname, 'tmp_test.vec.json');
fs.writeFileSync(tmpVec, JSON.stringify({ version: 1, model: 'doubao-embedding', dim: 4, count: 2, vecs: { 'deadbeef-6': [0.1, 0.2, 0.3, 0.4], 'cafebabe-8': [0.5, 0.5, 0.5, 0.5] } }));
const mem2 = LPEmbedding._mem; LPEmbedding._mem = new Map(); // 清内存验证文件载入
const meta = await LPEmbedding.loadVecFile(tmpVec);
ok(!!meta && meta.count === 2 && meta.dim === 4, 'T4a loadVecFile 载入元信息 ' + JSON.stringify(meta));
ok(LPEmbedding._mem.get('deadbeef-6') instanceof Float32Array, 'T4b 向量入内存缓存');
ok(Math.abs(LPEmbedding.cosine(LPEmbedding._mem.get('deadbeef-6'), LPEmbedding._mem.get('cafebabe-8')) - 0.9129) < 0.001, 'T4c 载入后余弦可用');
LPEmbedding._mem = mem2;

// warmup 全缓存路径：真书语料 → 预造假向量文件 → warmup 不触网
const bookPath = path.join(__dirname, '..', '..', 'books', '人性的弱点.json');
const vecPath = bookPath.replace(/\.json$/, '') + '.vec.json';
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const corpus = LPEmbedding.buildCorpus(book);
const fakeAll = {}; corpus.forEach(d => { fakeAll[LPEmbedding.hash(d.search)] = [0.1, 0.2]; });
fs.writeFileSync(vecPath, JSON.stringify({ version: 1, model: 'doubao-embedding', dim: 2, count: corpus.length, vecs: fakeAll }));
let touchedNet = false;
LPEmbedding._call = async () => { touchedNet = true; return [new Float32Array([0, 0])]; };
try {
    await LPEmbedding.warmupBook(bookPath);
    ok(!touchedNet, 'T4d 增量warmup全命中→零网络请求（语料' + corpus.length + '页）');
} catch (e) { ok(false, 'T4d warmup 异常: ' + e.message); }
LPEmbedding._call = realCall;
fs.unlinkSync(tmpVec); fs.unlinkSync(vecPath); // 清理临时产物

/* ==================== 5. 代理路由实测（拉起真进程） ==================== */
console.log('\n===== 5. 代理路由（真实进程） =====');
const ROOT = path.join(__dirname, '..', '..');
async function startProxy(args) {
    const p = spawn(process.execPath, ['doubao_proxy_server.js'].concat(args), { cwd: ROOT, stdio: 'pipe' });
    // 等 /health 就绪
    for (let i = 0; i < 40; i++) {
        await sleep(250);
        try { const r = await fetch('http://127.0.0.1:' + args[args.indexOf('--port') + 1] + '/health'); if (r.ok) return p; } catch (e) {}
        if (p.exitCode !== null) break;
    }
    return p;
}
const j = async (r) => r.json().catch(() => ({}));

// 5A 无 embedding key（dummy 语音key占位，验证启动兼容）
let proxy = await startProxy(['--api-key', 'dummy-voice-key', '--port', '18090']);
let r = await fetch('http://127.0.0.1:18090/api/embeddings');
let body = await j(r);
ok(r.status === 200 && body.ok === false && body.error === 'no_embedding_key', 'T5a 无Key GET 探测 → {ok:false, no_embedding_key}');
r = await fetch('http://127.0.0.1:18090/api/embeddings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: ['测试'] }) });
body = await j(r);
ok(r.status === 503 && body.ok === false, 'T5b 无Key POST → 503');
r = await fetch('http://127.0.0.1:18090/api/embeddings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: 'not_array' }) });
ok(r.status === 400, 'T5c 非法入参 → 400（参数校验）');
// 客户端降级路径
const E2 = globalThis.LPEmbedding;
E2._avail = null; E2.baseUrl = 'http://127.0.0.1:18090';
ok((await E2.probe()) === false, 'T5d probe() 感知不可用 → false');
let threw = null;
try { await E2.embedTexts(['降级测试']); } catch (e) { threw = e; }
ok(threw && threw.code === 'no_key', 'T5e embedTexts 抛 no_key → 宿主可降级词面检索');
// 静态服务不受影响
r = await fetch('http://127.0.0.1:18090/books/' + encodeURIComponent('人性的弱点.json'));
ok(r.status === 200, 'T5f 静态白名单不受影响（books/*.json 200）');
proxy.kill();

// 5B 假 embedding key（验证转发链路与上游鉴权响应；不上真向量）
proxy = await startProxy(['--embedding-key', 'fake-ark-key-000000', '--port', '18091']);
r = await fetch('http://127.0.0.1:18091/api/embeddings');
body = await j(r);
ok(r.status === 200 && body.ok === true && body.model === 'doubao-embedding', 'T5g 有Key GET 探测 → {ok:true, model}');
try {
    r = await fetch('http://127.0.0.1:18091/api/embeddings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: ['测'] }) });
    body = await j(r);
    ok([401, 403].includes(r.status) || body.error === 'upstream_' + r.status || String(body.error).startsWith('upstream'), 'T5h 假Key POST → 方舟上游拒绝已透传（status=' + r.status + ', error=' + body.error + '）——Key到位后同链路即通');
} catch (e) { console.log('  ➖ SKIP T5h 外网不可达，跳过上游透传断言'); }
proxy.kill();

console.log('\n===== 结果: ' + pass + '/' + total + ' 通过 =====');
process.exit(pass === total ? 0 : 1);

})().catch(e => { console.error('[测试崩溃]', e); process.exit(1); });
