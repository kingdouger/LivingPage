/**
 * lp-flip.js —— 拟真 3D 翻页引擎（T6）
 *
 * 解决 T6_翻页引擎接口方案.md §1 记录的三个问题：
 *   ① 纸页无弯曲（单平面硬翻）      → quality:'curl' 顶点弯曲 + 每帧法线重算
 *   ② 帧率耦合（t += 1/60）         → 进度一律由 performance.now() 墙钟计算，与帧率解耦
 *   ③ RAF 冻结导致书永久卡死         → setTimeout 看门狗兜底，后台标签也能收尾
 *
 * ★ 事故复盘（本模块存在的根本原因）：
 *   旧实现 `t += 1/60; if (k<1) requestAnimationFrame(step)` 在浏览器把标签页切到后台时，
 *   RAF 被完全挂起 → step 再也不触发 → `flipping` 永久为 true → 回到前台后所有翻页失效。
 *   本引擎的进度只依赖墙钟时间，且 RAF 与 setTimeout 两路都能驱动同一个 _tick（幂等），
 *   因此 RAF 冻结时看门狗仍会把动画推进到 100% 并释放忙标志 —— 书不可能卡死。
 *
 * 依赖：THREE（r128，全局）。页码状态/纹理缓存/UI 一律不归本模块管，见 §归属边界。
 *
 * 接口（window.LPFlip）：
 *   LPFlip.init({ book, pages:{left,right,flip}, pivot, getPage(n), total(), spread(),
 *                 duration, quality, onDone({left,right,forward}), onFlipStart(forward) })
 *   LPFlip.next() / LPFlip.prev()  → 触发翻页，返回是否受理（忙时进队列，队列满返回 false）
 *   LPFlip.setQuality('curl'|'flat')  ← LPPerf L2 降级时调用
 *   LPFlip.isBusy() / LPFlip.dispose()
 *
 * 归属边界：引擎只管「一张纸从右翻到左（或反向）的 duration 秒」；
 *          页码推进、纹理缓存、RAG、UI 全部留在页面侧（通过 onDone 回调上报）。
 */
(function (global) {
'use strict';

const DEFAULTS = {
    duration: 0.45,      // 单次翻页时长（秒）
    quality: 'curl',     // curl=弯曲网格 / flat=刚性旋转（低端设备）
    segments: 16,        // 弯曲网格沿翻页方向的分段数
    bendRatio: 0.06,     // 纸页最大弯曲幅度 = 页宽 × 该比例
    maxQueue: 2,         // 连点缓冲上限
    watchdogMs: 50       // 看门狗轮询间隔（RAF 冻结时的兜底驱动）
};

const LPFlip = {
    _cfg: null,
    _busy: false,
    _queue: [],
    _raf: null,
    _wd: null,           // 看门狗 timer
    _anim: null,         // { forward, t0, durMs, newLeft, newRight, swapped }
    _base: null,         // 弯曲网格的基准顶点（Float32Array 副本）
    _flipHome: null,     // flipPage 初始 position（回翻镜像后需还原）
    _ready: false,

    /* ---------- 初始化 ---------- */
    init(opts) {
        opts = opts || {};
        if (!opts.pages || !opts.pages.flip || !opts.pivot) {
            console.warn('[lp-flip] init 缺少 pages.flip / pivot，引擎未启用');
            return this;
        }
        this._cfg = Object.assign({}, DEFAULTS, opts);
        this._cfg.duration = Math.max(0.15, Math.min(2, this._cfg.duration || DEFAULTS.duration));

        const flip = this._cfg.pages.flip;
        this._flipHome = flip.position.clone();

        // 把翻页面换成分段网格，供 curl 模式写顶点偏移（flat 模式只是不写偏移，几何通用）
        this._buildCurlGeometry(flip);

        this._ready = true;
        return this;
    },

    // 用分段 PlaneGeometry 替换单段几何，并缓存基准顶点
    _buildCurlGeometry(flip) {
        const geo = flip.geometry;
        let w, h;
        if (geo && geo.parameters && geo.parameters.width) {
            w = geo.parameters.width; h = geo.parameters.height;
        } else {                                  // 兜底：从包围盒推断尺寸
            geo.computeBoundingBox();
            const bb = geo.boundingBox;
            w = bb.max.x - bb.min.x; h = bb.max.y - bb.min.y;
        }
        this._pageW = w;
        const seg = Math.max(2, this._cfg.segments | 0);
        const next = new THREE.PlaneGeometry(w, h, seg, 1);
        flip.geometry = next;
        if (geo && geo.dispose) geo.dispose();     // 释放被替换的单段几何
        const pos = next.attributes.position;
        this._base = new Float32Array(pos.array);  // 基准顶点副本（每帧从它出发算弯曲）
    },

    /* ---------- 对外控制 ---------- */
    next() { return this._request(true); },
    prev() { return this._request(false); },
    isBusy() { return this._busy; },

    setQuality(q) {
        if (!this._cfg) return;
        this._cfg.quality = (q === 'flat') ? 'flat' : 'curl';
        if (this._cfg.quality === 'flat') this._resetBend();   // 立刻抹平当前弯曲
    },

    /* ---------- 请求受理 / 排队 ---------- */
    _request(forward) {
        if (!this._ready) return false;
        if (this._busy) {                                       // 忙 → 进队列（不丢操作）
            if (this._queue.length >= this._cfg.maxQueue) return false;
            this._queue.push(forward);
            return true;
        }
        return this._start(forward);
    },

    _start(forward) {
        const cfg = this._cfg;
        const sp = cfg.spread ? cfg.spread() : null;
        if (!sp) return false;
        const total = cfg.total ? cfg.total() : 0;

        // 边界判定（与页面原有 turnNext/turnPrev 口径一致）
        let newLeft, newRight;
        if (forward) {
            if (sp.right + 1 > total) return false;
            newLeft = sp.right; newRight = sp.right + 1;
        } else {
            if (sp.left - 1 < 1) return false;
            newLeft = sp.left - 1; newRight = sp.left;
        }

        const flip = cfg.pages.flip, pivot = cfg.pivot;
        // 翻动中的那一页：正翻拿当前右页，回翻拿当前左页
        const tex = cfg.getPage ? cfg.getPage(forward ? sp.right : sp.left) : null;
        if (tex) { flip.material.map = tex; flip.material.needsUpdate = true; }

        // 回翻时翻页面镜像到左半边（绕书脊反向甩动）
        flip.position.copy(this._flipHome);
        if (!forward) flip.position.x = -Math.abs(this._flipHome.x);

        pivot.rotation.y = 0;
        pivot.visible = true;
        this._resetBend();

        this._busy = true;
        this._anim = {
            forward,
            t0: (global.performance || Date).now(),
            durMs: cfg.duration * 1000,
            newLeft, newRight,
            swapped: false
        };

        if (typeof cfg.onFlipStart === 'function') {
            try { cfg.onFlipStart(forward); } catch (e) { console.warn('[lp-flip] onFlipStart 异常', e); }
        }

        this._driveRAF();
        this._armWatchdog();     // ★ 与 RAF 并行的兜底驱动
        return true;
    },

    /* ---------- 双路驱动：RAF（流畅） + setTimeout 看门狗（防冻结） ---------- */
    _driveRAF() {
        const loop = () => {
            this._raf = null;
            if (!this._busy) return;
            this._tick();
            if (this._busy) this._raf = requestAnimationFrame(loop);
        };
        this._raf = requestAnimationFrame(loop);
    },

    // 看门狗：后台标签里 RAF 完全挂起、setTimeout 仍会（被节流地）触发；
    // 因为进度只看墙钟，被节流也能一次推到 100% 并正常收尾 → 不留死锁。
    _armWatchdog() {
        const poll = () => {
            this._wd = null;
            if (!this._busy) return;
            this._tick();
            if (this._busy) this._wd = setTimeout(poll, this._cfg.watchdogMs);
        };
        this._wd = setTimeout(poll, this._cfg.watchdogMs);
    },

    /* ---------- 单帧推进（幂等：RAF 与看门狗重复调用同一时刻无副作用） ---------- */
    _tick() {
        const a = this._anim, cfg = this._cfg;
        if (!a || !this._busy) return;

        const now = (global.performance || Date).now();
        const k = Math.min(1, (now - a.t0) / a.durMs);          // ★ 墙钟进度，与帧率解耦
        const eased = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;

        cfg.pivot.rotation.y = (a.forward ? -1 : 1) * Math.PI * eased;
        if (cfg.quality === 'curl') this._applyBend(k);

        // 过半时把底下的页换成新页，翻完正好衔接
        if (!a.swapped && k >= 0.5) {
            a.swapped = true;
            const target = a.forward ? cfg.pages.right : cfg.pages.left;
            const tex = cfg.getPage ? cfg.getPage(a.forward ? a.newRight : a.newLeft) : null;
            if (target && tex) { target.material.map = tex; target.material.needsUpdate = true; }
        }

        if (k >= 1) this._finish();
    },

    _finish() {
        const a = this._anim, cfg = this._cfg;
        this._clearTimers();
        this._resetBend();
        cfg.pivot.visible = false;
        cfg.pivot.rotation.y = 0;
        cfg.pages.flip.position.copy(this._flipHome);   // 还原回翻时的镜像位移
        this._anim = null;
        this._busy = false;

        if (a && typeof cfg.onDone === 'function') {
            try { cfg.onDone({ left: a.newLeft, right: a.newRight, forward: a.forward }); }
            catch (e) { console.warn('[lp-flip] onDone 异常', e); }
        }

        // 消费队列里缓冲的连点
        if (this._queue.length) {
            const nextDir = this._queue.shift();
            this._start(nextDir);
        }
    },

    /* ---------- 纸页弯曲（quality:'curl'） ---------- */
    // z = bend(k) · sin(π·u)，u 沿页宽 0→1；bend 在纸竖直(k=0.5)时最大、两端为 0。
    // 效果：装订边与页缘留在平面内、纸面中部外拱 —— 经典"翻书鼓页"。
    // ★ 注意：sin(π·u) 关于 u=0.5 对称，故 sin(π(1-u)) ≡ sin(π·u)。
    //   这意味着回翻时翻页面镜像到左半边（u 方向反转）后，弯曲结果完全一致，
    //   因此本函数无需按 forward 分向处理 —— 这不是遗漏，改成分向反而多余。
    _applyBend(k) {
        const flip = this._cfg.pages.flip;
        const pos = flip.geometry.attributes.position;
        const base = this._base;
        if (!pos || !base) return;

        const amp = Math.sin(Math.PI * k) * this._pageW * this._cfg.bendRatio;
        if (amp < 1e-5) { this._resetBend(); return; }

        const halfW = this._pageW / 2;
        for (let i = 0; i < pos.count; i++) {
            const j = i * 3;
            const x = base[j];
            const u = (x + halfW) / this._pageW;            // 0=页根(书脊侧) 1=页缘
            pos.array[j + 2] = base[j + 2] + amp * Math.sin(Math.PI * u);
        }
        pos.needsUpdate = true;
        flip.geometry.computeVertexNormals();               // 让光照/阴影随弯曲变化
    },

    _resetBend() {
        if (!this._cfg || !this._base) return;
        const flip = this._cfg.pages.flip;
        const pos = flip.geometry && flip.geometry.attributes && flip.geometry.attributes.position;
        if (!pos) return;
        pos.array.set(this._base);
        pos.needsUpdate = true;
        flip.geometry.computeVertexNormals();
    },

    _clearTimers() {
        if (this._raf != null) { cancelAnimationFrame(this._raf); this._raf = null; }
        if (this._wd != null) { clearTimeout(this._wd); this._wd = null; }
    },

    dispose() {
        this._clearTimers();
        this._queue.length = 0;
        this._busy = false;
        this._anim = null;
        this._ready = false;
    }
};

global.LPFlip = LPFlip;
})(window);
