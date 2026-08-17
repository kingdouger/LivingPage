/**
 * ============================================================
 * LivingPage 知识点自动挖掘 (lp-topic-miner.js)
 * ============================================================
 * 职责：M2.4 —— 从书籍数据自动生成教学黑板主题，实现"换书演示"：
 *   任何一本书 load 后，黑板即可回答该书章节/概念问题，零手工配置。
 *
 * 挖掘来源（三路）：
 *   ① 章节主题：toc level=2 章节 → 章名做 keywords + 章内高频词，
 *      章摘要句做 points（读者问章名/章内概念即命中）
 *   ② 概念主题：__semantic.concepts top 概念 + 共现边 → "概念关联卡"
 *   ③ 原则句主题：正文中"原则X/N"式编号句（自助类书籍惯例）提取为核心要点
 *
 * ------------------ 接口契约 ------------------
 * LPTopicMiner.install(book)   // 一键：clear 旧主题 → mine → register 进 LPTeachLib
 *                             // 返回 {chapterTopics, conceptTopics, principleTopics}
 * LPTopicMiner.mine(book)      // 仅挖掘，返回主题数组（不注册）
 * 主题 schema 与 LPTeachLib.register 一致：{keywords,title,subtitle,formulas,points,steps,diagram}
 *
 * 依赖：lp-teachboard.js（LPTeachLib/LPRag）、建议先 LPSemantic.enrich(book)
 * ============================================================
 */
(function (global) {
'use strict';

const LPTopicMiner = {
    version: '1.0',
    NOISE_CHAPTER: ['版权', '目录', '答疑'],

    // 是否噪声章节
    _isNoise(title) {
        title = String(title || '');
        return this.NOISE_CHAPTER.some(n => title.indexOf(n) === 0) || title.trim() === '';
    },

    // 章内页集合
    _pagesOf(book, pageFrom, pageTo) {
        return (book.pages || []).filter(p => p.no >= pageFrom && p.no <= pageTo);
    },

    /* ---------- 三路挖掘 ---------- */
    mine(book) {
        const out = { chapterTopics: [], conceptTopics: [], principleTopics: [] };
        const toc = (book.toc || []).filter(t => t.level === 2 && !this._isNoise(t.title));

        // ① 章节主题
        toc.forEach((t, i) => {
            const next = toc[i + 1];
            const to = next ? next.page - 1 : (book.meta && book.meta.totalPages) || 9999;
            const pages = this._pagesOf(book, t.page, to).filter(p => (p.text || '').trim());
            if (!pages.length) return;

            // 章内高频词（页keywords累计频次 top6，排除跨章通用词）
            const kwCount = new Map();
            pages.forEach(p => (p.keywords || []).forEach(k => kwCount.set(k, (kwCount.get(k) || 0) + 1)));
            const topKw = [...kwCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(e => e[0]);

            // 章摘要句（取章首页 summary + 最长页 summary）
            const points = [];
            const first = pages[0];
            if (first && first.summary) points.push(first.summary);
            const mid = pages[Math.floor(pages.length / 2)];
            if (mid && mid.summary && mid !== first && points.length < 3) points.push(mid.summary);

            const titleClean = String(t.title).replace(/^\d+[\.、\s]*/, '').trim() || t.title;
            out.chapterTopics.push({
                keywords: [titleClean, t.title, ...topKw].filter(Boolean),
                title: titleClean,
                subtitle: (book.meta && book.meta.title ? '《' + book.meta.title + '》· ' : '') + (pages[0] && (pages[0].section || '') || '章节'),
                formulas: [],
                points: points.length ? points : ['（本章要点挖掘中，可直接向数字人提问本章节）'],
                steps: [],
                diagram: { type: 'generic', label: titleClean.slice(0, 12) }
            });
        });

        // ② 概念主题（top3 概念关联卡，用共现边做 points）
        const sem = book.__semantic;
        if (sem && sem.concepts && sem.concepts.length) {
            sem.concepts.slice(0, 3).forEach(c => {
                const related = (sem.cooc || []).filter(e => e.a === c || e.b === c).slice(0, 3)
                    .map(e => (e.a === c ? e.b : e.a) + '（共现' + e.w + '次）');
                out.conceptTopics.push({
                    keywords: [c],
                    title: '核心概念：' + c,
                    subtitle: '《' + ((book.meta && book.meta.title) || '') + '》全书关联',
                    formulas: [],
                    points: related.length
                        ? ['「' + c + '」在全书反复出现，与以下概念紧密关联：', ...related.map(r => '· ' + r)]
                        : ['「' + c + '」是本书高频核心概念，向数字人提问可定位相关章节。'],
                    steps: [],
                    diagram: { type: 'spacetime' }
                });
            });
        }

        // ③ 原则句主题（"原则X"编号句，卡耐基式自助书惯例）
        // 匹配宿主用整页 text：解析器会把"原则一"和内容句拆成相邻段落（paragraphs 中分离），
        // 而 text 里保留 "原则一\n\n不要批评…" 相连形态；全书每篇重新编号，去重键=编号+内容
        const principles = [];
        (book.pages || []).forEach(p => {
            const txt = String(p.text || '');
            const re = /(原则[一二三四五六七八九十百\d]+)\s*[::]?\s*([^\n。！？]{4,40})/g;
            let m;
            while ((m = re.exec(txt)) !== null) {
                const title = m[1].trim(), body = m[2].trim();
                if (body.length < 4) continue;
                const key = title + '|' + body;
                if (!principles.some(x => x.key === key)) {
                    principles.push({ key, title, text: body, page: p.no });
                }
            }
        });
        if (principles.length >= 2) {
            out.principleTopics.push({
                keywords: ['原则', '黄金法则', '书里教的原则', ...[...new Set(principles.map(x => x.title))].slice(0, 4)],
                title: '本书原则清单（共' + principles.length + '条）',
                subtitle: '全书提炼 · 自动挖掘',
                formulas: [],
                points: principles.slice(0, 6).map(x => x.title + ' ' + x.text + '（第' + x.page + '页）'),
                steps: [],
                diagram: { type: 'generic', label: '原则清单' }
            });
        }

        return out;
    },

    /* ---------- 一键安装：清旧 → 注册 ---------- */
    install(book) {
        const Lib = global.LPTeachLib;
        if (!Lib) { console.warn('[LPTopicMiner] LPTeachLib 未加载，无法安装'); return null; }
        const mined = this.mine(book);
        Lib.clear(); // 相对论演示主题退场，随书主题接管
        const all = [...mined.chapterTopics, ...mined.conceptTopics, ...mined.principleTopics];
        Lib.register(all);
        console.log('[M2.4] 随书主题已安装：章节' + mined.chapterTopics.length
            + ' / 概念' + mined.conceptTopics.length
            + (mined.principleTopics.length ? ' / 原则清单1' : ''));
        return mined;
    }
};

global.LPTopicMiner = LPTopicMiner;

})(typeof window !== 'undefined' ? window : globalThis);
