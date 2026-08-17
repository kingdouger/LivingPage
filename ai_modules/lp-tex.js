/**
 * lp-tex.js —— 活页书程序化纹理工厂（共享模块，零外部资源依赖）
 *
 * 从 lp-scene.js 的材质工厂抽出为独立模块，供多个页面（LivingPage / Rick相对论3D场景 / 未来页面）
 * 复用同一套视觉语言：木纹 / 墙面肌理 / 柔光圆点 / 接触阴影。
 *
 * 依赖：宿主页面已引入 THREE（r128）。
 * 接口（window.LPTex）：
 *   LPTex.canvasTex(w, h, draw, repeat)          → THREE.CanvasTexture
 *   LPTex.woodTex(base, streak, plankRows)       → 木纹贴图（plankRows=画地板条）
 *   LPTex.plasterTex(base)                       → 墙面颗粒肌理
 *   LPTex.glowDotTex(inner, outer)               → 柔光圆点（粒子/辉光）
 *   LPTex.contactShadow(radius, opacity)         → 假 AO 接触阴影 Mesh（平面，需自行摆位）
 */
(function (global) {
'use strict';
if (!global.THREE) throw new Error('[lp-tex] 需要先引入 THREE');
const THREE = global.THREE;

function canvasTex(w, h, draw, repeat) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    if (repeat) t.repeat.set(repeat[0], repeat[1]);
    t.anisotropy = 8; t.encoding = THREE.sRGBEncoding;
    return t;
}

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

function plasterTex(base) {
    return canvasTex(512, 512, (g, w, h) => {
        g.fillStyle = base; g.fillRect(0, 0, w, h);
        for (let i = 0; i < 4200; i++) {
            g.fillStyle = Math.random() < .5 ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.045)';
            g.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
        }
    }, [3, 2]);
}

function glowDotTex(inner, outer) {
    return canvasTex(64, 64, (g, w, h) => {
        const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
        grad.addColorStop(0, inner); grad.addColorStop(0.45, outer); grad.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grad; g.fillRect(0, 0, w, h);
    });
}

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

global.LPTex = { canvasTex, woodTex, plasterTex, glowDotTex, contactShadow };
})(window);
