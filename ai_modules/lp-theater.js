/**
 * lp-theater.js —— 多文档群聊剧场引擎（T4 · LivingPage Theater）
 *
 * 让多本书的数字人围坐圆桌，就用户问题依次发言、互相点评、标注观点冲突。
 * 双通道回答：
 *   ① 语音圆桌（真实 AI）：复用豆包全双工实时会话（LPVoice），把「多书轮流发言」编排进
 *      会话提示词，LLM 按【书名】标记分段输出，TTS 自然播报 —— 真实大模型驱动。
 *   ② 文本提问（本地合成）：逐书 RAG 检索（LPRag 多实例）+ 人设语气模板合成回答，
 *      明确标注「本地检索合成」，预留 LLMAdapter 接入位。
 *
 * 依赖：lp-teachboard.js（LPRag）；语音圆桌另需 lp-voice-engine.js（LPVoice）。
 * 接口（window.LPTheater）：
 *   LPTheater.init({ books: [url,...], onEvent(e) })
 *   LPTheater.addBook(url)                    → Promise<BookSlot>
 *   LPTheater.ask(question, { live })         → Promise<Bubble[]>（live=true 走语音会话文本流）
 *   LPTheater.roundTablePrompt(question)      → 圆桌提示词（语音会话 persona 用）
 *   LPTheater.parseRoundTable(text)           → [{title, text}] 解析【书名】分段
 *   LPTheater.detectConflict(a, b)            → 'conflict'|'agree'|'neutral'
 *   事件（onEvent）：{type:'book-added'|'thinking'|'bubble'|'badge', ...}
 */
(function (global) {
'use strict';

/* ---------- 人设引擎（T3 紧凑移植版，与 LivingPage buildPersona 同源思想） ---------- */
const DOMAINS = [
    { key: 'psychology', label: '心理成长', words: ['人性', '弱点', '沟通', '赞赏', '批评', '人际关系', '影响力', '说服', '友谊', '尊重', '真诚', '幸福', '忧虑'] },
    { key: 'business', label: '商业管理', words: ['市场', '营销', '客户', '利润', '增长', '战略', '团队', '管理', '品牌', '产品', '竞争', '商业模式', '融资', '变现'] },
    { key: 'tech', label: '工程技术', words: ['代码', '算法', '系统', '架构', '接口', '协议', '服务器', '渲染', '引擎', '部署'] },
    { key: 'literary', label: '文学艺术', words: ['诗歌', '散文', '孤独', '温柔', '月光', '思念', '诗意', '意象'] },
    { key: 'academic', label: '学术研究', words: ['研究', '理论', '实验', '数据', '分析', '结论', '证明', '假设', '定律', '公式'] }
];
const PERSONA_MAP = {
    psychology: { name: '温柔智慧型', tone: '温和亲切、循循善诱', opener: '你发现了吗，书里这样说过——' },
    business:   { name: '干练务实型', tone: '直接高效、结论先行', opener: '直说结论，' },
    tech:       { name: '耐心工程师型', tone: '结构化、爱打比方', opener: '可以这么理解，' },
    literary:   { name: '诗意感性型', tone: '温柔诗意', opener: '让我想起书里的一句话——' },
    academic:   { name: '严谨学者型', tone: '理性严谨、有据可依', opener: '严格来说，' }
};
const AVATARS = [
    { emoji: '📖', color: '#4da6ff', speed: -30, tts: { hint: ['Huihui', 'Yaoyao', '女'], pitch: 1.05, rate: 1.0 } },
    { emoji: '📘', color: '#ffb454', speed: -10, tts: { hint: ['Kangkang', '男'], pitch: 0.85, rate: 0.95 } },
    { emoji: '📙', color: '#7ee0a3', speed: 0, tts: { hint: ['Yaoyao', '女'], pitch: 1.15, rate: 1.05 } },
    { emoji: '📕', color: '#ff8a7a', speed: 10, tts: { hint: ['Kangkang', '男'], pitch: 0.92, rate: 1.0 } }
];
// 轮换用的豆包真实音色（lp-voice-engine 已验证的三个 speaker ID）
const HOST_SPEAKERS = ['zh_female_vv_jupiter_bigtts', 'zh_male_beijingxiaoye_8004_mars_bigtts', 'zh_female_sichuan_8004_mars_bigtts'];

function personaFromBook(book) {
    let fullText = '';
    (book.pages || []).slice(0, 40).forEach(p => { fullText += (p.text || '') + '\n'; });
    fullText = fullText.slice(0, 12000);
    let top = null, topHits = 0;
    for (const d of DOMAINS) {
        let hits = 0;
        for (const w of d.words) if (fullText.includes(w)) hits++;
        if (hits > topHits) { topHits = hits; top = d; }
    }
    const p = PERSONA_MAP[top ? top.key : 'academic'] || PERSONA_MAP.academic;
    return { name: p.name, tone: p.tone, opener: p.opener, domain: top ? top.label : '通识' };
}

function ragFromBook(book) {
    if (!global.LPRag) return null;
    const rag = Object.create(global.LPRag);
    const corpus = [];
    (book.pages || []).forEach(pg => {
        const text = (pg.text || '').trim();
        if (!text) return;
        corpus.push({
            id: 'p' + pg.no,
            source: ((pg.chapter || pg.section || '正文') + ' · 第' + pg.no + '页'),
            text: text.slice(0, 400)
        });
    });
    rag.setCorpus(corpus);
    return rag;
}

/* ---------- 冲突检测（立场词 + 语义重叠启发式） ---------- */
const STANCE_PAIRS = [
    ['应该', '不应该'], ['重要的是', '不重要的是'], ['好', '坏'],
    ['优势', '劣势'], ['值得', '不值得'], ['推荐', '不推荐'], ['可行', '不可行'], ['正确', '错误']
];
function bigrams(s) {
    const t = String(s || '').replace(/[，。！？、；：\s]/g, '');
    const set = new Set();
    for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
    return set;
}
function detectConflict(a, b) {
    const A = String(a || ''), B = String(b || '');
    for (const [pos, neg] of STANCE_PAIRS) {
        if ((A.includes(pos) && B.includes(neg)) || (A.includes(neg) && B.includes(pos))) return 'conflict';
        if (A.includes(neg) && B.includes(pos)) return 'conflict';
    }
    const ga = bigrams(A), gb = bigrams(B);
    if (!ga.size || !gb.size) return 'neutral';
    let inter = 0;
    for (const g of ga) if (gb.has(g)) inter++;
    const jac = inter / (ga.size + gb.size - inter);
    if (jac > 0.22) return 'agree';
    return 'neutral';
}

/* ---------- LLM 适配层（M3.5：方舟 chat/completions，经本地代理转发） ----------
 * 无 Key / 模型未开通 / 代理不可达 → probe()=false，askLive 自动降级本地 RAG 合成 */
const LLMAdapter = {
    _avail: null,
    baseUrl: (typeof location !== 'undefined' && location.protocol.startsWith('http')) ? '' : 'http://127.0.0.1:8090',
    async probe() {
        if (this._avail !== null) return this._avail;
        try {
            const r = await fetch(this.baseUrl + '/api/chat', { method: 'GET' });
            const j = await r.json().catch(() => ({}));
            this._avail = !!(j && j.ok);
        } catch (e) { this._avail = false; }
        return this._avail;
    },
    async chat(messages, opts) {
        opts = opts || {};
        const r = await fetch(this.baseUrl + '/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages, temperature: opts.temperature, max_tokens: opts.max_tokens || 300 })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j || !j.ok || typeof j.content !== 'string') {
            const err = new Error((j && j.error) || ('chat_http_' + r.status));
            err.code = (j && j.error) || ('http_' + r.status);
            throw err;
        }
        return j.content;
    }
};

/* ---------- 剧场引擎 ---------- */
const LPTheater = {
    books: [],           // {url, meta, persona, rag, avatar, el}
    lastBubbles: null,   // 最近一轮圆桌发言（分声重播用）
    lastQuestion: '',
    _evt: null,
    _seq: 0,

    init(opts) {
        this._evt = (opts && opts.onEvent) || function () {};
        this.books = [];
        const urls = (opts && opts.books) || [];
        return Promise.all(urls.map(u => this.addBook(u)));
    },

    _emit(e) { try { this._emitSafe(e); } catch (err) { console.warn('[lp-theater] 事件回调异常', err); } },
    _emitSafe(e) { this._evt(e); },

    addBook(url) {
        return fetch(url)
            .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(data => {
                if (!data || !data.meta || !Array.isArray(data.pages)) throw new Error('书籍 JSON 结构不合法');
                const avatar = AVATARS[this.books.length % AVATARS.length];
                const slot = {
                    url, meta: data.meta, pages: data.pages,
                    persona: personaFromBook(data), rag: ragFromBook(data), avatar
                };
                this.books.push(slot);
                this._emit({ type: 'book-added', book: slot });
                this._attachVectors(slot);   // ★ M3.1：页级向量缓存挂接（无文件/无Key 静默跳过）
                return slot;
            });
    },

    /* ---------- M3.1(J)：向量挂接（口径 = LPEmbedding.pageSearchText，需先语义增强） ---------- */
    async _attachVectors(slot) {
        try {
            if (typeof global.LPEmbedding === 'undefined' || !slot.rag) return;
            if (typeof global.LPSemantic !== 'undefined' && !slot.__enriched) {
                global.LPSemantic.reset();
                global.LPSemantic.enrich(slot);   // 填充 summary/keywords（与 Node 预热同口径）
                slot.__enriched = true;
            }
            const vecUrl = String(slot.url).replace(/\.json(\?.*)?$/, '.vec.json');
            if (/^https?:/.test(vecUrl) || vecUrl.startsWith('/')) {
                await global.LPEmbedding.loadVecFile(vecUrl);   // blob: URL（运行时加书）无缓存文件 → 跳过
            }
            const attached = slot.rag.setVectorKeys(c => {
                const no = parseInt(String(c.id || '').slice(1), 10);
                const p = (slot.pages || []).find(pg => pg.no === no);
                return p ? global.LPEmbedding.hash(global.LPEmbedding.pageSearchText(p)) : null;
            });
            if (attached > 0) console.log('[T4/M3.1] 《' + slot.meta.title + '》向量挂接 ' + attached + ' 页（覆盖率 ' +
                Math.round(slot.rag.vectorCoverage() * 100) + '%）');
        } catch (e) { /* 向量不可用不影响剧场 */ }
    },

    removeBook(title) {
        const i = this.books.findIndex(b => b.meta.title === title);
        if (i >= 0) { const [rm] = this.books.splice(i, 1); this._emit({ type: 'book-removed', book: rm }); }
    },

    /* ---------- 圆桌提示词（语音会话真实 LLM 路径） ---------- */
    roundTablePrompt(question) {
        const roster = this.books.map(b =>
            '《' + b.meta.title + '》：' + b.persona.name + '（' + b.persona.domain + '领域，语气' + b.persona.tone + '）'
        ).join('；');
        return '你是「活页书·多文档群聊剧场」的主持人。现在圆桌上坐着这些书：' + roster + '。\n' +
            '用户提问后，你必须依次让每本书发言：每本书以第一人称「我是《书名》」用中文回答，' +
            '严格贴合该书内容与领域视角，每本不超过 80 字；若与其他书观点相左，可以温和点名回应。\n' +
            '输出格式必须严格为：\n【书名】发言内容\n【书名】发言内容\n（按上述顺序，共 ' + this.books.length + ' 段，不要加其他标题或解释。）\n' +
            (question ? '' : '等待用户提问。');
    },

    parseRoundTable(text) {
        const out = [];
        const re = /【([^】]{1,30})】\s*([\s\S]*?)(?=【[^】]{1,30}】|$)/g;
        let m;
        while ((m = re.exec(String(text || '')))) {
            const body = m[2].trim().replace(/\s+/g, ' ');
            if (body) out.push({ title: m[1].trim(), text: body });
        }
        return out;
    },

    /* ---------- 本地 RAG 合成（文本提问兜底；向量可用时自动升级混合检索） ---------- */
    async _composeLocal(slot, question) {
        let cite = null, snippet = '';
        if (slot.rag) {
            let res = null;
            if (slot.rag.searchHybrid && slot.rag.hasVectors()) {
                try { res = await slot.rag.searchHybrid(question, 1); } catch (e) { res = null; }
            }
            if (!res || !res.results || !res.results.length) res = slot.rag.search(question, 1);
            if (res.results.length) { cite = res.results[0].source; snippet = res.results[0].text; }
        }
        const p = slot.persona;
        const brief = snippet ? snippet.replace(/\s+/g, ' ').slice(0, 90) : '（本书未直接谈及该问题，我从自身领域视角补充）';
        return {
            bookTitle: slot.meta.title,
            text: p.opener + '「' + brief + '」' + (cite ? '（' + cite + '）' : ''),
            cite, local: true, persona: p.name
        };
    },

    /* ---------- M3.5：真实 LLM 圆桌（方舟 chat/completions，逐书调用于归属+引用） ---------- */
    async askLive(question) {
        const q = String(question || '').trim();
        if (!q || !this.books.length) return [];
        if (!(await LLMAdapter.probe())) return null;   // 服务不可用 → 宿主走本地合成
        this._emit({ type: 'thinking', question: q });
        const bubbles = [];
        for (let i = 0; i < this.books.length; i++) {
            const slot = this.books[i];
            let cite = null, snippet = '';
            if (slot.rag) {
                let res = null;
                if (slot.rag.hasVectors && slot.rag.hasVectors()) {
                    try { res = await slot.rag.searchHybrid(q, 1); } catch (e) { res = null; }
                }
                if (!res || !res.results || !res.results.length) res = slot.rag.search(q, 1);
                if (res.results.length) { cite = res.results[0].source; snippet = res.results[0].text.slice(0, 220); }
            }
            const sys = '你是《' + slot.meta.title + '》这本书的灵魂，' + slot.persona.name +
                '（' + slot.persona.domain + '领域，语气' + slot.persona.tone + '）。' +
                '用第一人称中文回答读者问题，严格贴合本书内容与视角，不超过 80 字；' +
                '与其他书观点相左时可温和点名回应。' +
                (snippet ? '可参考原文片段：「' + snippet + '」（' + cite + '）' : '');
            let text;
            try {
                text = await LLMAdapter.chat([
                    { role: 'system', content: sys },
                    { role: 'user', content: q }
                ], { temperature: 0.7, max_tokens: 200 });
            } catch (e) {
                if (i === 0) {
                    // 首书即失败（Key/模型未开通/上游错）→ 标记不可用，整轮降级本地合成
                    LLMAdapter._avail = false;
                    console.warn('[T4/M3.5] LLM 圆桌不可用（' + e.message + '）→ 本地 RAG 合成');
                    return null;
                }
                const fb = await this._composeLocal(slot, q);   // 中途单书失败：该书降级本地合成
                text = fb.text; cite = fb.cite;
            }
            const b = { bookTitle: slot.meta.title, text: text.trim(), cite, local: false, persona: slot.persona.name };
            const badge = bubbles.length ? detectConflict(bubbles[bubbles.length - 1].text, b.text) : null;
            bubbles.push(b);
            this._emit({ type: 'bubble', bubble: b, index: bubbles.length - 1, badge });
        }
        this.lastBubbles = bubbles;
        this.lastQuestion = q;
        return bubbles;
    },

    /* ---------- 主入口 ---------- */
    ask(question, opts) {
        const live = opts && opts.live;
        const q = String(question || '').trim();
        if (!q || !this.books.length) return Promise.resolve([]);
        this._emit({ type: 'thinking', question: q });

        if (live) {
            // 真实 LLM 路径由宿主页把 roundTablePrompt 注入语音会话 persona，
            // 会话 chatDone 后调用 ask 的 settleLive 完成分段归属。
            return Promise.resolve([]);
        }

        // 本地合成路径：顺序发言（async 步进）
        return (async () => {
            const bubbles = [];
            for (let i = 0; i < this.books.length; i++) {
                const b = await this._composeLocal(this.books[i], q);
                bubbles.push(b);
                const badge = i > 0 ? detectConflict(bubbles[i - 1].text, b.text) : null;
                this._emit({ type: 'bubble', bubble: b, index: i, badge });
                await new Promise(r => setTimeout(r, 600));
            }
            this.lastBubbles = bubbles;
            this.lastQuestion = q;
            return bubbles;
        })();
    },

    /* 语音会话回答完成 → 解析分段 → 逐书归属（真实 LLM 圆桌） */
    settleLive(fullText, question) {
        const segs = this.parseRoundTable(fullText);
        const bubbles = [];
        segs.forEach((seg, i) => {
            // 宽松匹配书名（前缀命中即可）
            const slot = this.books.find(b =>
                seg.title.includes(b.meta.title.slice(0, 6)) || b.meta.title.includes(seg.title.slice(0, 6))
            ) || this.books[Math.min(i, this.books.length - 1)];
            let cite = null;
            if (slot && slot.rag) {
                const { results } = slot.rag.search(question, 1);
                if (results.length) cite = results[0].source;
            }
            const b = {
                bookTitle: slot ? slot.meta.title : seg.title,
                text: seg.text, cite, local: false,
                persona: slot ? slot.persona.name : ''
            };
            const badge = bubbles.length ? detectConflict(bubbles[bubbles.length - 1].text, b.text) : null;
            bubbles.push(b);
            this._emit({ type: 'bubble', bubble: b, index: bubbles.length - 1, badge });
        });
        this.lastBubbles = bubbles;
        this.lastQuestion = question;
        return bubbles;
    },

    /* ---------- T4b：多音色 ----------
     * ① rotateHostSpeaker()：每轮圆桌后轮换豆包真实音色（宿主把它写进
     *    LPVoiceSettings.data.speaker 并 restart，下一轮主持就是新声音）
     * ② replayVoices()：分声重播——每本书绑定本地音色档案（声线/音高/语速），
     *    用浏览器 speechSynthesis 逐书朗读圆桌发言（离线可用，明确标注本地）
     */
    _hostIdx: 0,
    rotateHostSpeaker() {
        this._hostIdx = (this._hostIdx + 1) % HOST_SPEAKERS.length;
        return HOST_SPEAKERS[this._hostIdx];
    },
    hostSpeaker() { return HOST_SPEAKERS[this._hostIdx]; },

    _pickLocalVoice(hints) {
        if (!global.speechSynthesis) return null;
        const voices = global.speechSynthesis.getVoices().filter(v => /^zh/i.test(v.lang));
        if (!voices.length) return null;
        for (const h of hints) {
            const hit = voices.find(v => v.name.includes(h));
            if (hit) return hit;
        }
        return voices[0];
    },
    // Windows/Chrome 上 getVoices() 首次返回空，voiceschanged 后才有——预热一次
    warmupVoices() {
        if (global.speechSynthesis && !global.speechSynthesis.getVoices().length) {
            global.speechSynthesis.getVoices();
            global.speechSynthesis.addEventListener && global.speechSynthesis.addEventListener('voiceschanged', () => {}, { once: true });
        }
    },

    replaying: false,
    replayVoices(onStart, onDone) {
        if (!global.speechSynthesis) return Promise.resolve(false);
        const bubbles = (this.lastBubbles || []).filter(b => b.text);
        if (!bubbles.length) return Promise.resolve(false);
        global.speechSynthesis.cancel();
        this.replaying = true;
        return new Promise(resolve => {
            let i = 0;
            const speakNext = () => {
                if (!this.replaying || i >= bubbles.length) {
                    this.replaying = false;
                    if (onDone) onDone();
                    resolve(true);
                    return;
                }
                const b = bubbles[i];
                const slot = this.books.find(s => s.meta.title === b.bookTitle);
                const prof = (slot && slot.avatar.tts) || AVATARS[0].tts;
                const u = new SpeechSynthesisUtterance('我是《' + b.bookTitle + '》。' + b.text);
                const v = this._pickLocalVoice(prof.hint);
                if (v) u.voice = v;
                u.pitch = prof.pitch; u.rate = prof.rate; u.lang = 'zh-CN';
                u.onstart = () => { if (onStart) onStart(b, i); };
                u.onend = () => { i++; setTimeout(speakNext, 260); };
                u.onerror = () => { i++; setTimeout(speakNext, 120); };
                global.speechSynthesis.speak(u);
            };
            speakNext();
        });
    },
    stopReplay() {
        this.replaying = false;
        if (global.speechSynthesis) global.speechSynthesis.cancel();
    },

    detectConflict
};

global.LPTheater = LPTheater;
})(window);
