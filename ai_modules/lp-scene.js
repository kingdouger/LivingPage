/**
 * lp-scene.js —— 活页书「夜间书房」3D 场景模块（程序化材质，零外部资源依赖）
 *
 * 从 LivingPage.html 场景区抽出（S1 场景升级 + 模块化拆分，解决多人并发编辑冲突）。
 * 依赖：宿主页面已引入 THREE（r128）。
 *
 * 接口：
 *   const sceneAPI = LPScene.create(container);
 *   sceneAPI.scene / camera / renderer
 *   sceneAPI.board = { canvas, ctx, texture, clear(), fade() }   // 3D 黑板
 *   sceneAPI.atmosphere.update(tSec)                             // 尘埃/台灯呼吸/串灯闪烁
 *   sceneAPI.followRick(x, z)                                    // 瑞克接触阴影跟随
 *   sceneAPI.helpers = { canvasTex, woodTex, plasterTex, glowDotTex, contactShadow }
 *
 * 布局锚点：桌面 y=0 / 黑板 z=-3.4 / 瑞克默认位 (1.85, 0, 0.55)
 */
(function (global) {
'use strict';
if (!global.THREE) throw new Error('[lp-scene] 需要先引入 THREE');
const THREE = global.THREE;

function create(container) {
/* ============================================================
 * 3D 场景：书 + 瑞克
 * ============================================================ */
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x0b0f1c, 8, 20);
// 夜空渐变背景（垂直渐变，从深蓝到近黑）
(function () {
    const c = document.createElement('canvas'); c.width = 2; c.height = 256;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, '#182142'); grad.addColorStop(0.5, '#101731'); grad.addColorStop(1, '#0a0d1a');
    g.fillStyle = grad; g.fillRect(0, 0, 2, 256);
    scene.background = new THREE.CanvasTexture(c);
})();

const camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.1, 100);
camera.position.set(0.4, 1.8, 4.4);  // ★ 人眼高度，看向桌面与黑板之间
camera.lookAt(0, 0.6, -1);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(container.clientWidth, container.clientHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.toneMapping = THREE.ACESFilmicToneMapping;   // 电影级色调映射，暖光更通透
renderer.toneMappingExposure = 1.12;
container.appendChild(renderer.domElement);

/* ---------- 程序化材质工厂（全部 Canvas 生成，零外部资源依赖） ---------- */
function canvasTex(w, h, draw, repeat) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    if (repeat) t.repeat.set(repeat[0], repeat[1]);
    t.anisotropy = 8; t.encoding = THREE.sRGBEncoding;
    return t;
}
// 木纹（base 底色 / streak 纹路色 / plankRows 传数字则画地板条分割）
function woodTex(base, streak, plankRows) {
    return canvasTex(512, 512, (g, w, h) => {
        g.fillStyle = base; g.fillRect(0, 0, w, h);
        for (let i = 0; i < 110; i++) {
            g.strokeStyle = streak;
            g.globalAlpha = 0.03 + Math.random() * 0.09;
            g.lineWidth = 0.6 + Math.random() * 2.4;
            g.beginPath();
            const x = Math.random() * w;
            g.moveTo(x, 0);
            g.bezierCurveTo(x + (Math.random() - .5) * 34, h * .33, x + (Math.random() - .5) * 34, h * .66, x + (Math.random() - .5) * 26, h);
            g.stroke();
        }
        for (let i = 0; i < 3; i++) {  // 木节疤
            const cx = Math.random() * w, cy = Math.random() * h;
            g.globalAlpha = 0.15;
            for (let r = 2; r < 12; r += 3) {
                g.beginPath(); g.strokeStyle = streak; g.lineWidth = 1;
                g.ellipse(cx, cy, r * 1.7, r, 0, 0, Math.PI * 2); g.stroke();
            }
        }
        if (plankRows) {
            g.globalAlpha = 0.4; g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 2;
            for (let i = 1; i < plankRows; i++) {
                g.beginPath(); g.moveTo(0, i * h / plankRows); g.lineTo(w, i * h / plankRows); g.stroke();
            }
            g.globalAlpha = 0.2; g.strokeStyle = 'rgba(0,0,0,0.5)'; g.lineWidth = 1.5;
            for (let i = 0; i < 6; i++) {  // 竖向错缝
                const x = (i + Math.random() * .6) * w / 6;
                const row = Math.floor(Math.random() * plankRows);
                g.beginPath(); g.moveTo(x, row * h / plankRows); g.lineTo(x, (row + 1) * h / plankRows); g.stroke();
            }
        }
        g.globalAlpha = 1;
    });
}
// 墙面肌理（细颗粒噪点）
function plasterTex(base) {
    return canvasTex(512, 512, (g, w, h) => {
        g.fillStyle = base; g.fillRect(0, 0, w, h);
        for (let i = 0; i < 4200; i++) {
            g.fillStyle = Math.random() < .5 ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.045)';
            g.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
        }
    }, [3, 2]);
}
// 柔光圆点贴图（尘埃粒子/辉光点用）
function glowDotTex(inner, outer) {
    return canvasTex(64, 64, (g, w, h) => {
        const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
        grad.addColorStop(0, inner); grad.addColorStop(0.45, outer); grad.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grad; g.fillRect(0, 0, w, h);
    });
}
// 径向暗影贴图（假 AO 接触阴影）
const shadowTex = canvasTex(128, 128, (g, w, h) => {
    const grad = g.createRadialGradient(w / 2, h / 2, 4, w / 2, h / 2, w / 2);
    grad.addColorStop(0, 'rgba(0,0,0,0.5)'); grad.addColorStop(0.6, 'rgba(0,0,0,0.22)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
});
function contactShadow(radius, opacity) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(radius * 2, radius * 2),
        new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, opacity: opacity || 0.8, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    return m;
}

/* ---------- 灯光系统：暖聚光主光 + 半球环境光 + 台灯暖点光 + 窗外月光 ---------- */
scene.add(new THREE.HemisphereLight(0x3a4a6e, 0x241a10, 0.5));  // 冷天光/暖地反

const key = new THREE.SpotLight(0xffd9a8, 1.15, 14, 0.52, 0.65, 1);  // 阅读主光：聚向书桌
key.position.set(1.6, 4.2, 2.6);
key.target.position.set(0.2, 0, 0.2);
key.castShadow = true;
key.shadow.mapSize.set(1024, 1024);
key.shadow.camera.near = 1; key.shadow.camera.far = 12;
key.shadow.bias = -0.0004;
scene.add(key); scene.add(key.target);

const moon = new THREE.DirectionalLight(0x7fb0ff, 0.32);  // 窗外冷色月光
moon.position.set(-5, 2.6, -0.4); scene.add(moon);

const rim = new THREE.DirectionalLight(0x9adcff, 0.2);    // 弱青色轮廓光
rim.position.set(-3, 1.2, -2.4); scene.add(rim);

/* ============================================================
 * 夜间书房场景（程序化材质，零外部资源依赖）
 * 布局锚点不变：桌面 y=0 / 黑板 z=-3.4 / 瑞克 (1.85,0,0.55)
 * ============================================================ */
// ---- 地板（木地板条）+ 圆毯 ----
const floorTex = woodTex('#4a3624', 'rgba(24,14,7,1)', 5);
floorTex.repeat.set(6, 6);
const farFloor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30),
    new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.75 }));
farFloor.rotation.x = -Math.PI / 2; farFloor.position.y = -2.5; farFloor.receiveShadow = true; scene.add(farFloor);
const rug = new THREE.Mesh(new THREE.CircleGeometry(3.4, 40), new THREE.MeshStandardMaterial({ color: 0x4e2f3a, roughness: 0.95 }));
rug.rotation.x = -Math.PI / 2; rug.position.set(0, -2.49, 0.2); rug.receiveShadow = true; scene.add(rug);
const rugRing = new THREE.Mesh(new THREE.RingGeometry(3.15, 3.4, 40), new THREE.MeshStandardMaterial({ color: 0x8a6a4a, roughness: 0.95 }));
rugRing.rotation.x = -Math.PI / 2; rugRing.position.set(0, -2.485, 0.2); scene.add(rugRing);

// ---- 墙面（暖夜色 + 颗粒肌理 + 踢脚线）----
const backWall = new THREE.Mesh(new THREE.PlaneGeometry(20, 8),
    new THREE.MeshStandardMaterial({ map: plasterTex('#4a3a52'), roughness: 0.95 }));
backWall.position.set(0, 1.5, -3.5); backWall.receiveShadow = true; scene.add(backWall);
for (const sx of [-4, 4]) {
    const sw = new THREE.Mesh(new THREE.PlaneGeometry(8, 8),
        new THREE.MeshStandardMaterial({ map: plasterTex(sx < 0 ? '#3e3348' : '#463850'), roughness: 0.95 }));
    sw.rotation.y = sx < 0 ? Math.PI / 2 : -Math.PI / 2;
    sw.position.set(sx, 1.5, 0); sw.receiveShadow = true; scene.add(sw);
}
const skirtMat = new THREE.MeshStandardMaterial({ color: 0x2c2030, roughness: 0.8 });
const skirtBack = new THREE.Mesh(new THREE.BoxGeometry(20, 0.35, 0.08), skirtMat);
skirtBack.position.set(0, -2.33, -3.46); scene.add(skirtBack);
for (const sx of [-3.96, 3.96]) {
    const sk = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.35, 8), skirtMat);
    sk.position.set(sx, -2.33, 0); scene.add(sk);
}

// ---- 左墙夜景窗（星空+月晕，冷月光来源）----
(function buildWindow() {
    const win = new THREE.Group();
    const skyTex = canvasTex(256, 320, (g, w, h) => {
        const grad = g.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, '#0c1430'); grad.addColorStop(0.7, '#16204a'); grad.addColorStop(1, '#232f5e');
        g.fillStyle = grad; g.fillRect(0, 0, w, h);
        for (let i = 0; i < 60; i++) {
            g.globalAlpha = 0.3 + Math.random() * 0.7;
            g.fillStyle = '#dfe8ff';
            g.fillRect(Math.random() * w, Math.random() * h * 0.85, 1.6, 1.6);
        }
        g.globalAlpha = 1;
        const moonGrad = g.createRadialGradient(w * 0.68, h * 0.26, 2, w * 0.68, h * 0.26, 26);
        moonGrad.addColorStop(0, 'rgba(235,240,255,0.95)');
        moonGrad.addColorStop(0.35, 'rgba(200,215,255,0.35)');
        moonGrad.addColorStop(1, 'rgba(200,215,255,0)');
        g.fillStyle = moonGrad; g.beginPath(); g.arc(w * 0.68, h * 0.26, 26, 0, Math.PI * 2); g.fill();
    });
    const sky = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.9), new THREE.MeshBasicMaterial({ map: skyTex }));
    sky.rotation.y = Math.PI / 2; win.add(sky);
    const frameMat = new THREE.MeshStandardMaterial({ map: woodTex('#5a4230', 'rgba(30,18,8,1)'), roughness: 0.7 });
    // 窗框：上、下、左、右 + 十字棂（贴左墙 x=-3.96，框沿 x 薄、z/y 展开）
    const top = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.12, 1.7), frameMat); top.position.set(0, 0.98, 0); win.add(top);
    const bot = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.12, 1.7), frameMat); bot.position.set(0, -0.98, 0); win.add(bot);
    const lf = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.08, 0.12), frameMat); lf.position.set(0, 0, -0.8); win.add(lf);
    const rt = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.08, 0.12), frameMat); rt.position.set(0, 0, 0.8); win.add(rt);
    const mv = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.84, 0.05), frameMat); win.add(mv);
    const mh = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.05, 1.56), frameMat); win.add(mh);
    // 窗台
    const sill = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.05, 1.86), frameMat);
    sill.position.set(0.04, -1.06, 0); win.add(sill);
    win.position.set(-3.96, 1.35, -0.6);
    scene.add(win);
})();

// ---- 右墙挂画（「读万卷书」字幅）----
(function buildPoster() {
    const grp = new THREE.Group();
    const frame = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.06, 1.4),
        new THREE.MeshStandardMaterial({ map: woodTex('#3f2c1c', 'rgba(20,12,6,1)'), roughness: 0.7 }));
    grp.add(frame);
    const paperTex = canvasTex(256, 320, (g, w, h) => {
        g.fillStyle = '#e8dcc2'; g.fillRect(0, 0, w, h);
        g.fillStyle = '#7a2e2e'; g.font = 'bold 54px "Microsoft YaHei", serif';
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('读', w / 2, h * 0.22); g.fillText('万', w / 2, h * 0.42);
        g.fillText('卷', w / 2, h * 0.62); g.fillText('书', w / 2, h * 0.82);
        g.strokeStyle = 'rgba(122,46,46,0.5)'; g.lineWidth = 4;
        g.strokeRect(14, 14, w - 28, h - 28);
    });
    const paper = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 1.25), new THREE.MeshStandardMaterial({ map: paperTex, roughness: 0.9 }));
    paper.rotation.y = -Math.PI / 2; paper.position.x = -0.035; grp.add(paper);
    grp.position.set(3.97, 1.6, -1.2);
    scene.add(grp);
})();

// ---- 后墙右：书架 + 实例化彩色书脊 + 架顶小盆栽 ----
(function buildShelf() {
    const woodMat = new THREE.MeshStandardMaterial({ map: woodTex('#57402c', 'rgba(28,16,8,1)'), roughness: 0.7 });
    const shelf = new THREE.Group();
    const W = 1.9, H = 1.15, D = 0.34;
    const sideL = new THREE.Mesh(new THREE.BoxGeometry(0.07, H, D), woodMat); sideL.position.set(-W / 2, 0, 0); shelf.add(sideL);
    const sideR = sideL.clone(); sideR.position.x = W / 2; shelf.add(sideR);
    const rows = [];
    for (let i = 0; i < 3; i++) {
        const board = new THREE.Mesh(new THREE.BoxGeometry(W, 0.05, D), woodMat);
        board.position.set(0, -H / 2 + 0.05 + i * (H - 0.1) / 2, 0);
        board.castShadow = true; shelf.add(board);
        if (i < 2) rows.push(board.position.y + 0.025);   // 前两层放书
    }
    const top = new THREE.Mesh(new THREE.BoxGeometry(W + 0.1, 0.06, D + 0.05), woodMat);
    top.position.set(0, H / 2, 0); top.castShadow = true; shelf.add(top);

    const palette = ['#7a3b2e', '#2e5a4a', '#31456e', '#6e5a2e', '#5a2e5a', '#274b5e', '#70502e', '#42576b', '#5e3b52', '#3b5e46', '#6b4426', '#37536b'];
    const books = [];
    for (const rowY of rows) {
        let x = -W / 2 + 0.1;
        while (x < W / 2 - 0.08) {
            const bw = 0.055 + Math.random() * 0.05;
            if (Math.random() < 0.08) { x += 0.08; continue; }   // 随机空位
            books.push({ x: x + bw / 2, y: rowY, w: bw, h: 0.24 + Math.random() * 0.14, lean: (Math.random() < 0.12) ? (Math.random() - .5) * 0.24 : 0 });
            x += bw + 0.006;
        }
    }
    const dummy = new THREE.Object3D(), col = new THREE.Color();
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 0.2),
        new THREE.MeshStandardMaterial({ roughness: 0.82 }), books.length);
    books.forEach((b, i) => {
        dummy.position.set(b.x, b.y + b.h / 2, 0);
        dummy.rotation.set(0, 0, b.lean);
        dummy.scale.set(b.w, b.h, 0.85 + Math.random() * 0.3);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        inst.setColorAt(i, col.set(palette[i % palette.length]).offsetHSL(0, (Math.random() - 0.5) * 0.08, (Math.random() - 0.5) * 0.2));
    });
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    shelf.add(inst);

    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.05, 0.12, 12),
        new THREE.MeshStandardMaterial({ color: 0x9a5a3a, roughness: 0.8 }));
    pot.position.set(0.55, H / 2 + 0.09, 0); shelf.add(pot);
    const leafMat = new THREE.MeshStandardMaterial({ color: 0x3f7a4a, roughness: 0.7 });
    for (let i = 0; i < 5; i++) {
        const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 8), leafMat);
        leaf.scale.set(0.5, 1.6 + Math.random(), 0.5);
        const a = (i / 5) * Math.PI * 2;
        leaf.position.set(0.55 + Math.cos(a) * 0.03, H / 2 + 0.24, Math.sin(a) * 0.03);
        leaf.rotation.z = Math.cos(a) * 0.35; leaf.rotation.x = Math.sin(a) * 0.35;
        shelf.add(leaf);
    }
    shelf.position.set(2.85, 2.15, -3.3);
    scene.add(shelf);
})();

// ---- 后墙左：星月小画 + 落地绿植 ----
(function buildDecoLeft() {
    const grp = new THREE.Group();
    const fr = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.05, 0.92),
        new THREE.MeshStandardMaterial({ map: woodTex('#3f2c1c', 'rgba(20,12,6,1)'), roughness: 0.7 }));
    grp.add(fr);
    const picTex = canvasTex(256, 320, (g, w, h) => {
        g.fillStyle = '#22304e'; g.fillRect(0, 0, w, h);
        const grad = g.createLinearGradient(0, h * 0.5, 0, h);
        grad.addColorStop(0, '#3a5a8e'); grad.addColorStop(1, '#1a2440');
        g.fillStyle = grad; g.fillRect(0, h * 0.5, w, h * 0.5);
        g.fillStyle = '#e8e2ce'; g.font = '16px serif'; g.textAlign = 'center';
        g.fillText('✦ 星程 ✦', w / 2, h * 0.2);
        g.fillStyle = '#f5e9c8'; g.beginPath(); g.arc(w / 2, h * 0.62, 26, 0, Math.PI * 2); g.fill();
        g.fillStyle = '#e0a83a'; g.beginPath(); g.arc(w / 2 - 8, h * 0.6, 5, 0, Math.PI * 2); g.fill();
        g.beginPath(); g.arc(w / 2 + 9, h * 0.63, 4, 0, Math.PI * 2); g.fill();
    });
    const pic = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.8), new THREE.MeshStandardMaterial({ map: picTex, roughness: 0.85 }));
    pic.position.z = 0.03; grp.add(pic);
    grp.position.set(-2.6, 2.3, -3.44);
    scene.add(grp);

    const potG = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.2, 0.5, 14),
        new THREE.MeshStandardMaterial({ color: 0x8a5a3c, roughness: 0.85 }));
    pot.castShadow = true; potG.add(pot);
    const soil = new THREE.Mesh(new THREE.CircleGeometry(0.24, 14), new THREE.MeshStandardMaterial({ color: 0x2c1e12, roughness: 1 }));
    soil.rotation.x = -Math.PI / 2; soil.position.y = 0.25; potG.add(soil);
    const leafMat2 = new THREE.MeshStandardMaterial({ color: 0x35704a, roughness: 0.72 });
    for (let i = 0; i < 7; i++) {
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.02, 0.9 + Math.random() * 0.5, 6), leafMat2);
        const a = Math.random() * Math.PI * 2, r = 0.05 + Math.random() * 0.12;
        stem.position.set(Math.cos(a) * r, 0.55 + Math.random() * 0.3, Math.sin(a) * r);
        stem.rotation.z = (Math.random() - .5) * 0.5; stem.rotation.x = (Math.random() - .5) * 0.5;
        stem.castShadow = true; potG.add(stem);
        const blob = new THREE.Mesh(new THREE.SphereGeometry(0.09 + Math.random() * 0.05, 8, 8), leafMat2);
        blob.position.set(stem.position.x * 2.2, stem.position.y + 0.42, stem.position.z * 2.2);
        blob.castShadow = true; potG.add(blob);
    }
    potG.position.set(-3.2, -2.5, -2.6);
    scene.add(potG);
})();

// ---- 课桌（木纹桌面 + 包边 + 桌腿）----
const deskWood = woodTex('#6b4a2a', 'rgba(32,18,8,1)');
deskWood.repeat.set(2, 1);
const deskTop = new THREE.Mesh(new THREE.BoxGeometry(5, 0.08, 2.5),
    new THREE.MeshStandardMaterial({ map: deskWood, roughness: 0.5 }));
deskTop.position.set(0, -0.04, 0); deskTop.castShadow = true; deskTop.receiveShadow = true; scene.add(deskTop);
const deskEdgeMat = new THREE.MeshStandardMaterial({ color: 0x4a3018, roughness: 0.65 });
for (const dz of [1.18, -1.18]) {
    const apron = new THREE.Mesh(new THREE.BoxGeometry(4.7, 0.3, 0.08), deskEdgeMat);
    apron.position.set(0, -0.24, dz); apron.castShadow = true; scene.add(apron);
}
const legMat = new THREE.MeshStandardMaterial({ color: 0x3d2814, roughness: 0.7 });
for (const dx of [-2.2, 2.2]) for (const dz of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.4, 0.16), legMat);
    leg.position.set(dx, -1.24, dz); leg.castShadow = true; scene.add(leg);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.08, 0.24), legMat);
    foot.position.set(dx, -2.46, dz); scene.add(foot);
}
// 书/瑞克的假接触阴影（柔化桌面压边）
const bookShadow = contactShadow(1.35, 0.55); bookShadow.position.set(0, 0.002, 0); scene.add(bookShadow);
const rickShadow = contactShadow(0.58, 0.7); rickShadow.position.set(1.85, 0.004, 0.55); scene.add(rickShadow);

// ---- 台灯（黄铜关节灯 + 暖灯泡 + 假体积光锥）----
const brassMat = new THREE.MeshStandardMaterial({ color: 0x8a6a30, metalness: 0.75, roughness: 0.35 });
const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 0.05, 20), brassMat);
lampBase.position.set(2.2, 0.025, -0.9); lampBase.castShadow = true; scene.add(lampBase);
const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.52, 10), brassMat);
lampPole.position.set(2.2, 0.29, -0.9); scene.add(lampPole);
const lampJoint = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 10), brassMat);
lampJoint.position.set(2.2, 0.56, -0.9); scene.add(lampJoint);
const lampArm = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.34, 10), brassMat);
lampArm.position.set(2.08, 0.66, -0.86);
lampArm.rotation.z = 0.65; lampArm.rotation.x = 0.2; scene.add(lampArm);
const lampShade = new THREE.Mesh(new THREE.ConeGeometry(0.19, 0.2, 20, 1, true),
    new THREE.MeshStandardMaterial({ color: 0x35502e, metalness: 0.4, roughness: 0.5, side: THREE.DoubleSide, emissive: 0x2a3a1a, emissiveIntensity: 0.25 }));
lampShade.position.set(1.9, 0.78, -0.8); lampShade.rotation.z = 0.42; scene.add(lampShade);
const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffe9b8 }));
bulb.position.set(1.86, 0.72, -0.78); scene.add(bulb);
const coneTex = canvasTex(64, 128, (g, w, h) => {
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(255,224,160,0.42)');
    grad.addColorStop(0.7, 'rgba(255,214,140,0.1)');
    grad.addColorStop(1, 'rgba(255,214,140,0)');
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
});
const lampCone = new THREE.Mesh(new THREE.ConeGeometry(0.72, 1.15, 24, 1, true),
    new THREE.MeshBasicMaterial({ map: coneTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
lampCone.position.set(1.45, 0.32, -0.45);
lampCone.rotation.z = 0.5; lampCone.rotation.x = 0.28; scene.add(lampCone);
const lampLight = new THREE.PointLight(0xffd688, 0.85, 5, 1.6);
lampLight.position.set(1.88, 0.72, -0.75); scene.add(lampLight);

// ---- 桌面道具：咖啡杯 / 笔筒+铅笔 / 随手书堆 ----
(function deskProps() {
    const mug = new THREE.Group();
    const cupMat = new THREE.MeshStandardMaterial({ color: 0xb8452e, roughness: 0.45 });
    const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.065, 0.14, 18), cupMat);
    cup.position.y = 0.07; cup.castShadow = true; mug.add(cup);
    const coffee = new THREE.Mesh(new THREE.CircleGeometry(0.066, 18), new THREE.MeshStandardMaterial({ color: 0x2a1a0e, roughness: 0.3 }));
    coffee.rotation.x = -Math.PI / 2; coffee.position.y = 0.125; mug.add(coffee);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.045, 0.012, 8, 14, Math.PI),
        new THREE.MeshStandardMaterial({ color: 0xb8452e, roughness: 0.45 }));
    handle.position.set(0.078, 0.075, 0); handle.rotation.z = -Math.PI / 2; mug.add(handle);
    mug.position.set(1.62, 0, -0.72); scene.add(mug);
    const mugShadow = contactShadow(0.12, 0.5); mugShadow.position.set(1.62, 0.001, -0.72); scene.add(mugShadow);

    const holder = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.075, 0.16, 14),
        new THREE.MeshStandardMaterial({ color: 0x44608a, roughness: 0.6 }));
    holder.position.set(-1.95, 0.08, -0.7); holder.castShadow = true; scene.add(holder);
    const pencilCols = [0xe0a832, 0x3a7a4e, 0xb8452e];
    for (let i = 0; i < 3; i++) {
        const pen = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.24, 6),
            new THREE.MeshStandardMaterial({ color: pencilCols[i], roughness: 0.6 }));
        pen.position.set(-1.95 + (i - 1) * 0.025, 0.2, -0.7 + (i % 2) * 0.02);
        pen.rotation.z = (i - 1) * 0.12; scene.add(pen);
    }

    const stackCols = [0x5a3b6e, 0x3b5e46, 0x6e5a2e];
    for (let i = 0; i < 3; i++) {
        const bg = new THREE.Mesh(new THREE.BoxGeometry(0.5 - i * 0.04, 0.05, 0.68 - i * 0.05),
            new THREE.MeshStandardMaterial({ color: stackCols[i], roughness: 0.7 }));
        bg.position.set(-1.72 + i * 0.03, 0.025 + i * 0.052, 0.62 + i * 0.02);
        bg.rotation.y = (i - 1) * 0.1; bg.castShadow = true; bg.receiveShadow = true; scene.add(bg);
        const pg = new THREE.Mesh(new THREE.BoxGeometry(0.46 - i * 0.04, 0.036, 0.64 - i * 0.05),
            new THREE.MeshStandardMaterial({ color: 0xc9b896, roughness: 0.85 }));
        pg.position.copy(bg.position); pg.position.y -= 0.007; pg.rotation.copy(bg.rotation); scene.add(pg);
    }
    const stackShadow = contactShadow(0.55, 0.4); stackShadow.position.set(-1.72, 0.001, 0.62); scene.add(stackShadow);
})();

// ---- 灯下尘埃粒子（缓慢漂浮）----
const dustTex = glowDotTex('rgba(255,236,190,0.9)', 'rgba(255,220,150,0.25)');
const DUST_N = 120;
const dustGeo = new THREE.BufferGeometry();
const dustPos = new Float32Array(DUST_N * 3), dustSeed = new Float32Array(DUST_N);
for (let i = 0; i < DUST_N; i++) {
    dustPos[i * 3] = -1.6 + Math.random() * 4.2;
    dustPos[i * 3 + 1] = 0.05 + Math.random() * 2.1;
    dustPos[i * 3 + 2] = -1.6 + Math.random() * 2.6;
    dustSeed[i] = Math.random() * 100;
}
dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    size: 0.035, map: dustTex, transparent: true, opacity: 0.5,
    depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true
}));
scene.add(dust);

// ---- 后墙串灯（暖/冷灯珠，轻微闪烁）----
const fairyBulbs = [];
(function buildFairyLights() {
    const N = 22;
    const pts = [];
    for (let i = 0; i < N; i++) {
        const t = i / (N - 1);
        pts.push(new THREE.Vector3(-3.6 + t * 7.2, 3.1 + Math.sin(t * Math.PI * 3) * 0.14 - t * (1 - t) * 0.35, -3.42));
    }
    const curve = new THREE.CatmullRomCurve3(pts);
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve.getPoints(80)),
        new THREE.LineBasicMaterial({ color: 0x3a3228 })));
    const bulbGeo = new THREE.SphereGeometry(0.028, 8, 8);
    for (let i = 0; i < N; i++) {
        const b = new THREE.Mesh(bulbGeo, new THREE.MeshBasicMaterial({
            color: i % 2 === 0 ? 0xffca7a : 0x7ab8ff, transparent: true, opacity: 0.9
        }));
        b.position.copy(pts[i]); b.position.y -= 0.05;
        b.userData.phase = Math.random() * Math.PI * 2;
        fairyBulbs.push(b); scene.add(b);
    }
})();

// ---- 3D 黑板（木框 + 粉笔槽 + 粉笔/板擦，瑞克讲解时板书文字）----
const blackboardMat = new THREE.MeshStandardMaterial({ color: 0x1a2e1f, roughness: 0.85 });
const blackboard = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.8), blackboardMat);
blackboard.position.set(0, 1.6, -3.4); blackboard.castShadow = false; scene.add(blackboard);
const boardCanvas = document.createElement('canvas');
boardCanvas.width = 640; boardCanvas.height = 360;
const boardCtx = boardCanvas.getContext('2d');
function clearBoard() {
    boardCtx.fillStyle = '#1a2e1f'; boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);
    // 粉笔残留痕迹（擦拭后自然的灰白抹痕）
    for (let i = 0; i < 26; i++) {
        boardCtx.globalAlpha = 0.02 + Math.random() * 0.035;
        boardCtx.fillStyle = '#cfd8c8';
        boardCtx.save();
        boardCtx.translate(Math.random() * boardCanvas.width, Math.random() * boardCanvas.height);
        boardCtx.rotate((Math.random() - 0.5) * 0.7);
        boardCtx.fillRect(-40 - Math.random() * 50, -2, 90 + Math.random() * 70, 3 + Math.random() * 4);
        boardCtx.restore();
    }
    boardCtx.globalAlpha = 1;
}
clearBoard();
const boardTexture = new THREE.CanvasTexture(boardCanvas);
boardTexture.flipY = true; boardTexture.anisotropy = 4; boardTexture.encoding = THREE.sRGBEncoding;
blackboard.material = new THREE.MeshStandardMaterial({ map: boardTexture, roughness: 0.85 });
(function boardFrame() {
    const fm = new THREE.MeshStandardMaterial({ map: woodTex('#4e3826', 'rgba(26,16,8,1)'), roughness: 0.72 });
    const fw = 0.14, fd = 0.1;
    const top = new THREE.Mesh(new THREE.BoxGeometry(3.2 + fw * 2, fw, fd), fm);
    top.position.set(0, 1.6 + 0.9 + fw / 2, -3.42); top.castShadow = true; scene.add(top);
    const bot = new THREE.Mesh(new THREE.BoxGeometry(3.2 + fw * 2, fw, fd), fm);
    bot.position.set(0, 1.6 - 0.9 - fw / 2, -3.42); bot.castShadow = true; scene.add(bot);
    for (const sx of [-(1.6 + fw / 2), 1.6 + fw / 2]) {
        const sd = new THREE.Mesh(new THREE.BoxGeometry(fw, 1.8, fd), fm);
        sd.position.set(sx, 1.6, -3.42); sd.castShadow = true; scene.add(sd);
    }
    const tray = new THREE.Mesh(new THREE.BoxGeometry(3.1, 0.045, 0.14), fm);
    tray.position.set(0, 1.6 - 0.9 - 0.07, -3.34); scene.add(tray);
    const chalkMat = new THREE.MeshStandardMaterial({ color: 0xe8e4d8, roughness: 0.9 });
    const c1 = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.02, 0.025), chalkMat);
    c1.position.set(-0.5, 1.6 - 0.9 - 0.037, -3.33); scene.add(c1);
    const c2 = c1.clone(); c2.position.x = 0.42; c2.position.z = -3.34; scene.add(c2);
    const eraser = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.05, 0.09),
        new THREE.MeshStandardMaterial({ color: 0x5a3a2a, roughness: 0.85 }));
    eraser.position.set(0.05, 1.6 - 0.9 - 0.05, -3.33); scene.add(eraser);
})();
// 黑板擦除动画：fog 效果擦除上一段
function fadeBoard() {
    boardCtx.fillStyle = 'rgba(26,46,31,0.08)';
    boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);
    boardTexture.needsUpdate = true;
}

    // ---------- 模块接口 ----------
    return {
        scene, camera, renderer,
        board: {
            canvas: boardCanvas, ctx: boardCtx, texture: boardTexture,
            clear: clearBoard, fade: fadeBoard
        },
        atmosphere: {
            update(t) {
                if (dust.visible) {
                    const dp = dustGeo.attributes.position;
                    for (let i = 0; i < DUST_N; i++) {
                        let y = dp.getY(i) + 0.00035 + Math.sin(t + dustSeed[i]) * 0.0004;
                        let x = dp.getX(i) + Math.sin(t * 0.4 + dustSeed[i] * 2) * 0.0003;
                        if (y > 2.2) y = 0.05;
                        dp.setY(i, y); dp.setX(i, x);
                    }
                    dp.needsUpdate = true;
                }
                lampLight.intensity = 0.82 + Math.sin(t * 1.7) * 0.04 + Math.sin(t * 13.3) * 0.02;
                for (const b of fairyBulbs) b.material.opacity = 0.62 + 0.3 * Math.abs(Math.sin(t * 0.9 + b.userData.phase));
            },
            // ★ 性能护栏降级入口（配合 ai_modules/lp-perf.js）：
            // level>=2 隐藏尘埃+体积光锥；level>=3 再隐藏串灯
            setQuality(level) {
                if (level >= 2) { dust.visible = false; lampCone.visible = false; }
                if (level >= 3) { for (const b of fairyBulbs) b.visible = false; }
            }
        },
        followRick(x, z) { rickShadow.position.set(x, 0.004, z); },
        helpers: { canvasTex, woodTex, plasterTex, glowDotTex, contactShadow }
    };
}

global.LPScene = { create };
})(window);
