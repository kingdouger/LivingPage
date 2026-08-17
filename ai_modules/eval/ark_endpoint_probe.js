#!/usr/bin/env node
/**
 * ============================================================
 * 方舟端点/模型一键探针 (ark_endpoint_probe.js)
 * ============================================================
 * 背景：该账号 Key 鉴权通过但所有通用模型名 404 —— 需在方舟控制台
 * 「在线推理 → 创建推理接入点」（或开通模型调用权限）后拿到 ep-xxx。
 * 用法：
 *   1) 环境变量给 Key（勿写入代码）：
 *      set ARK_EMBEDDING_KEY=ark-xxxx  (Git Bash: export ARK_EMBEDDING_KEY=ark-xxxx)
 *   2) node ai_modules/eval/ark_endpoint_probe.js [候选模型/接入点 ...]
 *      不传参则试内置候选清单
 * 输出：每个候选的 可用/不可用 + 可用者的完整启动命令行
 * ============================================================
 */
'use strict';
const https = require('https');

const KEY = process.env.ARK_EMBEDDING_KEY || process.env.ARK_API_KEY;
if (!KEY) { console.error('请先设置环境变量 ARK_EMBEDDING_KEY'); process.exit(2); }

const CANDIDATES_EMBED = process.argv.slice(2).length ? process.argv.slice(2) : [
    // ★ 2026-08-17 实测本账号唯一可用：doubao-embedding-vision-251215（2048维，走 multimodal 端点）
    'doubao-embedding-vision-251215', 'doubao-embedding', 'doubao-embedding-large'
];
const CANDIDATES_CHAT = process.argv.slice(2).length ? process.argv.slice(2) : [
    'doubao-pro-32k', 'doubao-lite-32k', 'doubao-1-5-pro-32k-250115', 'doubao-seed-1-6-250615'
];

function call(path, body) {
    return new Promise(resolve => {
        const data = JSON.stringify(body);
        const req = https.request({
            hostname: 'ark.cn-beijing.volces.com', path, method: 'POST',
            headers: { 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
            timeout: 20000
        }, res => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 160) }));
        });
        req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
        req.on('error', e => resolve({ status: 0, body: e.message }));
        req.end(data);
    });
}

(async () => {
    console.log('== Embedding 候选 ==');
    let embedOK = null;
    for (const m of CANDIDATES_EMBED) {
        const r = await call('/api/v3/embeddings', { model: m, input: ['探针'] });
        const ok = r.status === 200;
        if (ok) embedOK = m;
        console.log(` ${ok ? '✅' : '✗'} ${m} → ${r.status} ${ok ? 'OK' : r.body.replace(/\s+/g, ' ').slice(0, 90)}`);
    }
    console.log('\n== Chat 候选 ==');
    let chatOK = null;
    for (const m of CANDIDATES_CHAT) {
        const r = await call('/api/v3/chat/completions', { model: m, messages: [{ role: 'user', content: '回复OK' }], max_tokens: 8 });
        const ok = r.status === 200;
        if (ok) chatOK = m;
        console.log(` ${ok ? '✅' : '✗'} ${m} → ${r.status} ${ok ? 'OK' : r.body.replace(/\s+/g, ' ').slice(0, 90)}`);
    }
    console.log('\n== 结论 ==');
    if (!embedOK && !chatOK) {
        console.log('全部不可用：请在火山方舟控制台 → 在线推理 → 创建推理接入点');
        console.log('（Embedding 选 doubao-embedding 系；Chat 选 doubao-pro 系），把 ep-xxx 传给本脚本再验：');
        console.log('  node ai_modules/eval/ark_endpoint_probe.js ep-xxxxxx');
    } else {
        console.log('可用配置 → 代理启动命令：');
        if (embedOK) console.log(`  --embedding-model ${embedOK}`);
        if (chatOK) console.log(`  --chat-model ${chatOK}`);
        console.log('  node doubao_proxy_server.js --api-key <语音Key> --embedding-key $ARK_EMBEDDING_KEY --embedding-model ... --chat-model ...');
    }
})();
