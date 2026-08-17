#!/usr/bin/env node
/**
 * ============================================================
 * M2.3 + M2.4 联合自动测试 (persona_topic_test.js)
 * ============================================================
 * M2.3 验收：三类合成书（学术/商业/文学）+《人性的弱点》→ 人设/音色/语速可感知差异
 * M2.4 验收：换书后黑板自动出现该书知识点（章节/概念/原则主题，零手工配置）
 * 用法: node ai_modules/eval/persona_topic_test.js
 * ============================================================
 */
'use strict';
globalThis.window = globalThis;
require('../lp-voice-engine.js');   // LPVoiceSettings
require('../lp-teachboard.js');     // LPTeachLib / LPRag
require('../lp-semantic.js');       // LPSemantic
require('../lp-persona-v2.js');     // LPPersonaV2
require('../lp-topic-miner.js');    // LPTopicMiner

const fs = require('fs');
const path = require('path');
const LPSemantic = globalThis.LPSemantic, LPPersonaV2 = globalThis.LPPersonaV2,
      LPTopicMiner = globalThis.LPTopicMiner, LPTeachLib = globalThis.LPTeachLib,
      LPTeachBoard = globalThis.LPTeachBoard;

let pass = 0, total = 0;
const ok = (cond, name) => { total++; if (cond) { pass++; console.log('  ✓ PASS ' + name); } else console.log('  ✗ FAIL ' + name); return cond; };

/* ---------- 合成书籍工厂（三类文风 + 相同结构） ---------- */
function synthBook(type) {
    const page = (no, chapter) => {
        let text = '';
        if (type === 'academic') {
            text = '实验数据表明，该理论在受限条件下成立。因此，我们可以认为，通过系统的实验设计与严谨的数据分析，能够进一步验证上述假设所推导出的结论，进而表明此方法论的可靠性。'.repeat(3);
        } else if (type === 'business') {
            text = '看数据！增长快才是硬道理。抓客户，抓转化，别磨叽。市场不等人，团队要快跑。利润说了算，就这么干，马上行动！'.repeat(3);
        } else { // literary
            text = '月光落在你的肩上，我轻轻问：你还好吗？"嗯。"她笑着说，"有你真好呀！"风起了，花瓣飘落，像谁的思念呢？'.repeat(3);
        }
        return { no, chapter: chapter.title, section: chapter.section, paragraphs: [text], text };
    };
    const toc = [];
    const pages = [];
    const chapters = [
        { title: '01 ' + (type === 'academic' ? '理论框架与假设检验' : type === 'business' ? '增长的底层逻辑' : '初见的那个黄昏'), section: '第一篇' },
        { title: '02 ' + (type === 'academic' ? '实验设计与数据分析' : type === 'business' ? '客户转化的秘诀' : '风中的思念'), section: '第二篇' }
    ];
    chapters.forEach((c, ci) => {
        toc.push({ level: 2, title: c.title, page: 1 + ci * 6 });
        for (let i = 0; i < 6; i++) pages.push(page(1 + ci * 6 + i, c));
    });
    return {
        meta: { title: type + '合成书', author: '测试', totalPages: pages.length, totalChunks: pages.length },
        toc: [{ level: 1, title: '第一篇', page: 1 }, ...toc.map(t => ({ level: 1, title: t.section + t.title, page: t.page }))].slice(0, 2).concat(toc),
        pages
    };
}

/* ==================== M2.3 文风差分 ==================== */
console.log('\n===== M2.3 性格生成 v2：文风差分测试 =====');
const T3 = { // 模拟 WB T3 输出（领域+情感倾向的启发式结论）
    academic: { persona: '严谨学者型', domain: '学术研究', tone: '理性严谨', catch: '「严格来说」', style: '先定义再推导' },
    business: { persona: '温柔智慧型', domain: '商业管理', tone: '温和亲切', catch: '「你发现了吗」', style: '鼓励式' },
    literary: { persona: '博学伙伴型', domain: '文学艺术', tone: '轻松自然', catch: '「有意思」', style: '平等交流' }
};
const profiles = {};
['academic', 'business', 'literary'].forEach(type => {
    const book = synthBook(type);
    LPSemantic.reset();
    LPSemantic.enrich(book);
    profiles[type] = LPPersonaV2.build(book, T3[type]);
    const p = profiles[type];
    console.log('  [' + type + '] persona=' + p.persona + ' voice=' + p.voice.speakerName + ' speed=' + p.voice.speed
        + (p.personaRevised ? '（修正T3: ' + p.reviseReasons[0] + '）' : '（继承T3）'));
});

ok(profiles.academic.persona === '严谨学者型' && profiles.academic.voice.speed <= -20, 'T1a 学术书：学者人设+沉稳语速(≤-20)');
ok(profiles.business.persona === '干练务实型', 'T1b 商业书：文风修正为干练务实型（短句+口语覆盖T3温柔）');
ok(profiles.business.voice.speed > profiles.academic.voice.speed, 'T1c 商业书语速 > 学术书语速（可感知差异）');
ok(profiles.literary.persona === '温柔智慧型' && profiles.literary.voice.speed < 0, 'T1d 文学书：温柔人设+慢语速');
const combos = new Set(Object.values(profiles).map(p => p.persona + '|' + p.voice.speaker + '|' + p.voice.speed));
ok(combos.size === 3, 'T1e 三本书 → 3 种不同 人设×音色×语速 组合');

// 真书档案
const realBook = JSON.parse(fs.readFileSync(path.join(__dirname, '../../books/人性的弱点.json'), 'utf8'));
LPSemantic.reset();
LPSemantic.enrich(realBook);
const realP = LPPersonaV2.build(realBook, { persona: '温柔智慧型', domain: '心理成长', tone: '温和亲切', catch: '「你发现了吗」', style: '鼓励式' });
console.log('  [人性的弱点] persona=' + realP.persona + ' voice=' + realP.voice.speakerName + ' speed=' + realP.voice.speed
    + ' vec(len=' + realP.styleVec.avgSentLen + ', dialog=' + realP.styleVec.dialog + ', intim=' + realP.styleVec.intimacy + ')');
ok(!!realP.persona && !!realP.voice.speaker && typeof realP.voice.speed === 'number', 'T2 真书档案完整（persona/voice/speed）');
ok(realP.concepts.length > 0 && realP.readingMinutes > 60, 'T3 档案卡数据：概念Top5(' + realP.concepts.slice(0, 3).join('、') + ') + 阅读时长(' + realP.readingMinutes + '分钟)');
ok(typeof realP.signature === 'string' && realP.signature.length > 5, 'T4 开场签名语：' + realP.signature);

/* ==================== M2.4 随书黑板 ==================== */
console.log('\n===== M2.4 知识点自动挖掘：随书黑板测试 =====');
const mined = LPTopicMiner.install(realBook);
console.log('  挖掘结果：章节主题 ' + mined.chapterTopics.length + ' / 概念主题 ' + mined.conceptTopics.length + ' / 原则清单 ' + mined.principleTopics.length);

ok(mined.chapterTopics.length >= 25, 'T5 章节主题≥25（toc level2 有30章）');
ok(LPTeachLib.topics.every(t => !t.title.includes('质能') && !t.title.includes('洛伦兹')), 'T6 相对论演示主题已退场（clear生效）');

// 匹配抽查：书内章节名/概念提问 → 命中随书主题
ok(!!LPTeachBoard.match('待人接物的第一大忌是什么'), 'T7a 章节名提问命中随书主题');
ok(!!LPTeachBoard.match('怎么看待赞赏'), 'T7b 书内概念提问命中');
const pm = LPTeachBoard.match('批评但不招人恨');
ok(!!pm && pm.title.includes('批评'), 'T7c 命中主题标题含章节关键词：' + (pm ? pm.title : '(无)'));

// 原则清单（卡耐基书应有"原则一/二/…"句式）
ok(mined.principleTopics.length === 1 && mined.principleTopics[0].points.length >= 4, 'T8 原则清单自动提炼：' + (mined.principleTopics[0] ? mined.principleTopics[0].points[0].slice(0, 24) + '…' : '(无)'));

// 换书差分：合成学术书主题与真书完全不同
LPTopicMiner.install(synthBook('academic'));
ok(!!LPTeachBoard.match('理论框架与假设检验') && !LPTeachBoard.match('待人接物的第一大忌'), 'T9 换书演示：黑板主题随书切换（学术书命中/旧书主题退场）');

// 恢复真书主题
LPTopicMiner.install(realBook);

console.log('\n===== 结果: ' + pass + '/' + total + ' 通过 =====');
process.exit(pass === total ? 0 : 1);
