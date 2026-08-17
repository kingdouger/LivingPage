/**
 * ============================================================
 * 启阅星程 · 前端/场景开发静态服务器（免语音 Key）
 * ============================================================
 * 用途：UI 与 3D 场景联调不需要豆包语音代理时，用本服务即可启动页面；
 *      白名单与 doubao_proxy_server.js 保持一致（含 /ai_modules/），
 *      额外放行 .glb/.gltf/.dds/.hdr/.mp3/.wav 便于后续 N1 书壳模型联调。
 *
 * 启动：node static_dev_server.js [端口，默认 8091]
 * 访问：http://localhost:8091/LivingPage.html
 * 注意：本服务不提供 /ws/realtime 语音转发；语音联调请用 doubao_proxy_server.js。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.argv[2] || process.env.DEV_PORT || '8091', 10);
const ROOT = __dirname;

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
    '.obj': 'application/octet-stream', '.mtl': 'application/octet-stream',
    '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
    '.dds': 'image/vnd-ms.dds', '.hdr': 'application/octet-stream',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

// 根目录只放行 .html 交付物；资源目录按扩展名放行（与代理白名单同构）
const RESOURCE_PREFIXES = ['/books/', '/models/', '/generated-images/', '/ai_modules/', '/js/'];
const RESOURCE_EXTS = new Set(['.json', '.obj', '.mtl', '.jpg', '.jpeg', '.png', '.svg', '.ico',
    '.css', '.js', '.html', '.glb', '.gltf', '.dds', '.hdr', '.mp3', '.wav']);

const server = http.createServer((req, res) => {
    let urlPath;
    try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); res.end('Bad Request'); return; }
    if (urlPath === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"mode":"static-dev"}'); return; }

    // ★ M3.2：拖拽导入 —— 接收源文档，调用 pdf_parser.py 转译成书籍 JSON
    //   仅允许标准库可解析的格式（pdf/docx/csv/epub/html/txt/md），输出写入 books/
    if (req.method === 'POST' && urlPath === '/api/parse') {
        return handleParseUpload(req, res);
    }

    if (urlPath === '/') urlPath = '/LivingPage.html';
    const ext = path.extname(urlPath).toLowerCase();
    const inResource = RESOURCE_PREFIXES.some(p => urlPath.startsWith(p));
    const isRootHtml = ext === '.html' && !urlPath.includes('/', 1);
    if (!isRootHtml && !(inResource && RESOURCE_EXTS.has(ext))) {
        res.writeHead(403); res.end('Forbidden (dev whitelist)'); return;
    }
    const filePath = path.join(ROOT, path.normalize(urlPath));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); res.end('Not Found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
    });
});

// ---------- M3.2 拖拽导入：源文档 → pdf_parser.py → books/*.json ----------
const ALLOWED_EXT = new Set(['.pdf', '.docx', '.doc', '.csv', '.tsv', '.epub',
    '.html', '.htm', '.txt', '.md', '.markdown']);
const MAX_UPLOAD = 60 * 1024 * 1024;   // 60MB 上限，防滥用

function handleParseUpload(req, res) {
    const name = path.basename((new URLSearchParams(req.url.split('?')[1] || '').get('name') || 'book').trim() || 'book');
    const inExt = path.extname(name).toLowerCase();
    if (!ALLOWED_EXT.has(inExt)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '不支持的格式：' + inExt }));
        return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', c => {
        size += c.length;
        if (size > MAX_UPLOAD) { req.destroy(); }
        else chunks.push(c);
    });
    req.on('end', () => {
        const tmpDir = path.join(ROOT, 'uploads');
        fs.mkdirSync(tmpDir, { recursive: true });
        const safeBase = name.replace(/[^\w一-龥.\-]/g, '_').slice(0, 80);
        // 时间戳放进子目录名，临时文件自身 basename 保持原始名（避免书名被时间戳污染）
        const tmpPath = path.join(tmpDir, String(Date.now()), safeBase);
        fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
        fs.writeFileSync(tmpPath, Buffer.concat(chunks));
        // 输出文件名取自原始上传名（不含时间戳前缀）
        runParser(tmpPath, safeBase, res);
    });
    req.on('error', () => { res.writeHead(500); res.end('upload error'); });
}

function runParser(tmpPath, outName, res) {
    // 输出直接落到 books/（白名单已放行），文件名取自原始上传名
    const outJson = path.join(ROOT, 'books', outName + '.json');
    // 优先 python，回退 python3
    const py = process.env.PYTHON_BIN || 'python';
    const trySpawn = (bin) => new Promise((resolve) => {
        const cp = spawn(bin, [path.join(ROOT, 'pdf_parser.py'), tmpPath, outJson],
            { cwd: ROOT, windowsHide: true });
        let stderr = '';
        cp.stderr.on('data', d => { stderr += d.toString(); });
        cp.on('close', code => resolve({ code, stderr }));
    });
    (async () => {
        let r = await trySpawn(py);
        if (r.code !== 0 && py !== 'python3') r = await trySpawn('python3');
        if (r.code !== 0) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: '解析失败', detail: r.stderr.slice(0, 500) }));
            return;
        }
        let j = null;
        try { j = JSON.parse(fs.readFileSync(outJson, 'utf-8')); } catch (e) {}
        const url = '/books/' + path.basename(outJson);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true, url,
            title: j && j.meta ? j.meta.title : '',
            pages: j && j.meta ? j.meta.totalPages : 0,
            toc: j ? (j.toc || []).length : 0,
        }));
    })();
}

server.listen(PORT, () => {
    console.log(`[静态开发服务] http://localhost:${PORT}/  （免 Key，语音请另起 doubao_proxy_server.js）`);
});
