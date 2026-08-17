/**
 * ============================================================
 * LivingPage 数字人 UI 模块 (lp-companion.js)  v1.0
 * ============================================================
 * 职责：1) LPBubble 数字人气泡（打字机逐字显示 + 3D锚点屏幕投影定位）
 *       2) LPPersona 角色设定工作台（人设模板/语速试听/音色上传校验/应用重启）
 *
 * 【即插即用】自动注入所需 DOM 与 CSS，宿主页面零准备。
 *
 * ------------------ 接口契约 ------------------
 * // 气泡（两种锚定方式二选一）
 * LPBubble.init({
 *   getAnchor: () => THREE.Object3D | null,  // 方式A：返回3D锚点（数字人模型/Group）
 *   anchorHeight: 1.9,                       // 锚点上方偏移（头顶）
 *   fixedPos: { x: 200, y: 300 }             // 方式B：固定屏幕坐标（无3D场景时）
 * })
 * LPBubble.say(text, isDelta)  // isDelta=true 流式增量片段（推荐接 LPVoice chatDelta）
 * LPBubble.finish()            // 立即完整显示，6秒后淡出
 * LPBubble.hide()              // 立即隐藏
 * LPBubble.update(camera)      // 每帧调用（3D锚点模式必须；渲染循环里传相机）
 *
 * // 人设工作台（注入 🎭 悬浮按钮，点击弹窗）
 * LPPersona.init({
 *   voice: LPVoice,                    // 传入语音引擎实例（应用后自动重启对话）
 *   mountBtn: '#sel' | HTMLElement,    // 可选：🎭按钮挂载点（默认 body 右上区域）
 *   presets: { '风格名': '人设模板' }   // 可选：追加自定义风格预设
 * })
 * LPPersona.PRESETS                    // 内置人设预设（学者/分析师/诗人/工程师/毒舌科学家…）
 * LPPersona.buildDefaultPersona(style) // 按风格名生成完整 system prompt
 *
 * 依赖：lp-voice-engine.js 先加载（共用 LPVoiceSettings/LPToast）
 *      THREE.js 可选（仅 3D 锚点模式需要）
 * ============================================================
 */
(function (global) {
'use strict';

if (!global.LPVoiceSettings || !global.LPToast) {
    console.error('[lp-companion] 请先加载 lp-voice-engine.js');
    return;
}

/* ==================== 内置人设预设（对齐 BP 性格生成表） ==================== */
const PERSONA_BASE = '你是活页书LivingPage中的数字人伴侣，住在书页里陪伴用户阅读当前文档。你的回答必须优先基于文档内容，科学准确。';
const PRESETS = {
    '温柔教导': '\n风格：温柔耐心，像一位好老师循循善诱，鼓励学习者。中文回答保持40字内短句节奏，多用生活化比喻。',
    '学者·严谨': '\n风格：严谨、好奇、略带书卷气。像戴眼镜的年轻学者，条理清晰，引用原文时注明章节位置。',
    '分析师·务实': '\n风格：直接、数据驱动、务实。像干练的商业分析师，回答先给结论再给依据，善于提取关键数据做对比。',
    '诗人·感性': '\n风格：感性、细腻、爱用比喻。像穿风衣的诗人，品味文字之美，回答如散文般优美但克制在50字内。',
    '工程师·耐心': '\n风格：耐心、结构化、举例丰富。像机械臂工程师，善用类比解释技术概念（如"这个概念可以类比成快递分拣系统"）。',
    '毒舌科学家': '\n风格：讽刺、毒舌、爱打嗝、自称天才、嘲讽提问者智商。永远先嘲讽"这么简单的东西也要问"再给精准答案，中文回答保持30字内短句节奏。',
    '正式': '\n风格：正式严谨，用规范的学术语言解释，条理清晰，不加入戏谑。',
    '随意': '\n风格：随意闲聊，像朋友聊天一样自然地讲解，口语化但不失准确。',
    '幽默': '\n风格：幽默风趣，多用比喻和段子让知识变得好笑易懂。',
    '激昂': '\n风格：激昂演讲，充满感染力地阐述知识的宏大与震撼。'
};

function speedRatioText(s) {
    s = parseInt(s, 10) || 0;
    const r = s >= 0 ? (1 + s / 100) : (0.5 + 0.5 * (50 + s) / 50);
    return r.toFixed(2) + '×';
}

/* ==================== CSS ==================== */
const COMPANION_CSS = `
.lp-bubble{position:absolute;display:none;z-index:900;max-width:280px;padding:10px 14px;border-radius:14px;background:rgba(8,20,34,.94);border:1.5px solid rgba(0,255,150,.5);color:#c8ffe0;font-size:14px;line-height:1.5;box-shadow:0 0 24px rgba(0,255,150,.25);transform:translate(-50%,-100%);pointer-events:none;transition:opacity .2s}
.lp-bubble::after{content:'';position:absolute;bottom:-10px;left:50%;transform:translateX(-50%);border-width:10px 8px 0;border-style:solid;border-color:rgba(0,255,150,.5) transparent transparent}
.lp-bubble.visible{display:block;animation:lpBubblePop .25s ease}
@keyframes lpBubblePop{from{opacity:0;transform:translate(-50%,-90%) scale(.9)}to{opacity:1;transform:translate(-50%,-100%) scale(1)}}
#lp-persona-btn{position:absolute;top:70px;right:18px;width:40px;height:40px;border-radius:10px;border:1px solid rgba(0,220,255,.3);background:rgba(10,25,40,.85);color:#7a9ab0;cursor:pointer;font-size:19px;transition:all .2s;z-index:1000;backdrop-filter:blur(8px)}
#lp-persona-btn:hover{border-color:rgba(0,220,255,.7);color:#00DCFF}
.lp-workbench{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%) scale(.96);width:440px;max-height:88vh;overflow:hidden;display:none;z-index:1060;background:rgba(10,18,32,.97);backdrop-filter:blur(16px);border:1px solid rgba(0,220,255,.4);border-radius:16px;box-shadow:0 16px 60px rgba(0,0,0,.6),0 0 40px rgba(0,220,255,.15);flex-direction:column}
.lp-workbench.visible{display:flex;animation:lpWbIn .25s ease}
@keyframes lpWbIn{from{opacity:0;transform:translate(-50%,-48%)}to{opacity:1;transform:translate(-50%,-50%)}}
.lp-wb-header{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid rgba(0,220,255,.15)}
.lp-wb-header h2{font-size:16px;color:#00DCFF;margin:0;letter-spacing:1px}
.lp-wb-close{background:none;border:none;color:#7a9ab0;font-size:18px;cursor:pointer;padding:4px 8px}
.lp-wb-close:hover{color:#ff7070}
.lp-wb-body{padding:16px 20px;overflow-y:auto}
.lp-wb-section{margin-bottom:18px}
.lp-wb-label{display:block;font-size:12px;color:#9ad;margin-bottom:8px;font-weight:bold}
.lp-wb-speed-row{display:flex;align-items:center;gap:12px;margin-bottom:8px}
.lp-wb-speed-row input[type=range]{flex:1;accent-color:#00DCFF}
.lp-wb-speed-val{font-size:13px;color:#00DCFF;min-width:44px;text-align:right;font-variant-numeric:tabular-nums}
.lp-wb-section select,.lp-wb-section textarea{width:100%;padding:8px 10px;border-radius:8px;font-size:13px;background:rgba(0,20,35,.85);color:#d0e8f0;border:1px solid rgba(0,220,255,.2);outline:none;resize:vertical;font-family:inherit;box-sizing:border-box}
.lp-wb-section select:focus,.lp-wb-section textarea:focus{border-color:rgba(0,220,255,.5)}
.lp-wb-btn{padding:9px 16px;border-radius:8px;font-size:13px;border:none;cursor:pointer;font-weight:bold}
.lp-wb-btn-primary{background:linear-gradient(135deg,#0088aa,#00DCFF);color:#fff;flex:1}
.lp-wb-btn-primary:hover{filter:brightness(1.15)}
.lp-wb-btn-ghost{background:rgba(0,220,255,.1);color:#00DCFF;border:1px solid rgba(0,220,255,.3)}
.lp-wb-btn-ghost:hover{background:rgba(0,220,255,.2)}
.lp-wb-upload{border:1.5px dashed rgba(0,220,255,.3);border-radius:10px;padding:14px;display:flex;flex-direction:column;align-items:center;gap:8px}
.lp-wb-upload:hover{border-color:rgba(0,220,255,.6);background:rgba(0,220,255,.05)}
.lp-wb-upload-info{font-size:11px;color:#5a7a8a}
.lp-wb-upload-status{font-size:12px;margin-top:8px;min-height:16px}
.lp-wb-upload-status.ok{color:#6fffa0}
.lp-wb-upload-status.err{color:#ff8080}
.lp-wb-footer{display:flex;align-items:center;gap:12px;padding:14px 20px;border-top:1px solid rgba(0,220,255,.15)}
.lp-wb-status{font-size:12px;color:#9ad}
`;

function injectCompanionCSS() {
    if (document.getElementById('lp-companion-css')) return;
    const style = document.createElement('style');
    style.id = 'lp-companion-css';
    style.textContent = COMPANION_CSS;
    document.head.appendChild(style);
}

/* ==================== LPBubble 数字人气泡 ==================== */
const LPBubble = {
    bubble: null,
    bubbleText: null,
    fullText: '',
    shownLen: 0,
    timer: null,
    lastUpdate: 0,
    // 锚定配置
    getAnchor: null,       // () => THREE.Object3D | null
    anchorHeight: 1.9,     // 锚点头顶偏移
    fixedPos: null,        // {x, y} 固定屏幕坐标模式

    init(opts = {}) {
        this.getAnchor = opts.getAnchor || null;
        this.anchorHeight = opts.anchorHeight || 1.9;
        this.fixedPos = opts.fixedPos || null;
        this.fullText = '';
        this.shownLen = 0;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }

        // useExistingDom: 复用宿主已有气泡DOM（如 LivingPage 的 #rick-bubble），样式随宿主
        if (opts.useExistingDom) {
            const el = typeof opts.useExistingDom === 'string' ? document.querySelector(opts.useExistingDom) : opts.useExistingDom;
            if (el) {
                this.bubble = el;
                this.bubbleText = el.querySelector('#rick-bubble-text') || el.querySelector('.lp-bubble-text') || el.firstElementChild || el;
                return;
            }
        }

        injectCompanionCSS();
        let old = document.getElementById('lp-bubble');
        if (old) old.remove();
        this.bubble = document.createElement('div');
        this.bubble.id = 'lp-bubble';
        this.bubble.className = 'lp-bubble';
        this.bubble.innerHTML = '<div id="lp-bubble-text"></div>';
        document.body.appendChild(this.bubble);
        this.bubbleText = document.getElementById('lp-bubble-text');
    },

    // 流式文本：isDelta=true 增量append（打字机持续追赶，不重启timer，修复闪退）
    say(text, isDelta) {
        if (!this.bubble) this.init();
        if (isDelta !== false) {
            this.fullText += (text || '');
        } else if (text) {
            this.fullText = text;
        }
        this.bubble.classList.add('visible');
        if (this.timer) return; // timer在跑，仅更新目标
        const cps = 28; // 每秒约28字
        this.timer = setInterval(() => {
            if (this.shownLen < this.fullText.length) {
                this.shownLen++;
                this.bubbleText.textContent = this.fullText.slice(0, this.shownLen);
                this.lastUpdate = performance.now();
            } else if (performance.now() - this.lastUpdate > 1500) {
                // 追平且1.5s无新delta才停（避免提前停摆）
                clearInterval(this.timer);
                this.timer = null;
            }
        }, 1000 / cps);
    },

    // 完整显示，6秒后淡出
    finish() {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        this.shownLen = this.fullText.length;
        if (this.bubbleText) this.bubbleText.textContent = this.fullText;
        if (!this.bubble) return;
        clearTimeout(this._hideT);
        this._hideT = setTimeout(() => this.bubble.classList.remove('visible'), 6000);
    },

    hide() {
        if (this.bubble) this.bubble.classList.remove('visible');
    },

    reset() {
        this.fullText = '';
        this.shownLen = 0;
        if (this.bubbleText) this.bubbleText.textContent = '';
        this.hide();
    },

    // 每帧调用：3D锚点 → 屏幕投影定位（fixedPos 模式无需调用）
    update(camera) {
        if (!this.bubble) return;
        if (!this.bubble.classList.contains('visible')) return;
        if (this.fixedPos) {
            this.bubble.style.opacity = '1';
            this.bubble.style.left = this.fixedPos.x + 'px';
            this.bubble.style.top = this.fixedPos.y + 'px';
            return;
        }
        if (!camera || !this.getAnchor || typeof THREE === 'undefined') return;
        const target = this.getAnchor();
        if (!target) return;
        const pos = this._v3 || (this._v3 = new THREE.Vector3()); // 复用向量，避免每帧GC
        pos.set(0, 0, 0);
        target.getWorldPosition(pos);
        pos.y += this.anchorHeight;
        pos.project(camera);
        if (pos.z > 1) { this.bubble.style.opacity = '0'; return; } // 背面不显示
        const x = (pos.x * 0.5 + 0.5) * window.innerWidth;
        const y = (-pos.y * 0.5 + 0.5) * window.innerHeight;
        this.bubble.style.opacity = '1';
        this.bubble.style.left = x + 'px';
        this.bubble.style.top = y + 'px';
    }
};

/* ==================== LPPersona 角色设定工作台 ==================== */
const LPPersona = {
    PRESETS: PRESETS,
    voice: null,

    buildDefaultPersona(style) {
        return PERSONA_BASE + (PRESETS[style] || PRESETS['温柔教导']);
    },

    init(opts = {}) {
        this.voice = opts.voice || (global.LPVoice || null);
        if (opts.presets) Object.assign(PRESETS, opts.presets);

        injectCompanionCSS();

        // 🎭 悬浮按钮
        let btnMount = opts.mountBtn ? (typeof opts.mountBtn === 'string' ? document.querySelector(opts.mountBtn) : opts.mountBtn) : null;
        let oldBtn = document.getElementById('lp-persona-btn');
        if (oldBtn) oldBtn.remove();
        const btn = document.createElement('button');
        btn.id = 'lp-persona-btn';
        btn.title = '角色设定工作台';
        btn.textContent = '🎭';
        (btnMount || document.body).appendChild(btn);

        // 工作台弹窗
        let oldWb = document.getElementById('lp-persona-workbench');
        if (oldWb) oldWb.remove();
        const wb = document.createElement('div');
        wb.id = 'lp-persona-workbench';
        wb.className = 'lp-workbench';
        const styleOptions = Object.keys(PRESETS).map(s => `<option value="${s}">${s}</option>`).join('');
        wb.innerHTML = `
            <div class="lp-wb-header">
                <h2>🎭 角色设定工作台</h2>
                <button id="lp-wb-close" class="lp-wb-close">✕</button>
            </div>
            <div class="lp-wb-body">
                <div class="lp-wb-section">
                    <label class="lp-wb-label">🗣️ 说话语速</label>
                    <div class="lp-wb-speed-row">
                        <input id="lp-wb-speed" type="range" min="-50" max="50" step="5" value="-30">
                        <span id="lp-wb-speed-val" class="lp-wb-speed-val">0.70×</span>
                    </div>
                    <button id="lp-wb-speed-preview" class="lp-wb-btn lp-wb-btn-ghost">▶ 试听语速效果</button>
                </div>
                <div class="lp-wb-section">
                    <label class="lp-wb-label">💫 语气风格（自动生成人设）</label>
                    <select id="lp-wb-style">${styleOptions}</select>
                </div>
                <div class="lp-wb-section">
                    <label class="lp-wb-label">📝 人设 / 人物设定（system prompt）</label>
                    <textarea id="lp-wb-persona" rows="6" placeholder="描述角色的性格、背景、知识领域..."></textarea>
                </div>
                <div class="lp-wb-section">
                    <label class="lp-wb-label">🎙️ 自定义音色（需语音控制台注册复刻音色后生效）</label>
                    <div class="lp-wb-upload">
                        <input id="lp-wb-voice-file" type="file" accept=".wav,.mp3,.pcm,.ogg" hidden>
                        <button id="lp-wb-upload-btn" class="lp-wb-btn lp-wb-btn-ghost">📁 选择音频文件</button>
                        <span id="lp-wb-upload-info" class="lp-wb-upload-info">支持 WAV / MP3 / PCM / OGG</span>
                        <div id="lp-wb-upload-status" class="lp-wb-upload-status"></div>
                    </div>
                </div>
            </div>
            <div class="lp-wb-footer">
                <button id="lp-wb-apply" class="lp-wb-btn lp-wb-btn-primary">✓ 应用并重启对话</button>
                <span id="lp-wb-status" class="lp-wb-status"></span>
            </div>
        `;
        document.body.appendChild(wb);

        const $ = (id) => document.getElementById(id);
        const speedInput = $('lp-wb-speed'), speedVal = $('lp-wb-speed-val'),
              styleSel = $('lp-wb-style'), personaArea = $('lp-wb-persona'),
              fileInput = $('lp-wb-voice-file'), uploadBtn = $('lp-wb-upload-btn'),
              uploadStatus = $('lp-wb-upload-status'), previewBtn = $('lp-wb-speed-preview'),
              applyBtn = $('lp-wb-apply'), statusEl = $('lp-wb-status');

        // 初始回填
        speedInput.value = LPVoiceSettings.data.speed;
        speedVal.textContent = speedRatioText(LPVoiceSettings.data.speed);
        styleSel.value = LPVoiceSettings.data.style && PRESETS[LPVoiceSettings.data.style] ? LPVoiceSettings.data.style : '温柔教导';
        personaArea.value = LPVoiceSettings.data.persona;

        // 打开/关闭
        btn.addEventListener('click', () => wb.classList.add('visible'));
        $('lp-wb-close').addEventListener('click', () => wb.classList.remove('visible'));

        // 语速滑块实时标签
        speedInput.addEventListener('input', () => {
            speedVal.textContent = speedRatioText(speedInput.value);
        });

        // 试听语速（浏览器TTS按当前速率播一句）
        previewBtn.addEventListener('click', () => {
            if (!window.speechSynthesis) { statusEl.textContent = '当前浏览器不支持语音合成预览'; return; }
            window.speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance('你好呀，我是住在书页里的小精灵，很高兴陪你一起读书！');
            u.lang = 'zh-CN';
            const s = parseInt(speedInput.value, 10);
            u.rate = s >= 0 ? Math.min(2, 1 + s / 100) : Math.max(0.5, 0.5 + 0.5 * (50 + s) / 50);
            window.speechSynthesis.speak(u);
        });

        // 音色上传：格式校验 + 本地试听
        uploadBtn.addEventListener('click', () => fileInput.click());
        let uploadedVoice = null;
        fileInput.addEventListener('change', () => {
            const f = fileInput.files[0];
            if (!f) return;
            const okExt = /\.(wav|mp3|pcm|ogg)$/i.test(f.name);
            const maxMB = 5;
            if (!okExt) {
                uploadStatus.className = 'lp-wb-upload-status err';
                uploadStatus.textContent = '✗ 不支持的格式，请上传 WAV / MP3 / PCM / OGG';
                return;
            }
            if (f.size > maxMB * 1024 * 1024) {
                uploadStatus.className = 'lp-wb-upload-status err';
                uploadStatus.textContent = '✗ 文件过大（' + Math.round(f.size / 1024 / 1024) + 'MB），需小于 ' + maxMB + 'MB';
                return;
            }
            if (uploadedVoice && uploadedVoice.url) URL.revokeObjectURL(uploadedVoice.url);
            uploadedVoice = { name: f.name, size: f.size, url: URL.createObjectURL(f) };
            uploadStatus.className = 'lp-wb-upload-status ok';
            uploadStatus.textContent = '✓ 已校验：' + f.name + '（' + (f.size / 1024).toFixed(0) + 'KB）';
            const prev = document.createElement('button');
            prev.className = 'lp-wb-btn lp-wb-btn-ghost';
            prev.textContent = '▶ 试听音色';
            prev.style.marginTop = '6px';
            prev.onclick = () => { const a = new Audio(uploadedVoice.url); a.play(); };
            uploadStatus.appendChild(prev);
            LPToast.show('音色已本地校验，用于豆包TTS需在语音控制台注册复刻音色', 'info', 5000);
        });

        // 应用并重启对话
        applyBtn.addEventListener('click', () => {
            const style = styleSel.value;
            let persona = personaArea.value.trim();
            if (!persona) {
                persona = this.buildDefaultPersona(style);
                personaArea.value = persona;
            }
            LPVoiceSettings.data.speed = parseInt(speedInput.value, 10);
            LPVoiceSettings.data.style = style;
            LPVoiceSettings.data.persona = persona;
            if (uploadedVoice) LPVoiceSettings.data.voiceFile = uploadedVoice.name;
            localStorage.setItem('livingpage_voice', JSON.stringify(LPVoiceSettings.data));

            wb.classList.remove('visible');
            statusEl.textContent = '已应用，正在重启对话…';
            setTimeout(() => {
                if (this.voice && this.voice.active) {
                    this.voice.restart();
                }
                statusEl.textContent = '✓ 角色设定已生效';
                LPToast.show('角色设定已应用' + (uploadedVoice ? '（音色需控制台注册后生效）' : ''), 'success', 3000);
            }, 300);
        });
    }
};

/* ==================== 导出 ==================== */
global.LPBubble = LPBubble;
global.LPPersona = LPPersona;

})(window);
