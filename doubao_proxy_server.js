/**
 * ============================================================
 * 豆包端到端实时语音大模型3.0-全双工（Seeduplex）本地代理
 * ============================================================
 * URL: wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue
 * 鉴权: X-Api-Key（语音控制台创建，非方舟API Key）
 * 协议: OpenAI Realtime API 兼容的JSON文本帧
 *
 * 启动: node doubao_proxy_server.js --api-key <语音控制台Key>
 * ============================================================
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function getArg(name, envName) {
    const argv = process.argv;
    for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === `--${name}`) return argv[i + 1];
    }
    return process.env[envName] || '';
}

const API_KEY = getArg('api-key', 'DOUBAO_VOICE_KEY');
const PORT     = parseInt(getArg('port', 'PORT') || '8090', 10);
const WS_TOKEN = getArg('token', 'DOUBAO_VOICE_TOKEN') || 'livingpage-demo'; // WS 握手 token，防局域网未授权消费
const UPSTREAM_URL = 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';

// ★ M3.1 方舟 Embedding 转发（与语音 Key 分离；无 Key 时路由返回 503，前端优雅降级词面检索）
const EMBED_KEY   = getArg('embedding-key', 'ARK_EMBEDDING_KEY') || getArg('ark-key', 'ARK_API_KEY');
const EMBED_MODEL = getArg('embedding-model', 'ARK_EMBEDDING_MODEL') || 'doubao-embedding';
// vision 系模型走多模态端点（单请求单文本，代理内部并发逐条嵌），文本系走标准端点
const EMBED_IS_MM = EMBED_MODEL.includes('vision');
const EMBED_UPSTREAM = EMBED_IS_MM
    ? 'https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal'
    : 'https://ark.cn-beijing.volces.com/api/v3/embeddings';

// ★ M3.5 方舟 Chat 转发（与 Embedding 同一 Ark Key；model 可为通用名或接入点 ep-xxx）
const ARK_KEY       = EMBED_KEY;   // 同一把 Key：chat / embeddings 同账号鉴权
const CHAT_MODEL    = getArg('chat-model', 'ARK_CHAT_MODEL') || 'doubao-pro-32k';
const CHAT_UPSTREAM = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';

if (!API_KEY && !EMBED_KEY) {
    console.error('\n[错误] 缺少语音 Key 与 Embedding Key（至少提供一个）！');
    console.error('  语音Key创建: https://console.volcengine.com/speech/new/setting/apikeys');
    console.error('  启动: node doubao_proxy_server.js --api-key <语音Key>');
    console.error('        node doubao_proxy_server.js --embedding-key <方舟Key>\n');
    process.exit(1);
}
if (!API_KEY) console.warn('[警告] 未配置语音 Key（--api-key）：WS 语音转发不可用，仅静态服务 + Embedding 路由');
if (!EMBED_KEY) console.warn('[警告] 未配置 Embedding Key（--embedding-key）：/api/embeddings 将返回 503 no_embedding_key');

let WebSocket;
try { WebSocket = require('ws'); }
catch (e) { console.error('\n[错误] 缺少 ws 依赖: npm install ws\n'); process.exit(1); }

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js':   'application/javascript; charset=utf-8',
    '.css':  'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png':  'image/png',
    '.jpg':  'image/jpeg',
    '.svg':  'image/svg+xml',
    '.ico':  'image/x-icon',
    '.obj':  'application/octet-stream',
    '.mtl':  'application/octet-stream',
};

// 静态服务白名单：根目录仅放行 .html 交付物；资源目录放行资源扩展名（含 ai_modules 模块 js）。
// 禁止下载根目录 .js 源码 / node_modules / .workbuddy / 临时脚本 / 文档，避免泄露密钥与内部资产。
const RESOURCE_PREFIXES = ['/books/', '/models/', '/generated-images/', '/ai_modules/'];
const RESOURCE_EXTS = new Set(['.json', '.obj', '.mtl', '.glb', '.gltf', '.jpg', '.jpeg', '.png', '.svg', '.ico', '.css', '.js']);

/* ==================== M3.1 方舟 Embedding 转发 ====================
 * GET  /api/embeddings           → 可用性探测 {ok, model} / {ok:false, error:'no_embedding_key'}
 * POST /api/embeddings           → 转发方舟 v3 embeddings API
 *      body: { input: [文本≤32条], text_type?: 'query'|'document' }  （model 由服务端锁定，防滥用）
 *      resp: { ok:true, data:[{index, embedding:[...]}], model, usage } / { ok:false, error }
 */
/* ==================== M3.5 方舟 Chat 转发 ====================
 * GET  /api/chat   → 可用性探测 {ok:true, model} / {ok:false, error:'no_ark_key'}
 * POST /api/chat   → 转发方舟 v3 chat/completions
 *      body: { messages: [{role, content}...]≤24条, temperature?, max_tokens?≤512 }
 *      resp: { ok:true, content, model, usage } / { ok:false, error }
 */
function handleChat(req, res) {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method === 'GET' || req.method === 'HEAD') {
        json(200, ARK_KEY ? { ok: true, model: CHAT_MODEL } : { ok: false, error: 'no_ark_key' });
        return;
    }
    if (req.method !== 'POST') { json(405, { ok: false, error: 'method_not_allowed' }); return; }

    let body = '';
    req.on('data', c => {
        body += c;
        if (body.length > 256 * 1024) { req.destroy(); json(413, { ok: false, error: 'payload_too_large' }); }
    });
    req.on('error', () => {});
    req.on('end', () => {
        let payload;
        try { payload = JSON.parse(body || '{}'); } catch (e) { return json(400, { ok: false, error: 'bad_json' }); }
        const messages = payload.messages;
        if (!Array.isArray(messages) || !messages.length || messages.length > 24 ||
            !messages.every(m => m && typeof m.role === 'string' && typeof m.content === 'string' && m.content.trim())) {
            return json(400, { ok: false, error: 'bad_messages(需role/content对象数组,1-24条)' });
        }
        if (!ARK_KEY) { json(503, { ok: false, error: 'no_ark_key' }); return; }
        const upBody = JSON.stringify({
            model: CHAT_MODEL,
            messages: messages.map(m => ({ role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'), content: String(m.content).slice(0, 8000) })),
            temperature: typeof payload.temperature === 'number' ? Math.max(0, Math.min(2, payload.temperature)) : 0.7,
            max_tokens: typeof payload.max_tokens === 'number' ? Math.max(1, Math.min(512, payload.max_tokens)) : 256
        });
        const up = https.request(CHAT_UPSTREAM, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + ARK_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(upBody) },
            timeout: 60000
        }, (ur) => {
            let ub = '';
            ur.on('data', c => ub += c);
            ur.on('end', () => {
                try {
                    const j = JSON.parse(ub);
                    const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
                    if (ur.statusCode === 200 && typeof content === 'string') {
                        json(200, { ok: true, content, model: j.model || CHAT_MODEL, usage: j.usage });
                        console.log(`[chat] ${messages.length}条消息 → ${content.length}字 (model=${CHAT_MODEL})`);
                    } else {
                        const msg = (j.error && j.error.message) || ub.slice(0, 200);
                        json(ur.statusCode === 401 || ur.statusCode === 403 ? ur.statusCode : 502, { ok: false, error: 'upstream_' + ur.statusCode, detail: msg });
                        console.error(`[chat] 上游 ${ur.statusCode}: ${msg}`);
                    }
                } catch (e) { json(502, { ok: false, error: 'bad_upstream_json' }); }
            });
        });
        up.on('timeout', () => { up.destroy(); json(504, { ok: false, error: 'upstream_timeout' }); });
        up.on('error', (e) => { json(502, { ok: false, error: 'upstream_error', detail: e.message }); });
        up.end(upBody);
    });
}

function handleEmbeddings(req, res) {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method === 'GET' || req.method === 'HEAD') {
        json(200, EMBED_KEY ? { ok: true, model: EMBED_MODEL } : { ok: false, error: 'no_embedding_key' });
        return;
    }
    if (req.method !== 'POST') { json(405, { ok: false, error: 'method_not_allowed' }); return; }

    // 读 body（上限 10MB）
    let body = '';
    req.on('data', c => {
        body += c;
        if (body.length > 10 * 1024 * 1024) { req.destroy(); json(413, { ok: false, error: 'payload_too_large' }); }
    });
    req.on('error', () => {});
    req.on('end', () => {
        let payload;
        try { payload = JSON.parse(body || '{}'); } catch (e) { return json(400, { ok: false, error: 'bad_json' }); }
        const input = payload.input;
        if (!Array.isArray(input) || !input.length || input.length > 32 || !input.every(t => typeof t === 'string' && t.trim())) {
            return json(400, { ok: false, error: 'bad_input(需字符串数组,1-32条)' });
        }
        if (!EMBED_KEY) { json(503, { ok: false, error: 'no_embedding_key' }); return; }

        if (EMBED_IS_MM) {
            // 多模态端点：单请求单文本 → 代理内并发逐条嵌，聚合回 OpenAI 兼容形状
            const texts = input.map(t => t.slice(0, 4000));
            const embedOne = (t) => new Promise((resolve, reject) => {
                const upBody = JSON.stringify({ model: EMBED_MODEL, input: [{ type: 'text', text: t }] });
                const up = https.request(EMBED_UPSTREAM, {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + EMBED_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(upBody) },
                    timeout: 30000
                }, (ur) => {
                    let ub = '';
                    ur.on('data', c => ub += c);
                    ur.on('end', () => {
                        try {
                            const j = JSON.parse(ub);
                            const emb = j && j.data && (Array.isArray(j.data) ? (j.data[0] && j.data[0].embedding) : j.data.embedding);
                            if (ur.statusCode === 200 && Array.isArray(emb)) resolve(emb);
                            else reject(new Error('upstream_' + ur.statusCode + ': ' + ((j.error && j.error.message) || ub.slice(0, 120))));
                        } catch (e) { reject(new Error('bad_upstream_json')); }
                    });
                });
                up.on('timeout', () => { up.destroy(); reject(new Error('upstream_timeout')); });
                up.on('error', (e) => reject(e));
                up.end(upBody);
            });
            (async () => {
                const CONC = 6; // 并发上限（温和打上游）
                const out = new Array(texts.length);
                let next = 0, fail = null;
                await Promise.all(Array.from({ length: Math.min(CONC, texts.length) }, async () => {
                    while (next < texts.length && !fail) {
                        const i = next++;
                        try { out[i] = await embedOne(texts[i]); }
                        catch (e) { if (!fail) fail = e; }
                    }
                }));
                if (fail) {
                    json(502, { ok: false, error: 'mm_embed_fail', detail: fail.message });
                    console.error('[embedding:mm] ' + fail.message);
                    return;
                }
                json(200, { ok: true, data: out.map((e, i) => ({ index: i, embedding: e })), model: EMBED_MODEL, usage: { total_tokens: 0 } });
                console.log(`[embedding:mm] ${texts.length}条 → ${out.length}向量 (dim=${out[0].length})`);
            })();
            return;
        }

        // 标准文本端点（model 服务端锁定；text_type 透传：doubao-embedding 区分查询/文档）
        const upBody = JSON.stringify({
            model: EMBED_MODEL,
            input: input.map(t => t.slice(0, 4000)),   // 单条 4000 字上限，防滥用
            text_type: payload.text_type === 'query' ? 'query' : 'document',
            encoding_format: 'float'
        });
        const up = https.request(EMBED_UPSTREAM, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + EMBED_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(upBody) },
            timeout: 30000
        }, (ur) => {
            let ub = '';
            ur.on('data', c => ub += c);
            ur.on('end', () => {
                try {
                    const j = JSON.parse(ub);
                    if (ur.statusCode === 200 && j.data) {
                        json(200, { ok: true, data: j.data, model: j.model || EMBED_MODEL, usage: j.usage });
                        console.log(`[embedding] ${input.length}条 → ${j.data.length}向量 (dim=${j.data[0] ? j.data[0].embedding.length : '?'})`);
                    } else {
                        const msg = (j.error && j.error.message) || ub.slice(0, 200);
                        json(ur.statusCode === 401 || ur.statusCode === 403 ? ur.statusCode : 502, { ok: false, error: 'upstream_' + ur.statusCode, detail: msg });
                        console.error(`[embedding] 上游 ${ur.statusCode}: ${msg}`);
                    }
                } catch (e) { json(502, { ok: false, error: 'bad_upstream_json' }); }
            });
        });
        up.on('timeout', () => { up.destroy(); json(504, { ok: false, error: 'upstream_timeout' }); });
        up.on('error', (e) => { json(502, { ok: false, error: 'upstream_error', detail: e.message }); });
        up.end(upBody);
    });
}

const server = http.createServer((req, res) => {
    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    // 健康检查必须在主handler内统一处理（避免双重request监听导致headers重复写入崩溃）
    if (urlPath === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'voice-api-key', upstream: UPSTREAM_URL }));
        return;
    }
    // ★ M3.1 方舟 Embedding 转发路由（GET=可用性探测 / POST=嵌入）
    if (urlPath === '/api/embeddings') { handleEmbeddings(req, res); return; }
    // ★ M3.5 方舟 Chat 转发路由（GET=可用性探测 / POST=对话）
    if (urlPath === '/api/chat') { handleChat(req, res); return; }
    if (urlPath === '/') urlPath = '/Rick相对论3D场景.html';
    // ★ 白名单校验：根目录仅 .html；资源目录仅资源扩展名；其余 403
    const ext = path.extname(urlPath).toLowerCase();
    const inResource = RESOURCE_PREFIXES.some(p => urlPath.startsWith(p));
    const isRootHtml = ext === '.html' && !urlPath.includes('/', 1);
    // 前端模块目录（ai_modules lp-* 与未来 js/ 拆分模块），放行 js/html/css/json（仍禁止其余类型）
    const inModules = ['/ai_modules/', '/js/'].some(p => urlPath.startsWith(p)) && ['.js', '.html', '.css', '.json'].includes(ext);
    if (!isRootHtml && !inModules && !(inResource && RESOURCE_EXTS.has(ext))) {
        res.writeHead(403); res.end('Forbidden'); return;
    }
    const filePath = path.join(__dirname, path.normalize(urlPath));
    if (!filePath.startsWith(__dirname)) { res.writeHead(403); res.end('Forbidden'); return; }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); res.end('Not Found'); return; }
        res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
    });
});

const wss = new WebSocket.Server({
    server,
    path: '/ws/realtime',
    // ★ 握手阶段鉴权：token 不匹配直接拒绝握手（401），防局域网未授权消费语音 Key 额度
    verifyClient: (info, cb) => {
        let token = '';
        try { token = new URL(info.req.url, 'http://localhost').searchParams.get('token') || ''; } catch (e) {}
        if (token !== WS_TOKEN) {
            console.warn(`[代理] 拒绝未授权 WS 握手 (${info.req.socket.remoteAddress})`);
            cb(false, 401, 'unauthorized');
        } else {
            cb(true);
        }
    }
});

wss.on('connection', (client, req) => {
    const connectId = crypto.randomUUID();
    // ★ 日志降噪统计器：本连接的音频帧计数（每50帧打一行，替代逐帧刷屏）
    const logStat = { upIn: 0, downIn: 0 };
    console.log(`[代理] 浏览器接入 (${req.socket.remoteAddress}) → ${UPSTREAM_URL}`);

    // 缓存浏览器在握手期间的消息，握手完成后按序flush
    const pendingFromClient = [];
    let upstreamReady = false;

    const upstream = new WebSocket(UPSTREAM_URL, {
        headers: { 'X-Api-Key': API_KEY }
    });

    client.on('message', (data, isBinary) => {
        const msg = isBinary ? data : data.toString('utf8');
        if (upstreamReady && upstream.readyState === WebSocket.OPEN) {
            upstream.send(data, { binary: isBinary });
            // ★ 日志降噪：音频帧（二进制或 input_audio_buffer.append 文本帧）聚合计数，防 base64 刷屏
            const isAudioAppend = typeof msg === 'string' && msg.indexOf('input_audio_buffer.append') >= 0;
            if (isBinary || isAudioAppend) {
                logStat.upIn++;
                if (logStat.upIn % 50 === 1) console.log(`[代理] 浏览器→豆包: 音频流累计 ${logStat.upIn} 帧（每50帧一记）`);
            } else {
                console.log(`[代理] 浏览器→豆包: ${String(msg).slice(0, 180)}`);
            }
        } else {
            pendingFromClient.push({ data, isBinary });
            console.log(`[代理] 缓存消息(${pendingFromClient.length} pending): ${typeof msg === 'string' ? msg.slice(0, 100) : '<' + data.length + 'B>'}`);
        }
    });

    upstream.on('message', (data, isBinary) => {
        if (client.readyState === WebSocket.OPEN) {
            const txt = data.toString('utf8');
            const isJson = txt.startsWith('{');
            // ★ TTS 音频出流同样聚合计数；JSON 事件帧只打类型行（截断至 200）
            if (!isJson) {
                logStat.downIn++;
                if (logStat.downIn % 50 === 1) console.log(`[代理] 豆包→浏览器: TTS音频流累计 ${logStat.downIn} 帧`);
            } else if (txt.indexOf('server.output_audio_buffer') >= 0 || txt.indexOf('"audio"') >= 0) {
                logStat.downIn++;
                if (logStat.downIn % 50 === 1) console.log(`[代理] 豆包→浏览器: TTS音频(JSON)累计 ${logStat.downIn} 帧`);
            } else {
                console.log(`[代理] 豆包→浏览器: ${txt.slice(0, 200)}`);
            }
            client.send(data, { binary: isBinary });
        }
    });

    upstream.on('open', () => {
        upstreamReady = true;
        console.log(`[代理] 豆包全双工Realtime连接已建立 (connect_id: ${connectId})`);
        // flush缓存
        console.log(`[代理] flush ${pendingFromClient.length} 条缓存消息`);
        for (const m of pendingFromClient) {
            if (upstream.readyState === WebSocket.OPEN) upstream.send(m.data, { binary: m.isBinary });
        }
        pendingFromClient.length = 0;
    });

    upstream.on('unexpected-response', (req2, res2) => {
        let body = '';
        res2.on('data', c => body += c);
        res2.on('end', () => {
            console.error(`[代理] 豆包拒绝 HTTP ${res2.statusCode}: ${body}`);
            if (client.readyState === WebSocket.OPEN) client.close(1011, `upstream_error_${res2.statusCode} | ${body}`);
        });
    });

    const cleanup = (who) => {
        try { if (client.readyState === WebSocket.OPEN) client.close(); } catch (e) {}
        try { if (upstream.readyState === WebSocket.OPEN) upstream.close(); } catch (e) {}
    };
    client.on('close', () => cleanup('浏览器'));
    client.on('error', (e) => console.error('[浏览器WS错误]', e.message));
    upstream.on('close', () => cleanup('豆包'));
    upstream.on('error', (e) => console.error('[豆包WS错误]', e.message));
});

server.listen(PORT, () => {
    console.log('============================================================');
    console.log('  豆包全双工实时语音代理 v3 已启动');
    console.log(`  页面: http://localhost:${PORT}/`);
    console.log(`  WS:   ${API_KEY ? 'ws://localhost:' + PORT + '/ws/realtime?token=' + WS_TOKEN : '(未配置语音Key，不可用)'}`);
    if (API_KEY) console.log(`  Key:  ${API_KEY.slice(0,8)}...${API_KEY.slice(-4)}`);
    console.log(`  上游: ${UPSTREAM_URL}`);
    console.log(`  Embedding: ${EMBED_KEY ? '/api/embeddings → ' + EMBED_UPSTREAM + ' (model=' + EMBED_MODEL + ', Key ' + EMBED_KEY.slice(0,6) + '...' + EMBED_KEY.slice(-4) + ')' : '/api/embeddings → 503 (无Key)'}`);
    console.log(`  静态服务已启用白名单（仅 .html + books/models/generated-images）`);
    console.log('============================================================');
});