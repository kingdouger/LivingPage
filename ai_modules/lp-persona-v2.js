/**
 * ============================================================
 * LivingPage 性格生成 v2 (lp-persona-v2.js)
 * ============================================================
 * 职责：M2.3 —— 在 WB 的 T3 启发式（领域词表+情感倾向）之上叠加
 *   ① 文风特征分析（句长/语气/标点/对话比/人称亲密度的量化向量）
 *   ② 人设 → 音色/语速 自动映射（接入 LPVoice 设置）
 *   ③ 性格档案卡数据（供 WB 出 UI：档案卡/开场介绍）
 *
 * 【纯函数·零副作用】不直接改语音设置，返回档案由宿主应用。
 *
 * ------------------ 接口契约 ------------------
 * LPPersonaV2.analyzeStyle(book)        // 文风向量 {avgSentLen, exclam, question, dialog, intimacy, formal, colloquial}
 * LPPersonaV2.build(book, t3Persona)    // 完整档案（t3Persona = WB T3 的 mapPersona 输出，可选）
 *   → { persona, domain, tone, catch, style,           // 继承/修正后的人设
 *       voice: { speaker, speakerName, speed },        // 音色+语速映射
 *       styleVec: {...},                               // 文风向量（透明可解释）
 *       concepts: [top5], readingMinutes, signature }   // 档案卡数据
 * LPPersonaV2.applyVoice(profile)       // 写入 LPVoiceSettings（speaker/speed），返回是否变更
 *
 * 依赖：无硬依赖；book 需先经 LPSemantic.enrich（消费 concepts）。
 * ============================================================
 */
(function (global) {
'use strict';

/* ==================== 音色库（豆包 bigtts 常用音色） ==================== */
const VOICES = {
    gentle:  { speaker: 'zh_female_vv_jupiter_bigtts',          name: '温柔女声·VV',   speed: -35 },
    scholar: { speaker: 'zh_male_beijingxiaoye_8004_mars_bigtts', name: '沉稳男声·北京小爷', speed: -20 },
    sharp:   { speaker: 'zh_male_beijingxiaoye_8004_mars_bigtts', name: '利落男声·北京小爷', speed: 5 },
    pragmat: { speaker: 'zh_female_sichuan_8004_mars_bigtts',   name: '干练女声·川渝',  speed: 0 },
    poet:    { speaker: 'zh_female_vv_jupiter_bigtts',          name: '温柔女声·VV',   speed: -30 },
    buddy:   { speaker: 'zh_female_vv_jupiter_bigtts',          name: '温柔女声·VV',   speed: -25 }
};

/* ==================== 文风分析 ==================== */
const FORMAL_MARKS = ['因此', '所以', '由此', '表明', '证明', '综上', '可见', '进而', '即是说', '换言之', '通常', '一般而言', '可以认为'];
const COLLOQ_MARKS = ['吧', '呢', '呀', '啦', '嘛', '哈', '哦', '嗨'];
const INTIMATE_WORDS = ['你', '我', '我们', '咱们', '你我都'];

const LPPersonaV2 = {
    version: '2.0',

    // 文风向量：基于前 80 页正文（约一本书风格稳定样本）
    analyzeStyle(book) {
        const pages = (book.pages || []).slice(0, 80);
        let text = '';
        pages.forEach(p => { text += (p.text || '') + '\n'; });
        text = text.slice(0, 60000);

        // 句子切分
        const sents = text.split(/[。！？!?；;\n]+/).map(s => s.trim()).filter(s => s.length > 1);
        const sentCount = Math.max(1, sents.length);
        const avgSentLen = sents.reduce((a, s) => a + s.length, 0) / sentCount;

        // 标点风格
        const exclam = (text.match(/[！!]/g) || []).length / Math.max(1, sentCount);
        const question = (text.match(/[？?]/g) || []).length / Math.max(1, sentCount);
        // 对话体（引号密度，含半角引号——部分解析器/测试语料用半角）
        const dialog = (text.match(/[“”「」『』"']/g) || []).length / Math.max(1, sentCount);
        // 人称亲密
        let intim = 0;
        INTIMATE_WORDS.forEach(w => { intim += (text.split(w).length - 1); });
        const intimacy = intim / Math.max(1, sentCount);
        // 书面 vs 口语
        let fm = 0;
        FORMAL_MARKS.forEach(w => { fm += (text.split(w).length - 1); });
        let cq = 0;
        COLLOQ_MARKS.forEach(w => { cq += (text.split(w).length - 1); });
        const formal = fm / Math.max(1, sentCount);
        const colloquial = cq / Math.max(1, sentCount);

        return {
            avgSentLen: Math.round(avgSentLen * 10) / 10,
            exclam: Math.round(exclam * 1000) / 1000,
            question: Math.round(question * 1000) / 1000,
            dialog: Math.round(dialog * 1000) / 1000,
            intimacy: Math.round(intimacy * 1000) / 1000,
            formal: Math.round(formal * 1000) / 1000,
            colloquial: Math.round(colloquial * 1000) / 1000
        };
    },

    // 文风向量 → 人设修正（覆盖/微调 T3 结论）
    _revise(t3, v) {
        let persona = t3 && t3.persona ? t3.persona : '博学伙伴型';
        const reasons = [];
        // 强书面 + 长句 → 学者化
        if (v.formal > 0.10 && v.avgSentLen > 28 && v.colloquial < 0.15) {
            if (persona !== '严谨学者型') { persona = '严谨学者型'; reasons.push('书面语密度高+长句（formal=' + v.formal + ', len=' + v.avgSentLen + '）'); }
        }
        // 高对话体+高亲密 → 温柔陪伴感
        if (v.dialog > 1.2 && v.intimacy > 0.8 && v.exclam > 0.08) {
            if (persona !== '犀利毒舌型') { persona = '温柔智慧型'; reasons.push('对话体+亲昵人称+感叹（dialog=' + v.dialog + '）'); }
        }
        // 短句 + 祈使/口语 → 务实利落
        // 路径A：语气词密集（吧/呢/呀…）；路径B：短促祈使+高感叹+低对话体（商业书常见：无语气词但句句短促有力）
        // dialog<0.5 守卫：高对话体文学书已由上条判为温柔智慧型，不覆盖
        if (v.avgSentLen < 16 && v.formal < 0.05 && v.dialog < 0.5
            && (v.colloquial > 0.35 || v.exclam > 0.10)) {
            persona = '干练务实型';
            reasons.push('短句+' + (v.colloquial > 0.35 ? '语气词口语' : '祈使感叹')
                + '（len=' + v.avgSentLen + ', colloq=' + v.colloquial + ', exclam=' + v.exclam + '）');
        }
        // 诗歌感：问句+感叹双高 + 短句
        if (v.question > 0.12 && v.exclam > 0.12 && v.avgSentLen < 22 && persona === '博学伙伴型') {
            persona = '温柔智慧型'; reasons.push('问句感叹双高（q=' + v.question + ', e=' + v.exclam + '）');
        }
        return { persona, reasons };
    },

    // 人设 → 音色映射（speed 在基础值上按文风微调：口语+快，书面-慢）
    _voiceOf(persona, v) {
        const map = {
            '温柔智慧型': VOICES.gentle, '犀利毒舌型': VOICES.sharp, '严谨学者型': VOICES.scholar,
            '干练务实型': VOICES.pragmat, '耐心工程师型': VOICES.buddy, '博学伙伴型': VOICES.buddy
        };
        const base = map[persona] || VOICES.buddy;
        let speed = base.speed;
        if (v.colloquial > 0.30) speed += 8;    // 口语书 → 稍快更自然
        if (v.formal > 0.12) speed -= 8;        // 书面书 → 更稳
        speed = Math.max(-50, Math.min(30, speed));
        return { speaker: base.speaker, speakerName: base.name, speed };
    },

    // 完整档案
    build(book, t3) {
        const v = this.analyzeStyle(book);
        const rev = this._revise(t3, v);
        const voice = this._voiceOf(rev.persona, v);
        const sem = book.__semantic || { concepts: [] };
        const totalChars = (book.pages || []).reduce((a, p) => a + (p.text || '').length, 0);
        const readingMinutes = Math.round(totalChars / 500); // 500字/分钟

        const SIG = {
            '温柔智慧型': '陪你读书，慢慢来，书里有答案。',
            '犀利毒舌型': '别绕弯子，这本书讲透了就是这几件事。',
            '严谨学者型': '让我们回到文本，逐层看它的论证。',
            '干练务实型': '直接说重点，这本书能用上的就这些。',
            '耐心工程师型': '别急，我把它拆成一步步给你讲。',
            '博学伙伴型': '有意思，我陪你一起把这本书读透。'
        };

        return {
            persona: rev.persona,
            personaRevised: rev.reasons.length > 0,   // 是否覆盖了 T3 结论
            reviseReasons: rev.reasons,
            domain: (t3 && t3.domain) || '通识',
            tone: (t3 && t3.tone) || '亲切自然',
            catch: (t3 && t3.catch) || '「有意思，让我帮你理一理」',
            style: (t3 && t3.style) || '平等交流，用类比和例子让概念易懂',
            voice: voice,
            styleVec: v,
            concepts: (sem.concepts || []).slice(0, 5),
            readingMinutes: readingMinutes,
            signature: SIG[rev.persona] || SIG['博学伙伴型']
        };
    },

    // 应用音色到 LPVoiceSettings（存在才写）
    applyVoice(profile) {
        const S = global.LPVoiceSettings;
        if (!S || !profile || !profile.voice) return false;
        const old = S.data.speaker + '|' + S.data.speed;
        S.data.speaker = profile.voice.speaker;
        S.data.speed = profile.voice.speed;
        try { localStorage.setItem('livingpage_voice', JSON.stringify(S.data)); } catch (e) {}
        return (S.data.speaker + '|' + S.data.speed) !== old;
    }
};

global.LPPersonaV2 = LPPersonaV2;

})(typeof window !== 'undefined' ? window : globalThis);
