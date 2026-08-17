/**
 * flip_engine_test.js —— LPFlip 翻页引擎无头逻辑测试
 *
 * 重点验证 T6 方案要解决的事故：**RAF 冻结时书永久卡死**。
 * 旧实现 `t += 1/60; requestAnimationFrame(step)` 在后台标签中 RAF 被挂起 →
 * step 永不触发 → flipping 永久 true → 回前台后所有翻页失效。
 *
 * 本测试用可控的假 RAF/假时钟复现该场景，断言新引擎能靠看门狗收尾。
 * 运行：node ai_modules/eval/flip_engine_test.js
 */
'use strict';

/* ---------- 最小 THREE 替身（只实现引擎用到的部分） ---------- */
class FakeBufferAttr {
    constructor(count) { this.count = count; this.array = new Float32Array(count * 3); this.needsUpdate = false; }
}
class FakePlaneGeometry {
    constructor(w, h, sx, sy) {
        this.parameters = { width: w, height: h };
        const count = (sx + 1) * (sy + 1);
        this.attributes = { position: new FakeBufferAttr(count) };
        // 铺出 x 坐标，令 _applyBend 的 u 计算有真实输入
        const pos = this.attributes.position;
        let i = 0;
        for (let row = 0; row <= sy; row++) {
            for (let col = 0; col <= sx; col++) {
                pos.array[i * 3] = -w / 2 + (w * col / sx);
                pos.array[i * 3 + 1] = -h / 2 + (h * row / Math.max(1, sy));
                pos.array[i * 3 + 2] = 0;
                i++;
            }
        }
        this.normalsComputed = 0;
        this.disposed = false;
    }
    computeVertexNormals() { this.normalsComputed++; }
    computeBoundingBox() { this.boundingBox = { min: { x: -0.5, y: -0.5 }, max: { x: 0.5, y: 0.5 } }; }
    dispose() { this.disposed = true; }
}
class FakeVec3 {
    constructor(x, y, z) { this.x = x; this.y = y; this.z = z; }
    clone() { return new FakeVec3(this.x, this.y, this.z); }
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
}
function mesh(w, h) {
    return {
        geometry: new FakePlaneGeometry(w, h, 1, 1),
        material: { map: null, needsUpdate: false },
        position: new FakeVec3(w / 2, 0.04, 0.02)
    };
}

/* ---------- 可控时钟 + 可开关的 RAF ---------- */
let NOW = 1000;
let rafQueue = [];
let rafFrozen = false;           // ★ 模拟后台标签：RAF 完全挂起
let timeoutQueue = [];
let rafIdSeq = 1, toIdSeq = 1;

const win = {
    performance: { now: () => NOW },
    requestAnimationFrame(fn) { const id = rafIdSeq++; rafQueue.push({ id, fn }); return id; },
    cancelAnimationFrame(id) { rafQueue = rafQueue.filter(r => r.id !== id); },
    setTimeout(fn, ms) { const id = toIdSeq++; timeoutQueue.push({ id, fn, due: NOW + (ms || 0) }); return id; },
    clearTimeout(id) { timeoutQueue = timeoutQueue.filter(t => t.id !== id); }
};
win.THREE = { PlaneGeometry: FakePlaneGeometry };

// 推进虚拟时间：dtMs 毫秒，期间按需触发 RAF（未冻结时）与到期的 setTimeout
function advance(dtMs, stepMs) {
    stepMs = stepMs || 16;
    const target = NOW + dtMs;
    while (NOW < target) {
        NOW = Math.min(target, NOW + stepMs);
        if (!rafFrozen) {
            const due = rafQueue; rafQueue = [];
            due.forEach(r => r.fn(NOW));
        }
        const dueT = timeoutQueue.filter(t => t.due <= NOW);
        timeoutQueue = timeoutQueue.filter(t => t.due > NOW);
        dueT.forEach(t => t.fn());
    }
}

/* ---------- 加载被测模块（IIFE 需要 window 上的 THREE/RAF/setTimeout） ---------- */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'lp-flip.js'), 'utf8');
const sandbox = {
    window: win, THREE: win.THREE, console,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    setTimeout: win.setTimeout, clearTimeout: win.clearTimeout,
    performance: win.performance
};
sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const LPFlip = win.LPFlip;

/* ---------- 测试脚手架 ---------- */
let pass = 0, fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

function setup(opts) {
    opts = opts || {};
    const state = { left: 5, right: 6, total: 210, doneCalls: [], startCalls: [] };
    const pages = { left: mesh(1.06, 1.5), right: mesh(1.06, 1.5), flip: mesh(1.06, 1.5) };
    const pivot = { rotation: { y: 0 }, visible: false };
    rafQueue = []; timeoutQueue = []; rafFrozen = false;
    LPFlip.dispose();
    LPFlip.init({
        book: {}, pivot, pages,
        getPage: (n) => ({ __page: n }),
        total: () => state.total,
        spread: () => ({ left: state.left, right: state.right }),
        duration: opts.duration || 0.5,
        quality: opts.quality || 'curl',
        onFlipStart: (fwd) => state.startCalls.push(fwd),
        onDone: (info) => {
            state.doneCalls.push(info);
            state.left = info.left; state.right = info.right;   // 页面侧推进页码
        }
    });
    return { state, pages, pivot };
}

console.log('\n=== LPFlip 翻页引擎测试 ===\n');

/* T1：正常翻页在 duration 内完成，页码正确推进 */
console.log('[T1] 正常正翻');
{
    const { state, pivot } = setup({ duration: 0.5 });
    const accepted = LPFlip.next();
    ok(accepted === true, '受理翻页请求');
    ok(LPFlip.isBusy() === true, '进入忙状态');
    ok(pivot.visible === true, '翻页轴显形');
    advance(200);
    ok(LPFlip.isBusy() === true, '中途仍在动画中（200ms < 500ms）');
    advance(400);
    ok(LPFlip.isBusy() === false, '超过 duration 后动画结束');
    ok(state.doneCalls.length === 1, 'onDone 恰好回调 1 次', 'got ' + state.doneCalls.length);
    ok(state.left === 6 && state.right === 7, '页码推进 5/6 → 6/7', state.left + '/' + state.right);
    ok(pivot.visible === false, '翻页轴收起');
}

/* T2：★ 核心 —— RAF 完全冻结（后台标签）时不得卡死 */
console.log('\n[T2] ★ RAF 冻结兜底（旧实现在此永久卡死）');
{
    const { state } = setup({ duration: 0.5 });
    rafFrozen = true;                      // 切到后台：RAF 挂起
    LPFlip.next();
    ok(LPFlip.isBusy() === true, '翻页已启动');
    advance(2000, 100);                    // 后台待 2 秒，只有 setTimeout 在跑
    ok(LPFlip.isBusy() === false, '★ 看门狗完成动画，忙标志已释放（不卡死）');
    ok(state.doneCalls.length === 1, '★ onDone 正常回调（页码不丢）');
    ok(state.left === 6 && state.right === 7, '★ 页码正确推进', state.left + '/' + state.right);

    rafFrozen = false;                     // 回到前台
    const again = LPFlip.next();
    ok(again === true, '★ 回前台后翻页仍可用（旧实现此处永久失效）');
    advance(600);
    ok(state.left === 7 && state.right === 8, '★ 后续翻页正常', state.left + '/' + state.right);
}

/* T3：进度与帧率解耦 —— 低帧(每帧100ms)与高帧(每帧8ms)完成时间应一致 */
console.log('\n[T3] 帧率解耦（旧实现 t+=1/60 会随帧率漂移）');
{
    const a = setup({ duration: 0.5 });
    LPFlip.next(); advance(520, 8);        // 高帧率
    const doneHi = a.state.doneCalls.length === 1 && !LPFlip.isBusy();

    const b = setup({ duration: 0.5 });
    LPFlip.next(); advance(520, 100);      // 低帧率（每帧 100ms）
    const doneLo = b.state.doneCalls.length === 1 && !LPFlip.isBusy();

    ok(doneHi && doneLo, '高帧率与低帧率都在 ~520ms 完成（墙钟一致）',
        'hi=' + doneHi + ' lo=' + doneLo);
}

/* T4：连点排队（≤2 缓冲，不丢操作） */
console.log('\n[T4] 连点排队');
{
    const { state } = setup({ duration: 0.5 });
    ok(LPFlip.next() === true, '第 1 次立即执行');
    ok(LPFlip.next() === true, '第 2 次进队列');
    ok(LPFlip.next() === true, '第 3 次进队列（队列满 2）');
    ok(LPFlip.next() === false, '第 4 次被拒（超出缓冲上限）');
    advance(2000, 16);
    ok(state.doneCalls.length === 3, '排队的 3 次全部播完', 'got ' + state.doneCalls.length);
    ok(state.left === 8 && state.right === 9, '页码累计推进 5/6 → 8/9', state.left + '/' + state.right);
}

/* T5：边界保护 */
console.log('\n[T5] 边界保护');
{
    const { state } = setup({ duration: 0.5 });
    state.left = 1; state.right = 2;
    ok(LPFlip.prev() === false, '首页不可回翻');
    state.left = 209; state.right = 210;
    ok(LPFlip.next() === false, '末页不可正翻');
    ok(LPFlip.isBusy() === false, '越界请求不留下忙状态');
}

/* T6：回翻镜像位移与还原 */
console.log('\n[T6] 回翻镜像与还原');
{
    const { state, pages } = setup({ duration: 0.5 });
    const homeX = pages.flip.position.x;
    ok(homeX > 0, '翻页面初始位于右半边 (x=' + homeX.toFixed(3) + ')');
    LPFlip.prev();
    ok(pages.flip.position.x === -Math.abs(homeX), '回翻时镜像到左半边');
    advance(600);
    ok(pages.flip.position.x === homeX, '翻完还原到初始位置（不残留位移）');
    ok(state.left === 4 && state.right === 5, '回翻页码 5/6 → 4/5', state.left + '/' + state.right);
}

/* T7：curl 弯曲写入顶点 + flat 降级不写 */
console.log('\n[T7] 弯曲与性能降级');
{
    const { pages } = setup({ duration: 0.5, quality: 'curl' });
    ok(pages.flip.geometry.parameters.width === 1.06, '几何已换为分段网格');
    ok(pages.flip.geometry.attributes.position.count > 4, '分段网格顶点数 > 4（可弯曲）',
        'count=' + pages.flip.geometry.attributes.position.count);
    LPFlip.next();
    advance(250, 16);                       // 推到 k≈0.5，弯曲幅度最大
    const zs = [];
    const pos = pages.flip.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) zs.push(Math.abs(pos.array[i * 3 + 2]));
    ok(Math.max.apply(null, zs) > 1e-4, 'curl 模式：纸面已产生 Z 向弯曲',
        'maxZ=' + Math.max.apply(null, zs).toFixed(5));
    advance(600);
    const zs2 = [];
    for (let i = 0; i < pos.count; i++) zs2.push(Math.abs(pos.array[i * 3 + 2]));
    ok(Math.max.apply(null, zs2) < 1e-6, '翻完弯曲已抹平（不残留形变）');

    const b = setup({ duration: 0.5, quality: 'flat' });
    LPFlip.next();
    advance(250, 16);
    const p2 = b.pages.flip.geometry.attributes.position;
    let maxZ = 0;
    for (let i = 0; i < p2.count; i++) maxZ = Math.max(maxZ, Math.abs(p2.array[i * 3 + 2]));
    ok(maxZ < 1e-6, 'flat 模式：不写顶点弯曲（省算力）', 'maxZ=' + maxZ);
    advance(600);
    ok(b.state.doneCalls.length === 1, 'flat 模式同样正常收尾');
}

/* T8：中途换页纹理只发生一次 */
console.log('\n[T8] 过半换页纹理');
{
    const { state, pages } = setup({ duration: 0.5 });
    LPFlip.next();
    advance(100, 16);
    ok(pages.right.material.map === null, '未过半时不换底页纹理');
    advance(200, 16);
    ok(pages.right.material.map && pages.right.material.map.__page === 7,
        '过半后右页换成新页(7)', JSON.stringify(pages.right.material.map));
    advance(400);
    ok(state.doneCalls.length === 1, '收尾正常');
}

console.log('\n=== 结果：' + pass + ' 通过 / ' + fail + ' 失败 ===\n');
process.exit(fail === 0 ? 0 : 1);
