/**
 * ============================================================
 * LivingPage 语音引擎模块 (lp-voice-engine.js)  v1.0
 * ============================================================
 * 职责：豆包端到端实时语音对话（全双工 Seeduplex JSON协议）
 *       麦克风采集(AudioWorklet 16k降采样) → 本地代理(:8090)
 *       → 豆包Realtime(ASR+LLM+TTS) → PCM流式播放
 *       含：浏览器Web Speech回退、barge-in打断、延迟统计、
 *           无音频兜底TTS、AudioContext手势解锁（防无声）
 *
 * 【即插即用】自动注入所需 UI（麦克风坞/状态条/字幕/设置面板/Toast）与CSS，
 *            宿主页面无需任何HTML/CSS准备。
 *
 * ------------------ 接口契约 ------------------
 * LPVoice.init({
 *   mount: '#selector' | HTMLElement | null,  // UI挂载点，默认 body
 *   dock: 'bottom-left' | 'bottom-right',     // 语音坞位置，默认左下
 *   caption: true,                            // 是否显示实时字幕
 *   mode: 'auto' | 'realtime' | 'web',        // 默认 auto（失败自动降级）
 *   proxyUrl: 'ws://localhost:8090/ws/realtime',
 *   speaker: 'zh_female_vv_jupiter_bigtts',   // 豆包音色
 *   speed: -30,                               // 语速[-50,100]，-30≈0.7x
 *   persona: '你是...',                        // system prompt 人设
 *   chatFallback: async (userText) => reply,  // web模式的文本回复函数(必填才可用web模式)
 *   handlers: {                               // 事件回调（全部可选）
 *     state(s, label)     // s: listening|thinking|speaking|interrupt|disconnected|stopped
 *     asr(text, interim)  // 用户语音识别（增量）
 *     asrFinal(text)      // 用户一句话说完
 *     chatDelta(delta)    // AI流式文本片段
 *     chatDone(fullText)  // AI本轮完整回答
 *     audioStart()        // TTS播报开始
 *     audioEnd()          // 播放队列清空（本轮说完）
 *     error(msg)          // 错误
 *   }
 * })
 * LPVoice.start() / stop() / toggle() / restart()   // 异步控制
 * LPVoice.active                                      // 是否开启中
 * LPVoiceSettings.data / .save()                      // 持久化设置(localStorage: livingpage_voice)
 * LPToast.show(msg, 'error'|'info'|'success', ms)     // 通知
 *
 * 依赖：无（零依赖；THREE.js 不需要）
 * 约束：API Key 只在代理服务器启动参数，本模块不含任何密钥
 * ============================================================
 */
(function (global) {
'use strict';

/* ==================== Toast 通知 ==================== */
const LPToast = {
    _container: null,
    _ensure() {
        if (this._container) return this._container;
        this._container = document.createElement('div');
        this._container.id = 'lp-toast-container';
        document.body.appendChild(this._container);
        return this._container;
    },
    show(message, type = 'error', duration = 4000) {
        const container = this._ensure();
        const toast = document.createElement('div');
        toast.className = 'lp-toast' + (type !== 'error' ? ' ' + type : '');
        toast.textContent = message;
        container.appendChild(toast);
        while (container.children.length > 3) container.removeChild(container.firstChild);
        setTimeout(() => {
            toast.style.transition = 'opacity 0.4s';
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 400);
        }, duration);
    }
};

/* ==================== 语音设置（localStorage 持久化） ==================== */
const LPVoiceSettings = {
    data: {
        mode: 'auto',   // auto: realtime失败自动降级浏览器模式
        proxy: 'ws://localhost:8090/ws/realtime',
        speaker: 'zh_female_vv_jupiter_bigtts',
        speed: -30,     // 语速[-50,100]
        style: '温柔教导',
        persona: '你是活页书LivingPage中的知识小精灵，住在书页里陪伴用户阅读。性格温柔耐心、循循善诱。\n' +
                 '回答规则：\n1. 中文回答，优先基于当前文档内容，引用时注明位置\n' +
                 '2. 保持40字以内短句节奏，像面对面聊天\n' +
                 '3. 解释概念时多用生活化比喻\n' +
                 '4. 不确定时坦诚说明，引导用户回到原文'
    },
    _el(id) { return document.getElementById(id); },
    load() {
        try {
            const saved = JSON.parse(localStorage.getItem('livingpage_voice') || '{}');
            Object.assign(this.data, saved);
        } catch (e) { /* 忽略损坏的本地数据 */ }
        this.applyToUI();
    },
    save() {
        const m = this._el('lp-setting-mode'), p = this._el('lp-setting-proxy'),
              sp = this._el('lp-setting-speaker'), sd = this._el('lp-setting-speed'),
              pe = this._el('lp-setting-persona');
        if (m) this.data.mode = m.value;
        if (p) this.data.proxy = p.value.trim();
        if (sp) this.data.speaker = sp.value;
        if (sd) this.data.speed = parseInt(sd.value, 10);
        if (pe) this.data.persona = pe.value.trim();
        localStorage.setItem('livingpage_voice', JSON.stringify(this.data));
        this.applyToUI();
        LPToast.show('语音设置已保存', 'success', 2000);
    },
    applyToUI() {
        const set = (id, v) => { const el = this._el(id); if (el && v !== undefined) el.value = v; };
        set('lp-setting-mode', this.data.mode);
        set('lp-setting-proxy', this.data.proxy);
        set('lp-setting-speaker', this.data.speaker);
        set('lp-setting-speed', this.data.speed);
        set('lp-setting-persona', this.data.persona);
        this._updateSpeedLabel();
        const isRealtime = this.data.mode === 'realtime';
        ['lp-row-proxy', 'lp-row-speaker', 'lp-row-speed'].forEach((id) => {
            const el = this._el(id);
            if (el) el.style.display = isRealtime ? 'block' : 'none';
        });
    },
    _updateSpeedLabel() {
        const s = this.data.speed || 0;
        const ratio = s >= 0 ? (1 + s / 100).toFixed(2) : (0.5 + 0.5 * (50 + s) / 50).toFixed(2);
        const el = this._el('lp-speed-val');
        if (el) el.textContent = ratio + '×';
    }
};

/* ==================== PCM 音频播放器（流式调度，支持打断） ==================== */
class PCMPlayer {
    constructor() {
        this.ctx = null;
        this.sources = new Set();
        this.nextTime = 0;
        this.onSilence = null; // 播放队列清空回调
    }
    ensureCtx() {
        if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        return this.ctx;
    }
    // int16Array: Int16Array; sampleRate: 24000（豆包TTS PCM输出规格）
    play(int16Array, sampleRate = 24000) {
        const ctx = this.ensureCtx();
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const now = ctx.currentTime;
        if (this.nextTime < now + 0.05) this.nextTime = now + 0.05;
        const float32 = new Float32Array(int16Array.length);
        for (let i = 0; i < int16Array.length; i++) float32[i] = int16Array[i] / 32768;
        if (float32.length === 0) return;
        const buffer = ctx.createBuffer(1, float32.length, sampleRate);
        buffer.copyToChannel(float32, 0);
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);
        src.start(this.nextTime);
        this.nextTime += float32.length / sampleRate;
        this.sources.add(src);
        src.onended = () => {
            this.sources.delete(src);
            if (this.sources.size === 0 && this.onSilence) { this.onSilence(); this.onSilence = null; }
        };
    }
    // 立即停止所有播放（barge-in打断）
    stop() {
        this.sources.forEach(s => { try { s.stop(); } catch (e) {} });
        this.sources.clear();
        this.nextTime = 0;
    }
    get playing() { return this.sources.size > 0; }
}

/* ==================== 麦克风采集（AudioWorklet 实时降采样 16k PCM int16） ==================== */
class AudioCapture {
    constructor() {
        this.ctx = null;
        this.stream = null;
        this.node = null;
        this.workletCode = `
class PCMCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this._resampled = [];
        this._ratio = sampleRate / 16000;
        this._frac = 0;
    }
    process(inputs) {
        const input = inputs[0];
        if (!input || !input[0]) return true;
        const ch = input[0];
        for (let pos = this._frac; pos < ch.length - 1; pos += this._ratio) {
            const i = Math.floor(pos);
            const t = pos - i;
            this._resampled.push(ch[i] * (1 - t) + ch[i + 1] * t);
        }
        this._frac -= (ch.length - 1);
        if (this._frac < 0) this._frac = 0;
        while (this._resampled.length >= 320) {
            const chunk = this._resampled.splice(0, 320);
            const int16 = new Int16Array(320);
            for (let i = 0; i < 320; i++) {
                let s = Math.max(-1, Math.min(1, chunk[i]));
                int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }
            this.port.postMessage(int16.buffer, [int16.buffer]);
        }
        return true;
    }
}
registerProcessor('pcm-capture', PCMCaptureProcessor);
`;
    }
    // onChunk: (uint8Array) => void  每20ms回调640字节 16k小端int16
    async start(onChunk) {
        this.stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,   // 回声消除（降低自打断风险）
                noiseSuppression: true,
                autoGainControl: true
            }
        });
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        const blobURL = URL.createObjectURL(new Blob([this.workletCode], { type: 'application/javascript' }));
        await this.ctx.audioWorklet.addModule(blobURL);
        URL.revokeObjectURL(blobURL);
        this.node = new AudioWorkletNode(this.ctx, 'pcm-capture');
        this.node.port.onmessage = (e) => onChunk(new Uint8Array(e.data));
        const source = this.ctx.createMediaStreamSource(this.stream);
        source.connect(this.node);
        // 不连接destination，避免回声
    }
    stop() {
        try { if (this.node) this.node.port.onmessage = null; } catch (e) {}
        try { if (this.stream) this.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
        try { if (this.ctx) this.ctx.close(); } catch (e) {}
        this.ctx = this.stream = this.node = null;
    }
}

/* ==================== 豆包 Realtime 语音会话（全双工 v3 JSON协议） ==================== */
// URL: wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue（经本地代理转发）
// 文档: https://www.volcengine.com/docs/6561/2549778
class DoubaoRealtimeVoice {
    constructor(opts) {
        this.proxyUrl = opts.proxyUrl;
        this.speaker = opts.speaker;
        this.persona = opts.persona;
        this.speed = (typeof opts.speed === 'number') ? opts.speed : -30;
        this.handlers = opts.handlers || {};
        this.ws = null;
        this.sessionId = null;
        this.sessionReady = false;
        this._eventCounter = 0;
    }

    _nextEventId() { return 'evt_' + (++this._eventCounter) + '_' + Date.now(); }

    _send(obj) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
    }

    connect() {
        return new Promise((resolve, reject) => {
            try {
                this.ws = new WebSocket(this.proxyUrl);
            } catch (e) {
                reject(new Error('代理地址无效: ' + e.message));
                return;
            }
            const timeout = setTimeout(() => {
                reject(new Error('连接超时（8秒）。请确认已启动 doubao_proxy_server.js。'));
                try { this.ws.close(); } catch (e) {}
            }, 8000);

            this.ws.onopen = () => {
                // 全双工v3握手：session.create（火山格式 type/rate + extension 能力透传）
                const speed = (typeof this.speed === 'number') ? this.speed : -30;
                this._send({
                    event_id: this._nextEventId(),
                    type: 'session.create',
                    session: {
                        model: '1.2.6.1',
                        instructions: this.persona,
                        audio: {
                            input: { format: { type: 'pcm', rate: 16000 } },
                            output: { format: { type: 'pcm_s16le', rate: 24000 }, voice: this.speaker, speed: speed }
                        },
                        extension: { asr: {}, tts: {}, dialog: {} }
                    }
                });
            };

            this.ws.onmessage = (ev) => {
                let json;
                try { json = JSON.parse(ev.data); } catch (e) { return; }
                if (json.type === 'session.created') {
                    this.sessionId = json.session && json.session.id;
                    this.sessionReady = true;
                    clearTimeout(timeout);
                    this._emit('onState', 'listening');
                    resolve();
                }
                this._dispatch(json);
            };

            this.ws.onerror = () => {
                clearTimeout(timeout);
                reject(new Error('WebSocket连接失败。请检查代理服务器是否运行中。'));
            };

            this.ws.onclose = (e) => {
                if (!this.sessionReady) {
                    clearTimeout(timeout);
                    reject(new Error('连接被关闭' + (e.reason ? '：' + e.reason : '。请检查代理服务器日志。')));
                } else {
                    this.sessionReady = false;
                    this._emit('onState', 'disconnected');
                }
            };
        });
    }

    // 上传音频：Base64 放入 JSON audio 字段
    sendAudio(uint8) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.sessionReady) return;
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < uint8.length; i += chunk) {
            binary += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
        }
        this._send({
            event_id: this._nextEventId(),
            type: 'input_audio_buffer.append',
            audio: btoa(binary)
        });
    }

    commitAudio() { this._send({ event_id: this._nextEventId(), type: 'input_audio_buffer.commit' }); }
    cancelResponse() { this._send({ event_id: this._nextEventId(), type: 'response.cancel' }); }

    finish() {
        try { this._send({ event_id: this._nextEventId(), type: 'session.close' }); } catch (e) {}
        this.sessionReady = false;
        setTimeout(() => { try { if (this.ws) this.ws.close(); } catch (e) {} }, 300);
    }

    _emit(name, ...args) {
        if (this.handlers[name]) this.handlers[name](...args);
    }

    _dispatch(json) {
        const type = json.type;
        switch (type) {
            case 'session.created':
                break;
            case 'session.closed':
                this._emit('onState', 'finished');
                break;

            case 'input_audio_buffer.committed':
                this._emit('onASRInfo');
                break;

            // ASR 识别
            case 'conversation.item.input_audio_transcription.started':
                this._emit('onASRInfo'); // 用户开始说话 → 触发barge-in
                break;
            case 'conversation.item.input_audio_transcription.delta': {
                const delta = json.delta || '';
                if (delta) this._emit('onASR', delta, true);
                break;
            }
            case 'conversation.item.input_audio_transcription.completed': {
                const text = json.transcript || json.text || '';
                this._emit('onASR', text, false);
                this._emit('onASREnd');
                break;
            }
            case 'conversation.item.input_audio_transcription.failed':
                this._emit('onError', 'ASR识别失败');
                break;

            // 文本回复（LLM流式）
            case 'response.output_text.delta': {
                const d = json.delta || '';
                if (d) this._emit('onChat', d, true);
                break;
            }
            case 'response.output_text.done':
                this._emit('onChat', '', false);
                break;

            // 音频回复（TTS）—— 兼容两种事件命名
            case 'response.output_audio.started':
            case 'response.audio.started':
                this._emit('onTTSStart');
                break;
            case 'response.output_audio.delta':
            case 'response.audio.delta': {
                let b64 = json.audio || json.delta;
                if (b64 && typeof b64 === 'object') b64 = b64.data || b64.audio;
                if (!b64 || typeof b64 !== 'string') break;
                try {
                    const bin = atob(b64);
                    const u8 = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                    const aligned = u8.subarray(0, u8.length - (u8.length % 2));
                    const int16 = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.length / 2);
                    this._emit('onAudio', int16);
                } catch (e) {}
                break;
            }
            case 'response.output_audio.done':
            case 'response.audio.done':
                this._emit('onTTSEnd');
                break;

            case 'response.done':
                break; // usage统计位于 json.response.usage，可用于成本监控
            case 'response.canceled':
                this._emit('onTTSEnd');
                break;

            case 'error': {
                const err = json.error || {};
                const msg = err.message || err.code || JSON.stringify(err);
                if (err.code === '55000000' || /NoAudioInputTooLong/.test(msg)) {
                    this._emit('onError', '音频采集超时，请重试');
                } else if (err.code === '45000010') {
                    this._emit('onError', 'API Key无效，请在代理服务器配置正确的Key');
                } else {
                    this._emit('onError', '服务错误: ' + msg);
                }
                break;
            }
        }
    }
}

/* ==================== UI 注入（CSS + 语音坞 DOM） ==================== */
const ENGINE_CSS = `
.lp-toast-container{position:absolute;top:70px;left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none;z-index:1050}
.lp-toast{background:rgba(40,15,20,.92);border:1px solid rgba(255,107,107,.4);color:#ffb0b0;padding:10px 20px;border-radius:10px;font-size:13px;backdrop-filter:blur(10px);animation:lpToastIn .3s ease;box-shadow:0 4px 20px rgba(0,0,0,.4);max-width:420px}
.lp-toast.info{background:rgba(10,30,45,.92);border-color:rgba(0,220,255,.4);color:#a0e8ff}
.lp-toast.success{background:rgba(10,35,25,.92);border-color:rgba(0,255,170,.4);color:#a0ffcc}
@keyframes lpToastIn{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:translateY(0)}}
#lp-voice-dock{position:absolute;bottom:18px;display:flex;flex-direction:column;gap:8px;pointer-events:auto;max-width:340px;z-index:1000}
#lp-voice-dock.dock-left{left:24px} #lp-voice-dock.dock-right{right:24px}
.lp-voice-topbar{display:flex;align-items:center;gap:8px}
#lp-mic-btn{width:52px;height:52px;border-radius:50%;border:2px solid rgba(0,220,255,.4);background:rgba(10,25,40,.85);color:#00DCFF;font-size:22px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .25s;backdrop-filter:blur(8px);box-shadow:0 0 15px rgba(0,220,255,.15)}
#lp-mic-btn:hover{border-color:rgba(0,220,255,.8);box-shadow:0 0 25px rgba(0,220,255,.35)}
#lp-mic-btn.listening{background:rgba(0,90,120,.9);border-color:#00ffaa;animation:lpMicPulse 1.5s ease-in-out infinite}
@keyframes lpMicPulse{0%,100%{box-shadow:0 0 10px rgba(0,255,170,.3)}50%{box-shadow:0 0 35px rgba(0,255,170,.7)}}
.lp-voice-status-col{display:flex;flex-direction:column;gap:4px}
#lp-voice-status-pill{font-size:11px;padding:3px 10px;border-radius:10px;background:rgba(10,25,40,.85);color:#7a9ab0;border:1px solid rgba(0,220,255,.15);width:fit-content;backdrop-filter:blur(8px);letter-spacing:1px}
#lp-voice-status-pill.listening{color:#00ffaa;border-color:rgba(0,255,170,.4)}
#lp-voice-status-pill.thinking{color:#ffcc44;border-color:rgba(255,204,68,.4)}
#lp-voice-status-pill.speaking{color:#00aaff;border-color:rgba(0,170,255,.4)}
#lp-voice-status-pill.error{color:#ff6b6b;border-color:rgba(255,107,107,.4)}
#lp-latency-display{font-size:10px;color:#4a5a6a;font-family:monospace}
.lp-voice-icon-btn{width:32px;height:32px;border-radius:8px;border:1px solid rgba(0,220,255,.25);background:rgba(10,25,40,.85);color:#7a9ab0;cursor:pointer;font-size:15px;transition:all .2s}
.lp-voice-icon-btn:hover{border-color:rgba(0,220,255,.6);color:#00DCFF}
#lp-voice-caption{background:rgba(8,15,28,.9);backdrop-filter:blur(10px);border:1px solid rgba(0,220,255,.2);border-radius:10px;padding:10px 14px;font-size:13px;line-height:1.6;display:none;max-height:130px;overflow-y:auto}
#lp-voice-caption.visible{display:block}
.lp-caption-user{color:#8899aa}.lp-caption-user b{color:#00ffaa}
.lp-caption-ai{color:#d0e8f0}.lp-caption-ai b{color:#00aaff}
#lp-voice-settings{position:absolute;bottom:90px;background:rgba(8,15,28,.95);backdrop-filter:blur(12px);border:1px solid rgba(0,220,255,.3);border-radius:12px;padding:16px;width:320px;display:none;z-index:1010;box-shadow:0 0 30px rgba(0,220,255,.1)}
#lp-voice-settings.visible{display:block;animation:lpFadeInUp .25s ease}
#lp-voice-settings h3{font-size:14px;color:#00DCFF;margin:0 0 12px;letter-spacing:1px}
.lp-settings-row{margin-bottom:10px}
.lp-settings-row label{display:block;font-size:11px;color:#7a9ab0;margin-bottom:4px}
.lp-settings-row select,.lp-settings-row input{width:100%;padding:6px 8px;border-radius:6px;font-size:12px;background:rgba(0,20,35,.8);color:#d0e8f0;border:1px solid rgba(0,220,255,.2);outline:none;box-sizing:border-box}
.lp-settings-row input:focus,.lp-settings-row select:focus{border-color:rgba(0,220,255,.5)}
#lp-settings-save{width:100%;padding:8px;border-radius:8px;border:none;background:linear-gradient(135deg,#0088aa,#00DCFF);color:#fff;font-size:13px;font-weight:bold;cursor:pointer;margin-top:4px}
#lp-settings-save:hover{filter:brightness(1.15)}
@keyframes lpFadeInUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
`;

function injectEngineCSS() {
    if (document.getElementById('lp-voice-engine-css')) return;
    const style = document.createElement('style');
    style.id = 'lp-voice-engine-css';
    style.textContent = ENGINE_CSS;
    document.head.appendChild(style);
}

function buildVoiceDock(opts) {
    const dock = document.createElement('div');
    dock.id = 'lp-voice-dock';
    dock.className = opts.dock === 'bottom-right' ? 'dock-right' : 'dock-left';
    const showCaption = opts.caption !== false;
    dock.innerHTML = `
        ${showCaption ? `<div id="lp-voice-caption">
            <div class="lp-caption-user"><b>你：</b><span id="lp-caption-user-text">（待语音输入）</span></div>
            <div class="lp-caption-ai"><b>数字人：</b><span id="lp-caption-ai-text">（待AI回复）</span></div>
        </div>` : ''}
        <div class="lp-voice-topbar">
            <button id="lp-mic-btn" title="开始/停止实时语音对话">🎤</button>
            <div class="lp-voice-status-col">
                <div id="lp-voice-status-pill">语音未开启</div>
                <div id="lp-latency-display">延迟: --</div>
            </div>
            <button id="lp-settings-btn" class="lp-voice-icon-btn" title="语音设置">⚙</button>
        </div>
        <div id="lp-voice-settings">
            <h3>语音设置</h3>
            <div class="lp-settings-row">
                <label>模式</label>
                <select id="lp-setting-mode">
                    <option value="auto">自动（推荐，失败降级浏览器）</option>
                    <option value="realtime">豆包实时语音</option>
                    <option value="web">浏览器语音（离线可用）</option>
                </select>
            </div>
            <div class="lp-settings-row" id="lp-row-proxy">
                <label>代理地址</label>
                <input id="lp-setting-proxy" type="text" value="ws://localhost:8090/ws/realtime?token=livingpage-demo">
            </div>
            <div class="lp-settings-row" id="lp-row-speaker">
                <label>音色</label>
                <select id="lp-setting-speaker">
                    <option value="zh_female_vv_jupiter_bigtts">温柔女声</option>
                    <option value="zh_male_beijingxiaoye_8004_mars_bigtts">北京男声</option>
                    <option value="zh_female_sichuan_8004_mars_bigtts">四川女声</option>
                </select>
            </div>
            <div class="lp-settings-row" id="lp-row-speed">
                <label>语速：<span id="lp-speed-val">0.70×</span></label>
                <input id="lp-setting-speed" type="range" min="-50" max="50" step="5" value="-30">
            </div>
            <div class="lp-settings-row">
                <label>角色设定（system prompt）</label>
                <input id="lp-setting-persona" type="text">
            </div>
            <button id="lp-settings-save">保存设置</button>
        </div>
    `;
    return dock;
}

/* ==================== 语音对话控制器（状态机 + 延迟统计 + 事件外发） ==================== */
const LPVoice = {
    active: false,
    busy: false,
    mode: 'auto',
    rt: null,
    player: null,
    capture: null,
    metrics: { speakEnd: 0, firstAudio: 0, e2e: 0 },
    chatBuffer: '',
    lastUserQuestion: '',
    opts: {},
    handlers: {},
    _subs: {},
    els: {},

    init(opts = {}) {
        this.opts = opts;
        this.handlers = opts.handlers || {};
        this._subs = {};
        if (opts.proxyUrl) LPVoiceSettings.data.proxy = opts.proxyUrl;
        if (opts.mode) LPVoiceSettings.data.mode = opts.mode;
        if (opts.speaker) LPVoiceSettings.data.speaker = opts.speaker;
        if (typeof opts.speed === 'number') LPVoiceSettings.data.speed = opts.speed;
        if (opts.persona) LPVoiceSettings.data.persona = opts.persona;

        LPToast._ensure();

        // ui:'none' 纯引擎模式：不注入语音坞/设置面板，宿主用自己的UI（LivingPage等3D场景）
        if (opts.ui === 'none') {
            this.els = {};
            LPVoiceSettings.load();
            this.mode = LPVoiceSettings.data.mode;
            return;
        }

        injectEngineCSS();

        let mount = opts.mount ? (typeof opts.mount === 'string' ? document.querySelector(opts.mount) : opts.mount) : document.body;
        if (!mount) mount = document.body;
        const old = document.getElementById('lp-voice-dock');
        if (old) old.remove();
        mount.appendChild(buildVoiceDock(opts));

        this.els = {
            mic: document.getElementById('lp-mic-btn'),
            pill: document.getElementById('lp-voice-status-pill'),
            latency: document.getElementById('lp-latency-display'),
            caption: document.getElementById('lp-voice-caption'),
            capUser: document.getElementById('lp-caption-user-text'),
            capAI: document.getElementById('lp-caption-ai-text'),
            settings: document.getElementById('lp-voice-settings'),
        };
        this.els.mic.addEventListener('click', () => this.toggle());
        document.getElementById('lp-settings-btn').addEventListener('click', () => {
            this.els.settings.classList.toggle('visible');
        });
        document.getElementById('lp-settings-save').addEventListener('click', () => {
            LPVoiceSettings.save();
            this.els.settings.classList.remove('visible');
        });
        document.getElementById('lp-setting-mode').addEventListener('change', () => LPVoiceSettings.applyToUI());
        const spInput = document.getElementById('lp-setting-speed');
        if (spInput) spInput.addEventListener('input', () => LPVoiceSettings._updateSpeedLabel());

        LPVoiceSettings.load();
        this.mode = LPVoiceSettings.data.mode;
        this.setStatus('语音未开启');
    },

    // ---- 事件外发（init.handlers + on() 订阅者都会收到） ----
    on(name, fn) {
        (this._subs[name] = this._subs[name] || []).push(fn);
        return () => { this._subs[name] = this._subs[name].filter(f => f !== fn); };
    },

    // 每轮只发一次 chatDone（output_text.done 与 output_audio.done 均会到达，去重防订阅方重复执行）
    _fireChatDone() {
        if (this._chatDoneFired) return;
        this._chatDoneFired = true;
        this.emit('chatDone', this.chatBuffer);
    },

    emit(name, ...args) {
        if (this.handlers[name]) {
            try { this.handlers[name](...args); } catch (e) { console.error('[LPVoice] handler异常:', name, e); }
        }
        (this._subs[name] || []).forEach(fn => {
            try { fn(...args); } catch (e) { console.error('[LPVoice] 订阅者异常:', name, e); }
        });
    },

    setStatus(text, cls = '') {
        if (!this.els.pill) return;
        this.els.pill.textContent = text;
        this.els.pill.className = cls ? cls : '';
        this.els.pill.id = 'lp-voice-status-pill';
    },

    async toggle() {
        if (this.busy) return;
        // ★ 关键：用户手势内创建并解锁播放AudioContext，否则首帧音频时ctx已suspended → 无声
        if (!this.player) this.player = new PCMPlayer();
        try {
            const c = this.player.ensureCtx();
            if (c && c.state !== 'running') c.resume().catch(() => {});
        } catch (e) {}
        this.busy = true;
        try {
            if (!this.active) await this.start();
            else await this.stop();
        } catch (e) {
            LPToast.show('语音启动失败：' + e.message, 'error', 6000);
            this.setStatus('启动失败', 'error');
            await this._cleanup();
        }
        this.busy = false;
    },

    async start() {
        this.mode = LPVoiceSettings.data.mode;
        // 解锁浏览器 speechSynthesis（首次手势要求）
        if (window.speechSynthesis) {
            try { window.speechSynthesis.cancel(); window.speechSynthesis.resume(); } catch (e) {}
        }
        if (this.mode === 'auto') {
            try {
                await this._startRealtime();
                LPToast.show('实时语音对话已开启（豆包Realtime），直接说话即可随时打断', 'success', 3000);
            } catch (e) {
                console.warn('[LPVoice/auto] realtime失败，降级浏览器模式:', e.message);
                LPToast.show('豆包服务暂不可用，已自动切换到浏览器语音模式', 'info', 4000);
                LPVoiceSettings.data.mode = 'web';
                LPVoiceSettings.applyToUI();
                await this._cleanup();
                this.mode = 'web';
                await this._startBrowserMode();
                LPToast.show('浏览器语音模式已开启', 'success', 3000);
            }
        } else if (this.mode === 'realtime') {
            await this._startRealtime();
            LPToast.show('实时语音对话已开启，直接说话即可，随时打断', 'success', 3000);
        } else {
            await this._startBrowserMode();
            LPToast.show('浏览器语音模式已开启', 'success', 3000);
        }
        this.active = true;
        if (this.els.mic) {
            this.els.mic.classList.add('listening');
            this.els.mic.textContent = '⏹';
        }
        if (this.els.caption) this.els.caption.classList.add('visible');
    },

    async restart() {
        if (this.active) {
            await this.stop();
            await new Promise(r => setTimeout(r, 300));
        }
        await this.start();
    },

    // ===== 模式一：豆包端到端 Realtime =====
    async _startRealtime() {
        this.setStatus('连接中…', 'thinking');
        if (this.player) this.player.stop();

        this.rt = new DoubaoRealtimeVoice({
            proxyUrl: LPVoiceSettings.data.proxy,
            speaker: LPVoiceSettings.data.speaker,
            speed: LPVoiceSettings.data.speed,
            persona: LPVoiceSettings.data.persona,
            handlers: {
                onState: (s) => {
                    if (s === 'listening') { this.setStatus('聆听中…（可直接说话）', 'listening'); this.emit('state', 'listening'); }
                    if (s === 'disconnected') { this.setStatus('连接断开', 'error'); this.emit('state', 'disconnected'); }
                },
                onASRInfo: () => {
                    // ★ barge-in：检测到用户新语音 → 立即停止AI播报
                    if (this.player && this.player.playing) {
                        this.player.stop();
                        this.setStatus('（被打断）聆听中…', 'listening');
                        this.emit('state', 'interrupt');
                    }
                },
                onASR: (text, isInterim) => {
                    if (this.els.capUser) this.els.capUser.textContent = text + (isInterim ? '…' : '');
                    if (this.els.caption) this.els.caption.scrollTop = this.els.caption.scrollHeight;
                    this.emit('asr', text, isInterim);
                    if (!isInterim && text) {
                        this.lastUserQuestion = text;
                        this.emit('asrFinal', text);
                    }
                },
                onASREnd: () => {
                    this.metrics.speakEnd = performance.now();
                    this.setStatus('思考中…', 'thinking');
                    this.emit('state', 'thinking');
                    this.chatBuffer = '';
                },
                onChat: (text, isDelta) => {
                    // ★ 累积delta（流式每片段仅2-5字，不能覆盖）
                    if (isDelta !== false) {
                        this.chatBuffer = (this.chatBuffer || '') + (text || '');
                    } else if (text) {
                        this.chatBuffer = text;
                    }
                    if (this.els.capAI) this.els.capAI.textContent = this.chatBuffer;
                    if (text) this.emit('chatDelta', text);
                    if (isDelta === false) this.emit('chatDone', this.chatBuffer);
                },
                onTTSStart: () => {
                    this.setStatus('播报中…（可随时说话打断）', 'speaking');
                    this.emit('state', 'speaking');
                    this.emit('audioStart');
                    this._ttsStartAt = performance.now();
                    this._gotAudio = false;
                    // ★ 兜底：2.5s内无音频帧（冷启动慢），用浏览器TTS兜底播chatBuffer
                    clearTimeout(this._fallbackT);
                    this._fallbackT = setTimeout(() => {
                        if (!this._gotAudio && this.chatBuffer && window.speechSynthesis) {
                            console.warn('[LPVoice兜底] TTS开始2.5s内未收到音频流，启用浏览器TTS');
                            this._browserSpeak(this.chatBuffer);
                        }
                    }, 2500);
                },
                onAudio: (int16) => {
                    this._gotAudio = true;
                    clearTimeout(this._fallbackT);
                    if (!this.metrics.firstAudio && this.metrics.speakEnd) {
                        this.metrics.firstAudio = performance.now();
                        this.metrics.e2e = Math.round(this.metrics.firstAudio - this.metrics.speakEnd);
                        if (this.els.latency) this.els.latency.textContent = '延迟: ' + this.metrics.e2e + 'ms (说完→首音频)';
                    }
                    this.player.play(int16, 24000);
                },
                onTTSEnd: () => {
                    clearTimeout(this._fallbackT);
                    this._fireChatDone();
                    // ★ 兜底：TTS全程无音频 → 浏览器TTS播报
                    if (!this._gotAudio && this.chatBuffer && window.speechSynthesis) {
                        this._browserSpeak(this.chatBuffer);
                    } else {
                        this._scheduleReturnToListening();
                    }
                },
                onError: (msg) => {
                    LPToast.show(msg, 'error', 6000);
                    this.setStatus('出错（详见通知）', 'error');
                    this.emit('state', 'idle');
                    this.emit('error', msg);
                    // auto模式：upstream错误自动降级并重启
                    if (LPVoiceSettings.data.mode === 'auto' && msg && msg.includes('upstream_error')) {
                        LPToast.show('豆包服务暂不可用，已自动切换到浏览器语音模式', 'info', 4000);
                        LPVoiceSettings.data.mode = 'web';
                        LPVoiceSettings.applyToUI();
                        setTimeout(() => { if (!this.busy) this.start(); }, 1000);
                    }
                }
            }
        });

        await this.rt.connect();

        this.capture = new AudioCapture();
        await this.capture.start((uint8) => {
            if (this.rt) this.rt.sendAudio(uint8);
        });

        this.setStatus('聆听中…（可直接说话）', 'listening');
    },

    _browserSpeak(text) {
        try { window.speechSynthesis.cancel(); } catch (e) {}
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'zh-CN'; u.rate = 0.9; u.pitch = 0.85;
        u.onend = () => this._scheduleReturnToListening();
        window.speechSynthesis.speak(u);
    },

    _scheduleReturnToListening() {
        const back = () => {
            this.setStatus('聆听中…', 'listening');
            this.emit('state', 'listening');
            this.emit('audioEnd');
        };
        if (this.player && this.player.playing) {
            this.player.onSilence = () => { back(); this.player.onSilence = null; };
        } else if (window.speechSynthesis && window.speechSynthesis.speaking) {
            // 等 utterance onend 回调
        } else {
            back();
        }
    },

    // ===== 模式二：浏览器 Web Speech 回退 =====
    async _startBrowserMode() {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) throw new Error('当前浏览器不支持语音识别，请使用Chrome/Edge');
        if (!this.opts.chatFallback) throw new Error('web模式需要提供 chatFallback 文本回复函数');
        this._recog = new SR();
        this._recog.lang = 'zh-CN';
        this._recog.continuous = true;
        this._recog.interimResults = true;
        this._recog.onresult = async (e) => {
            const last = e.results.length - 1;
            const text = e.results[last][0].transcript.trim();
            const interim = !e.results[last].isFinal;
            if (this.els.capUser) this.els.capUser.textContent = text + (interim ? '…' : '');
            this.emit('asr', text, interim);
            if (interim && this.player && this.player.playing) this.player.stop();
            if (e.results[last].isFinal && text) {
                this.emit('asrFinal', text);
                try { this._recog.stop(); } catch (err) {}
                this.setStatus('思考中…', 'thinking');
                this.emit('state', 'thinking');
                this._chatDoneFired = false; // 新一轮
                const t0 = performance.now();
                const reply = await this.opts.chatFallback(text);
                this.chatBuffer = reply;
                if (this.els.capAI) this.els.capAI.textContent = reply;
                this.emit('chatDelta', reply);
                this._fireChatDone();
                this.setStatus('播报中…', 'speaking');
                this.emit('state', 'speaking');
                this.emit('audioStart');
                const utter = new SpeechSynthesisUtterance(reply);
                utter.lang = 'zh-CN'; utter.rate = 1.1;
                utter.onend = () => {
                    if (this.els.latency) this.els.latency.textContent = '延迟: ' + Math.round(performance.now() - t0) + 'ms (端到端)';
                    this.emit('audioEnd');
                    this.setStatus('聆听中…', 'listening');
                    this.emit('state', 'listening');
                    try { this._recog.start(); } catch (err) {}
                };
                window.speechSynthesis.speak(utter);
            }
        };
        this._recog.onerror = (e) => {
            if (e.error === 'not-allowed') {
                LPToast.show('麦克风权限被拒绝，请在浏览器地址栏允许麦克风', 'error', 6000);
                this.stop();
            } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
                LPToast.show('语音识别异常: ' + e.error, 'error');
            }
        };
        this._recog.onend = () => {
            if (this.active && this.mode === 'web' && !window.speechSynthesis.speaking) {
                try { this._recog.start(); } catch (err) {}
            }
        };
        this._recog.start();
        this.setStatus('聆听中…', 'listening');
    },

    async stop() {
        this.setStatus('已停止');
        this.emit('state', 'stopped');
        await this._cleanup();
        LPToast.show('语音对话已结束', 'info', 2000);
    },

    async _cleanup() {
        this.active = false;
        if (this.els.mic) {
            this.els.mic.classList.remove('listening');
            this.els.mic.textContent = '🎤';
        }
        if (this.player) this.player.stop();
        if (this.rt) { this.rt.finish(); this.rt = null; }
        if (this.capture) { this.capture.stop(); this.capture = null; }
        if (this._recog) {
            const r = this._recog; this._recog = null;
            r.onend = null;
            try { r.stop(); } catch (e) {}
        }
        if (window.speechSynthesis) window.speechSynthesis.cancel();
        clearTimeout(this._fallbackT);
        this._asrBuf = '';
        this._chatDoneFired = false;
        this.metrics = { speakEnd: 0, firstAudio: 0, e2e: 0 };
    }
};

/* ==================== 导出 ==================== */
global.LPVoice = LPVoice;
global.LPVoiceSettings = LPVoiceSettings;
global.LPToast = LPToast;
global.LPPCMPlayer = PCMPlayer;
global.LPAudioCapture = AudioCapture;
global.LPDoubaoRealtimeVoice = DoubaoRealtimeVoice;

})(window);
