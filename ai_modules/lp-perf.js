/**
 * lp-perf.js —— 活页书性能护栏（共享模块：FPS 探针 + 低帧自动降级）
 *
 * 演示保险：比赛现场设备性能未知，本模块持续测量帧率，持续低帧时逐级降画质，
 * 保证「宁可画质降级，不可卡死掉帧」。降级是单向的（避免画质反复跳变）。
 *
 * 依赖：无（renderer 由调用方传入，仅调用其 setPixelRatio / shadowMap 开关回调）。
 * 接口（window.LPPerf）：
 *   LPPerf.init({ renderer, onDegrade(level), hud, minFps, sustainedMs })
 *     - renderer: THREE.WebGLRenderer（用于 L1 降像素比）
 *     - onDegrade(level): 1=降像素比(已自动执行) 2=建议关阴影/粒子 3=建议再砍氛围
 *     - hud: 是否显示右下角小徽标（默认 true）
 *   LPPerf.tick(nowMs)  ← 每帧在页面 animate 里调用（performance.now()）
 *   LPPerf.fps         → 最近帧率（只读）
 *
 * 降级阶梯（内置 + 回调组合）：
 *   L1: renderer.setPixelRatio(1)（高分屏 DPR=2 是最大的性能坑）
 *   L2: 调用方关闭阴影 + 隐藏重氛围粒子（见各页面 onDegrade 实现）
 *   L3: 调用方再砍次要氛围（串灯/体积光等）
 */
(function (global) {
'use strict';

const DEFAULTS = { minFps: 45, hardMinFps: 30, sustainedMs: 3000, hud: true };

const LPPerf = {
    level: 0,          // 0=正常 1/2/3=降级层级
    fps: 60,
    _cfg: null, _renderer: null, _onDegrade: null,
    _frames: 0, _winStart: 0, _lowSince: 0, _hudEl: null,

    init(opts) {
        this._cfg = Object.assign({}, DEFAULTS, opts || {});
        this._renderer = opts.renderer || null;
        this._onDegrade = opts.onDegrade || function () {};
        this._frames = 0; this._winStart = 0; this._lowSince = 0;
        if (this._cfg.hud) this._buildHud();
    },

    _buildHud() {
        if (document.getElementById('lp-perf-hud')) return;
        const el = document.createElement('div');
        el.id = 'lp-perf-hud';
        el.style.cssText = [
            'position:fixed', 'right:10px', 'bottom:8px', 'z-index:999',
            'font:11px/1.5 Consolas,monospace', 'color:#8fd8a0',
            'background:rgba(8,14,24,0.55)', 'border:1px solid rgba(120,220,150,0.25)',
            'border-radius:8px', 'padding:2px 8px', 'pointer-events:none',
            'backdrop-filter:blur(4px)'
        ].join(';');
        document.body.appendChild(el);
        this._hudEl = el;
    },

    _apply(level) {
        this.level = level;
        if (level === 1 && this._renderer) this._renderer.setPixelRatio(1);
        try { this._onDegrade(level); } catch (e) { console.warn('[lp-perf] onDegrade 回调异常', e); }
    },

    tick(nowMs) {
        const cfg = this._cfg;
        if (!this._winStart) this._winStart = nowMs;
        this._frames++;
        const span = nowMs - this._winStart;
        if (span < 1000) return;             // 每 1s 结算一次
        this.fps = (this._frames * 1000) / span;
        this._frames = 0; this._winStart = nowMs;

        if (this._hudEl) {
            this._hudEl.textContent = 'FPS ' + Math.round(this.fps) + (this.level ? ' · 性能模式L' + this.level : '');
            this._hudEl.style.color = this.level ? '#ffd166' : (this.fps < cfg.minFps ? '#ffb0a0' : '#8fd8a0');
        }

        if (this.level >= 3) return;         // 已到底
        const threshold = this.level >= 2 ? cfg.hardMinFps : cfg.minFps;
        if (this.fps < threshold) {
            if (!this._lowSince) this._lowSince = nowMs;
            if (nowMs - this._lowSince >= cfg.sustainedMs) {
                this._lowSince = 0;
                this._apply(this.level + 1);
                console.warn('[lp-perf] 持续低帧，降级 → L' + this.level);
            }
        } else {
            this._lowSince = 0;
        }
    }
};

global.LPPerf = LPPerf;
})(window);
