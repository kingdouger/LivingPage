/**
 * ============================================================
 * LivingPage 数字人状态机模块 (lp-companion-state.js)  v1.0
 * ============================================================
 * 职责：实现 BP 定义的"书页数字人三级状态机"
 *   静默态 idle      用户正常阅读：小人坐在页边，微动作生命感（30-60s随机）
 *   关注态 attentive 停留>15s/反复回翻/划线：走到文字旁，头顶"？/💡"，主动提示
 *   对话态 dialogue  点击数字人/语音唤醒/提问：站姿，手势指向，深度问答
 * 附加：深夜模式（披毯子、动作变慢）、勿扰模式、提示冷却（防烦人）
 *
 * 【渲染器无关】状态机只发语义动画指令（onAction），由渲染层执行：
 *   - 2D 调试形象 LPAvatar2D（本模块内置，默认开启，可直接演示）
 *   - WB 的 3D 数字人（M1.2 场景按 onAction 契约绑定即可）
 *
 * ------------------ 接口契约 ------------------
 * LPCompanionState.init({
 *   voice: LPVoice,              // 可选：自动接线语音事件（listening/speaking→对话态）
 *   bubble: LPBubble,            // 可选：关注态主动提示走气泡；否则走2D形象自带提示
 *   avatar: true,                // 内置2D调试形象（无3D场景时直接可演示）
 *   avatarCorner: 'bottom-right' | 'bottom-left',
 *   onState(state, meta),        // 状态切换回调 state∈idle|attentive|dialogue
 *   onAction(a),                 // 语义动画指令（见下方指令表）
 *   dwellMs: 15000,              // 同段停留→关注态阈值
 *   attentiveDecayMs: 30000,     // 关注态无响应→回静默
 *   dialogueIdleMs: 60000,       // 对话态无活动→回静默（语音会话期间不退出）
 *   promptCooldownMs: 120000,    // 主动提示被忽略后的冷却（防烦人）
 *   nightMode: true,             // 22:00-06:00 深夜模式（毯子+慢动作）
 *   timeScale: 1                 // 测试加速（阈值/定时器除以该值）
 * })
 *
 * 宿主行为信号（WB的阅读器调用）：
 *   signal('reading', {id})       // 当前阅读段落（滚动/翻页时周期上报，模块自己计时）
 *   signal('flip-back')           // 回翻一页（10s内≥2次→关注态）
 *   signal('highlight')           // 划线/批注 → 立即关注态
 *   signal('click')               // 用户点击数字人 → 对话态
 *   signal('question')            // 文本输入提问 → 对话态
 *   signal('hover', true|false)   // 悬停数字人（静默态→抬头表情）
 *
 * 控制：force(state, meta) / setQuiet(bool) / .state / .meta / .timeScale
 * 多实例：LPCompanionState.create(cfg)（自动化测试用）
 *
 * onAction 语义动画指令表（渲染器契约，映射到3D骨骼/表情）：
 *   {type:'state',   state, meta}                      状态切换（含meta.night/trigger/reason）
 *   {type:'pose',    name:'sit'|'lean'|'stand'}        姿态：坐（静默）/前倾（关注）/站立（对话）
 *   {type:'expression', name:'neutral'|'happy'|'curious'|'thinking'|'speaking'|'sleepy'}
 *   {type:'gesture', name:'pointUp'|'spreadArms'|'chinStroke'|'wave'}   对话态讲解手势
 *   {type:'micro',   name:'stretch'|'yawn'|'doze'|'followCursor'|'flipPage'}  静默微动作
 *   {type:'blanket', on:true|false}                    深夜毯子（仅静默态）
 *  3D映射建议（Rick场景既有系统）：thinking→skeptical, speaking→explaining,
 *    curious→excited; gesture 同名; micro→对应骨骼小动作
 *
 * 依赖：无硬依赖；voice/bubble 均可选（lp-voice-engine.js / lp-companion.js）
 * ============================================================
 */
(function (global) {
'use strict';

const rand = (min, max) => min + Math.random() * (max - min);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const isNightNow = () => { const h = new Date().getHours(); return h >= 22 || h < 6; };

const MICRO_ACTIONS = ['stretch', 'yawn', 'doze', 'followCursor', 'flipPage'];
const MICRO_NIGHT = ['doze', 'yawn'];
const GESTURES = ['pointUp', 'spreadArms', 'chinStroke', 'wave'];
const VOICE_DIALOGUE_STATES = ['listening', 'thinking', 'speaking', 'interrupt'];
const VOICE_EXPR = { listening: 'happy', thinking: 'thinking', speaking: 'speaking', interrupt: 'curious' };

/* ==================== 状态机核心 ==================== */
class LPCompanionCore {
    constructor() {
        this.state = 'idle';
        this.meta = {};
        this.quiet = false;
        this.timeScale = 1;
        this.cfg = {};
        this._reading = { id: null, since: 0, fired: false };
        this._flipTimes = [];
        this._timers = {};
        this._lastPromptAt = -1e12;
        this._voiceSpeaking = false;
        this._voiceApi = null;
        this._avatar = null;
        this._promptShown = false;
    }

    _eff(ms) { return Math.max(1, ms / (this.timeScale || 1)); }

    init(cfg = {}) {
        this.cfg = Object.assign({
            voice: null, bubble: null,
            avatar: true, avatarCorner: 'bottom-right',
            onState: null, onAction: null,
            dwellMs: 15000, attentiveDecayMs: 30000, dialogueIdleMs: 60000,
            promptCooldownMs: 120000,
            hoverRevertMs: 2500, exprRevertMs: 2500,
            microMinMs: 30000, microMaxMs: 60000,
            nightMode: true, timeScale: 1
        }, cfg);
        this.timeScale = this.cfg.timeScale;
        this._promptShown = false;

        // 二次init关闭avatar时，移除旧DOM（避免残留幽灵形象）
        if (!this.cfg.avatar && this._avatar) {
            try { if (this._avatar.root) this._avatar.root.remove(); } catch (e) {}
            this._avatar = null;
        }

        // 内置2D调试形象（WB的3D场景就绪后可 avatar:false 关闭）
        if (this.cfg.avatar && this._avatar === null) {
            this._avatar = LPAvatar2D.init({ corner: this.cfg.avatarCorner, stateApi: this, voice: this.cfg.voice });
        }

        // 语音事件接线：会话活动期间锁定对话态
        const v = this.cfg.voice;
        if (v && typeof v.on === 'function') {
            this._voiceApi = v;
            v.on('state', (s) => this._onVoiceState(s));
            v.on('asr', () => this._activity());
            v.on('chatDelta', () => this._activity());
        }

        this._enter('idle', { source: 'init', night: this._night() });
    }

    _night() { return this.cfg.nightMode ? isNightNow() : false; }

    /* ---------- 行为信号入口（宿主调用） ---------- */
    signal(type, data) {
        switch (type) {
            case 'reading': this._onReading(data && data.id); break;
            case 'flip-back': this._onFlipBack(); break;
            case 'highlight': this._toAttentive('highlight'); break;
            case 'click':
                if (this.state !== 'dialogue') this._enter('dialogue', { trigger: 'click', night: this._night() });
                else this._activity();
                break;
            case 'question':
                this._enter('dialogue', { trigger: 'question', night: this._night() });
                this._activity();
                break;
            case 'hover': this._onHover(!!data); break;
        }
    }

    force(state, meta) {
        if (['idle', 'attentive', 'dialogue'].includes(state)) this._enter(state, Object.assign({ trigger: 'force' }, meta));
    }

    setQuiet(q) {
        this.quiet = !!q;
        if (this._avatar) this._avatar.setQuiet(this.quiet);
        if (this.quiet && this.state === 'attentive') this._enter('idle', { reason: 'quiet' });
        // 勿扰模式：仍可点击进入对话，但不做任何主动行为
    }

    /* ---------- 静默态：阅读行为检测 ---------- */
    _onReading(id) {
        if (id !== this._reading.id) {
            this._reading = { id: id, since: performance.now(), fired: false };
            return;
        }
        if (this._reading.fired) return;
        const elapsed = performance.now() - this._reading.since;
        if (elapsed >= this._eff(this.cfg.dwellMs)) {
            this._reading.fired = true;
            this._toAttentive('dwell');
        }
    }

    _onFlipBack() {
        const now = performance.now();
        this._flipTimes.push(now);
        this._flipTimes = this._flipTimes.filter(t => now - t <= this._eff(10000));
        if (this._flipTimes.length >= 2) {
            this._flipTimes = [];
            this._toAttentive('flip-back');
        }
    }

    _onHover(inside) {
        if (inside) {
            if (this.state === 'idle') {
                this._act({ type: 'expression', name: 'happy' }); // 抬头看你
                clearTimeout(this._timers.hoverRevert);
                this._timers.hoverRevert = setTimeout(() => {
                    if (this.state === 'idle') this._act({ type: 'expression', name: 'neutral' });
                }, this._eff(this.cfg.hoverRevertMs));
            }
        } else {
            clearTimeout(this._timers.hoverRevert);
            if (this.state === 'idle') this._act({ type: 'expression', name: 'neutral' });
        }
    }

    /* ---------- 状态转移 ---------- */
    _toAttentive(trigger) {
        if (this.state !== 'idle') return;
        const isAuto = (trigger === 'dwell' || trigger === 'flip-back');
        if (this.quiet && isAuto) return;                       // 勿扰：不主动打扰
        if (isAuto && performance.now() - this._lastPromptAt < this._eff(this.cfg.promptCooldownMs)) return; // 冷却
        this._enter('attentive', { trigger: trigger, night: this._night() });
    }

    _enter(state, meta) {
        const prev = this.state;
        this._clearStateTimers();
        this.state = state;
        this.meta = meta || {};
        this._promptShown = false;

        if (state === 'idle') {
            this._act({ type: 'pose', name: 'sit' });
            this._act({ type: 'expression', name: 'neutral' });
            this._act({ type: 'blanket', on: this._night() });
            this._startMicro();
        } else if (state === 'attentive') {
            this._act({ type: 'pose', name: 'lean' });
            this._act({ type: 'expression', name: 'curious' });
            this._act({ type: 'blanket', on: false });
            this._showPrompt();
            // 无响应→视为"忽略"：回静默 + 进入提示冷却
            this._timers.decay = setTimeout(() => {
                this._lastPromptAt = performance.now();
                this._enter('idle', { reason: 'ignored', night: this._night() });
            }, this._eff(this.cfg.attentiveDecayMs));
        } else if (state === 'dialogue') {
            this._act({ type: 'pose', name: 'stand' });
            this._act({ type: 'expression', name: 'happy' });
            this._act({ type: 'blanket', on: false });
            this._scheduleDialogueExit();
        }

        if (this.cfg.onState) { try { this.cfg.onState(state, this.meta, prev); } catch (e) { console.error('[CompanionState] onState异常', e); } }
        this._act({ type: 'state', state: state, meta: this.meta });
        if (this._avatar) this._avatar.setState(state, this.meta);
    }

    _clearStateTimers() {
        ['micro', 'decay', 'dlgExit', 'exprRevert', 'gesture'].forEach(k => clearTimeout(this._timers[k]));
        this._voiceSpeaking = false;
    }

    _act(a) {
        if (this.cfg.onAction) { try { this.cfg.onAction(a); } catch (e) { console.error('[CompanionState] onAction异常', e); } }
        if (this._avatar) this._avatar.action(a);
    }

    _showPrompt() {
        this._promptShown = true;
        const text = '这段需要我解释吗？要不要我讲讲？';
        if (this.cfg.bubble && typeof this.cfg.bubble.say === 'function') {
            this.cfg.bubble.say(text, false);
        } else if (this._avatar) {
            this._avatar.prompt(text);
        }
    }

    /* ---------- 静默态微动作（生命感） ---------- */
    _startMicro() {
        clearTimeout(this._timers.micro);
        const night = this._night();
        const base = rand(this.cfg.microMinMs, this.cfg.microMaxMs) * (night ? 2 : 1); // 深夜动作变慢
        this._timers.micro = setTimeout(() => {
            if (this.state === 'idle' && !this.quiet) {
                const name = pick(night ? MICRO_NIGHT : MICRO_ACTIONS);
                this._act({ type: 'micro', name: name, night: night });
                const expr = (name === 'yawn' || name === 'doze') ? 'sleepy' : 'happy';
                this._act({ type: 'expression', name: expr });
                clearTimeout(this._timers.exprRevert);
                this._timers.exprRevert = setTimeout(() => {
                    if (this.state === 'idle') this._act({ type: 'expression', name: 'neutral' });
                }, this._eff(this.cfg.exprRevertMs));
            }
            if (this.state === 'idle') this._startMicro();
        }, this._eff(base));
    }

    /* ---------- 对话态 ---------- */
    _activity() {
        if (this.state === 'dialogue') this._scheduleDialogueExit();
        else if (this.state === 'attentive') {
            // 关注态中的活动（非点击）刷新衰减计时
            clearTimeout(this._timers.decay);
            this._timers.decay = setTimeout(() => {
                this._lastPromptAt = performance.now();
                this._enter('idle', { reason: 'ignored', night: this._night() });
            }, this._eff(this.cfg.attentiveDecayMs));
        }
    }

    _scheduleDialogueExit() {
        clearTimeout(this._timers.dlgExit);
        // 语音会话进行中：对话态锁定，不自动退出
        if (this._voiceApi && this._voiceApi.active) return;
        this._timers.dlgExit = setTimeout(() => {
            if (this.state === 'dialogue' && !(this._voiceApi && this._voiceApi.active)) {
                this._enter('idle', { reason: 'idle-timeout', night: this._night() });
            }
        }, this._eff(this.cfg.dialogueIdleMs));
    }

    _onVoiceState(s) {
        if (VOICE_DIALOGUE_STATES.includes(s)) {
            if (this.state !== 'dialogue') this._enter('dialogue', { trigger: 'voice', night: this._night() });
            this._act({ type: 'expression', name: VOICE_EXPR[s] || 'happy' });
            if (s === 'speaking') { this._voiceSpeaking = true; this._startGestureCycle(); }
            if (s === 'interrupt') this._act({ type: 'gesture', name: 'wave' });
            this._activity();
        } else if (s === 'stopped' || s === 'disconnected' || s === 'idle') {
            this._voiceSpeaking = false;
            clearTimeout(this._timers.gesture);
            if (!(this._voiceApi && this._voiceApi.active)) {
                clearTimeout(this._timers.dlgExit);
                this._timers.dlgExit = setTimeout(() => {
                    if (this.state === 'dialogue' && !(this._voiceApi && this._voiceApi.active)) {
                        this._enter('idle', { reason: 'voice-end', night: this._night() });
                    }
                }, this._eff(600));
            }
        }
    }

    _startGestureCycle() {
        clearTimeout(this._timers.gesture);
        this._timers.gesture = setTimeout(() => {
            if (this.state === 'dialogue' && this._voiceSpeaking) {
                this._act({ type: 'gesture', name: pick(GESTURES) });
                this._startGestureCycle();
            }
        }, this._eff(rand(3500, 5500)));
    }
}

/* ==================== LPAvatar2D 内置调试形象 ====================
 * 渲染 onAction 指令的2D Q版形象：静默48px坐姿圆脸 / 关注态放大+？徽章 /
 * 对话态280×360面板。WB的3D数字人就绪后 init({avatar:false}) 关闭。
 * ================================================================ */
const LPAvatar2D = {
    root: null, body: null, panel: null, chatEl: null, statusEl: null,
    floatEl: null, promptEl: null, blanketEl: null,
    _stateApi: null, _voice: null, _quiet: false,

    init(opts = {}) {
        this._stateApi = opts.stateApi || null;
        this._voice = opts.voice || null;
        this._chatBuf = ''; // 重复init清空残留对话
        // CSS
        if (!document.getElementById('lp-avatar-css')) {
            const s = document.createElement('style');
            s.id = 'lp-avatar-css';
            s.textContent = `
#lp-avatar{position:absolute;bottom:18px;right:24px;z-index:940;pointer-events:auto;font-family:'Microsoft YaHei',sans-serif}
#lp-avatar.corner-left{right:auto;left:24px}
.lp-av-wrap{position:relative;width:48px;height:48px;transition:all .4s cubic-bezier(.34,1.56,.64,1);cursor:pointer}
#lp-avatar.st-attentive .lp-av-wrap{width:64px;height:64px;transform:rotate(-6deg)}
#lp-avatar.st-dialogue .lp-av-wrap{display:none}
#lp-avatar.quiet .lp-av-wrap{opacity:.55;filter:grayscale(.4)}
.lp-av-body{position:relative;width:100%;height:100%;border-radius:46% 46% 42% 42%;background:linear-gradient(160deg,#ffe3c8,#f5c79e);border:2px solid rgba(120,80,40,.35);box-shadow:0 4px 14px rgba(0,0,0,.35);animation:lpAvBreathe 3.2s ease-in-out infinite;transition:all .3s}
@keyframes lpAvBreathe{0%,100%{transform:scale(1)}50%{transform:scale(1.04)}}
.lp-av-eye{position:absolute;top:38%;width:14%;height:20%;background:#3a2a18;border-radius:50%;animation:lpAvBlink 4.5s infinite;transition:all .25s}
.lp-av-eye.l{left:26%}.lp-av-eye.r{right:26%}
@keyframes lpAvBlink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.08)}}
.lp-av-mouth{position:absolute;left:50%;top:62%;transform:translateX(-50%);width:22%;height:10%;border-bottom:2.5px solid #3a2a18;border-radius:0 0 50% 50%;transition:all .25s}
.lp-av-cheek{position:absolute;top:52%;width:16%;height:10%;background:rgba(255,120,120,.35);border-radius:50%}
.lp-av-cheek.l{left:8%}.lp-av-cheek.r{right:8%}
/* 表情 */
#lp-avatar.ex-happy .lp-av-mouth{height:16%;border-radius:0 0 60% 60%}
#lp-avatar.ex-happy .lp-av-eye{height:24%}
#lp-avatar.ex-curious .lp-av-eye{top:32%;height:26%}
#lp-avatar.ex-thinking .lp-av-eye{top:30%;height:8%}
#lp-avatar.ex-speaking .lp-av-mouth{animation:lpAvTalk .35s ease-in-out infinite}
@keyframes lpAvTalk{0%,100%{height:8%}50%{height:18%}}
#lp-avatar.ex-sleepy .lp-av-eye{height:4%;top:42%}
#lp-avatar.ex-sleepy .lp-av-mouth{height:4%}
/* 微动作 */
#lp-avatar.mc-stretch .lp-av-body{animation:lpAvStretch 2.2s ease-in-out}
@keyframes lpAvStretch{0%,100%{transform:scale(1)}40%{transform:scale(1.12,.94)}70%{transform:scale(.96,1.06)}}
#lp-avatar.mc-yawn .lp-av-body{animation:lpAvYawn 2.2s ease-in-out}
@keyframes lpAvYawn{0%,100%{transform:scale(1)}50%{transform:scale(1.06,.92)}}
#lp-avatar.mc-doze .lp-av-body{animation:lpAvDoze 3s ease-in-out}
@keyframes lpAvDoze{0%,100%{transform:rotate(0)}50%{transform:rotate(8deg)}}
.lp-av-float{position:absolute;top:-26px;left:50%;transform:translateX(-50%);font-size:17px;opacity:0;pointer-events:none}
.lp-av-float.show{animation:lpAvFloatUp 2.2s ease forwards}
@keyframes lpAvFloatUp{0%{opacity:0;transform:translate(-50%,6px)}25%{opacity:1}100%{opacity:0;transform:translate(-50%,-16px)}}
/* 徽章/提示/毯子 */
.lp-av-badge{position:absolute;top:-7px;right:-7px;width:22px;height:22px;border-radius:50%;background:#ffcf4d;color:#5a3d00;font-weight:bold;font-size:14px;display:none;align-items:center;justify-content:center;box-shadow:0 2px 8px rgba(0,0,0,.4);animation:lpAvBadgePop .3s ease}
#lp-avatar.st-attentive .lp-av-badge{display:flex}
@keyframes lpAvBadgePop{from{transform:scale(0)}to{transform:scale(1)}}
.lp-av-prompt{position:absolute;bottom:calc(100% + 10px);right:0;width:170px;background:rgba(8,20,34,.94);border:1.5px solid rgba(0,255,150,.5);color:#c8ffe0;font-size:12.5px;line-height:1.5;border-radius:12px;padding:8px 12px;display:none;pointer-events:none}
.lp-av-prompt.visible{display:block;animation:lpAvPromptIn .25s ease}
@keyframes lpAvPromptIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.lp-av-blanket{position:absolute;left:-8%;bottom:-4%;width:116%;height:34%;background:linear-gradient(180deg,#7ab8ff,#5a8fd6);border-radius:10px 10px 14px 14px;display:none;box-shadow:0 2px 8px rgba(0,0,0,.3);opacity:.92}
.lp-av-blanket.visible{display:block}
/* 对话面板 280×360（BP规格） */
.lp-av-panel{position:absolute;bottom:0;right:0;width:280px;height:360px;background:rgba(10,18,32,.96);border:1px solid rgba(0,220,255,.4);border-radius:16px;box-shadow:0 16px 60px rgba(0,0,0,.6),0 0 40px rgba(0,220,255,.15);display:none;flex-direction:column;overflow:hidden;backdrop-filter:blur(14px)}
#lp-avatar.st-dialogue .lp-av-panel{display:flex;animation:lpAvPanelIn .3s cubic-bezier(.34,1.56,.64,1)}
@keyframes lpAvPanelIn{from{opacity:0;transform:translateY(16px) scale(.95)}to{opacity:1;transform:translateY(0) scale(1)}}
#lp-avatar.corner-left .lp-av-panel{right:auto;left:0}
.lp-av-panel-head{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid rgba(0,220,255,.15)}
.lp-av-panel-title{font-size:14px;color:#00DCFF;font-weight:bold;flex:1}
.lp-av-dot{width:8px;height:8px;border-radius:50%;background:#00ffaa;animation:lpAvDot 1.5s infinite}
@keyframes lpAvDot{0%,100%{opacity:1}50%{opacity:.35}}
.lp-av-panel-body{flex:1;display:flex;align-items:flex-end;justify-content:center;position:relative;padding:10px}
.lp-av-big{position:relative;width:84px;height:84px}
.lp-av-big .lp-av-body{width:100%;height:100%}
.lp-av-big .lp-av-eye{top:36%}.lp-av-big .lp-av-mouth{top:60%}
.lp-av-big .lp-av-cheek{top:50%}
.lp-av-panel-chat{flex:2;padding:10px 14px;margin:10px;background:rgba(0,0,0,.25);border-radius:10px;font-size:12.5px;line-height:1.6;color:#d0e8f0;overflow-y:auto;max-height:120px}
.lp-av-panel-foot{display:flex;gap:8px;padding:12px 14px;border-top:1px solid rgba(0,220,255,.15)}
.lp-av-btn{flex:1;padding:8px;border-radius:8px;border:none;background:linear-gradient(135deg,#0088aa,#00DCFF);color:#fff;font-size:13px;font-weight:bold;cursor:pointer}
.lp-av-btn:hover{filter:brightness(1.15)}
.lp-av-btn.ghost{background:rgba(0,220,255,.1);color:#00DCFF;border:1px solid rgba(0,220,255,.3);flex:0 0 44px}
`;
            document.head.appendChild(s);
        }
        // DOM
        let old = document.getElementById('lp-avatar');
        if (old) old.remove();
        this.root = document.createElement('div');
        this.root.id = 'lp-avatar';
        this.root.className = 'st-idle' + (opts.corner === 'bottom-left' ? ' corner-left' : '');
        this.root.innerHTML = `
            <div class="lp-av-wrap">
                <div class="lp-av-badge">?</div>
                <div class="lp-av-float"></div>
                <div class="lp-av-prompt"></div>
                <div class="lp-av-body">
                    <div class="lp-av-eye l"></div><div class="lp-av-eye r"></div>
                    <div class="lp-av-cheek l"></div><div class="lp-av-cheek r"></div>
                    <div class="lp-av-mouth"></div>
                    <div class="lp-av-blanket"></div>
                </div>
            </div>
            <div class="lp-av-panel">
                <div class="lp-av-panel-head">
                    <div class="lp-av-dot"></div>
                    <div class="lp-av-panel-title">数字人 · 对话中</div>
                </div>
                <div class="lp-av-panel-body">
                    <div class="lp-av-big">
                        <div class="lp-av-body">
                            <div class="lp-av-eye l"></div><div class="lp-av-eye r"></div>
                            <div class="lp-av-cheek l"></div><div class="lp-av-cheek r"></div>
                            <div class="lp-av-mouth"></div>
                        </div>
                    </div>
                </div>
                <div class="lp-av-panel-chat">（数字人等你提问…）</div>
                <div class="lp-av-panel-foot">
                    <button class="lp-av-btn lp-mic">🎤 语音对话</button>
                    <button class="lp-av-btn ghost lp-close">✕</button>
                </div>
            </div>`;
        document.body.appendChild(this.root);
        this.body = this.root.querySelector('.lp-av-wrap');
        this.floatEl = this.root.querySelector('.lp-av-float');
        this.promptEl = this.root.querySelector('.lp-av-prompt');
        this.blanketEl = this.root.querySelector('.lp-av-blanket');
        this.panel = this.root.querySelector('.lp-av-panel');
        this.chatEl = this.root.querySelector('.lp-av-panel-chat');

        // 交互：点击→对话态；悬停→抬头
        this.body.addEventListener('click', (e) => { e.stopPropagation(); if (this._stateApi) this._stateApi.signal('click'); });
        this.body.addEventListener('mouseenter', () => { if (this._stateApi) this._stateApi.signal('hover', true); });
        this.body.addEventListener('mouseleave', () => { if (this._stateApi) this._stateApi.signal('hover', false); });
        this.root.querySelector('.lp-mic').addEventListener('click', () => {
            if (this._voice && typeof this._voice.toggle === 'function') this._voice.toggle();
        });
        this.root.querySelector('.lp-close').addEventListener('click', () => {
            if (this._voice && this._voice.active) this._voice.stop();
            if (this._stateApi) this._stateApi.force('idle');
        });
        return this;
    },

    setState(state) {
        if (!this.root) return;
        this.root.classList.remove('st-idle', 'st-attentive', 'st-dialogue');
        this.root.classList.add('st-' + state);
        if (state !== 'attentive') this.hidePrompt();
        if (state === 'dialogue' && this.chatEl) this.chatEl.textContent = this.chatEl.textContent || '（数字人等你提问…）';
    },

    action(a) {
        if (!this.root) return;
        if (a.type === 'expression') {
            this.root.classList.remove('ex-happy', 'ex-curious', 'ex-thinking', 'ex-speaking', 'ex-sleepy');
            if (a.name !== 'neutral') this.root.classList.add('ex-' + a.name);
        } else if (a.type === 'micro') {
            const icons = { stretch: '🙌', yawn: '🥱', doze: '💤', followCursor: '👀', flipPage: '📖' };
            this.root.classList.remove('mc-stretch', 'mc-yawn', 'mc-doze');
            void this.root.offsetWidth; // 重启动画
            if (a.name === 'stretch') this.root.classList.add('mc-stretch');
            if (a.name === 'yawn') this.root.classList.add('mc-yawn');
            if (a.name === 'doze') this.root.classList.add('mc-doze');
            this.floatEl.textContent = icons[a.name] || '✨';
            this.floatEl.classList.remove('show');
            void this.floatEl.offsetWidth;
            this.floatEl.classList.add('show');
        } else if (a.type === 'gesture') {
            const icons = { pointUp: '☝️', spreadArms: '🙌', chinStroke: '🤔', wave: '👋' };
            this.floatEl.textContent = icons[a.name] || '✨';
            this.floatEl.classList.remove('show');
            void this.floatEl.offsetWidth;
            this.floatEl.classList.add('show');
        } else if (a.type === 'blanket') {
            this.blanketEl.classList.toggle('visible', !!a.on);
        } else if (a.type === 'pose') {
            if (a.name === 'lean') this.root.querySelector('.lp-av-badge').textContent = Math.random() < 0.5 ? '?' : '💡';
        }
    },

    prompt(text) {
        if (!this.promptEl) return;
        this.promptEl.textContent = text;
        this.promptEl.classList.add('visible');
        clearTimeout(this._promptT);
        this._promptT = setTimeout(() => this.hidePrompt(), 4000);
    },
    hidePrompt() { if (this.promptEl) this.promptEl.classList.remove('visible'); },

    // 对话面板文字（demo 里接 LPVoice chatDelta）
    say(delta, isDelta) {
        if (!this.chatEl) return;
        if (isDelta === false && delta) this._chatBuf = delta;
        else this._chatBuf = ((this._chatBuf || '') + (delta || '')).slice(-200);
        this.chatEl.textContent = this._chatBuf;
        this.chatEl.scrollTop = this.chatEl.scrollHeight;
    },

    setQuiet(q) {
        this._quiet = q;
        if (this.root) this.root.classList.toggle('quiet', q);
    }
};

/* ==================== 导出（默认实例 + 工厂） ==================== */
const LPCompanionState = new LPCompanionCore();
LPCompanionState.create = function (cfg) {
    const inst = new LPCompanionCore();
    if (cfg) inst.init(cfg);
    return inst;
};

global.LPCompanionState = LPCompanionState;
global.LPCompanionCore = LPCompanionCore;
global.LPAvatar2D = LPAvatar2D;

})(window);
