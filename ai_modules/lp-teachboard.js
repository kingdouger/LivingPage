/**
 * ============================================================
 * LivingPage 教学黑板模块 (lp-teachboard.js)  v1.0
 * ============================================================
 * 职责：教学辅助黑板（侧边悬浮/可拖/可关/联动对话）
 *   - LPTeachLib  教学知识库（主题: keywords/title/formulas/points/steps/diagram）
 *   - LPRag       本地RAG检索链（原文语料 + 中文2-gram + IDF加权 + 高亮引用）
 *   - LPTeachBoard 黑板UI（公式/粉笔风SVG图解/知识点/分步/原文引用/讲解区）
 *
 * 来源：从 Rick相对论3D场景.html 抽取产品化（M1.4 准备工作）
 * 改进：① UI/CSS自注入（lp-tb-前缀，宿主零准备） ② 修复SVG图解label未转义
 *       的XSS注入漏洞 ③ 知识库/语料库开放 register/setCorpus（M2文档活化注入口）
 *       ④ bindVoice 一行接线语音联动
 *
 * ------------------ 接口契约 ------------------
 * LPTeachBoard.init({ corner:'right'|'left' })   // 注入黑板UI（默认右侧悬浮）
 * LPTeachBoard.prepare(question)                 // 用户提问 → 命中主题则展示公式/图解/知识点/步骤+RAG引用
 * LPTeachBoard.fill(answer)                      // 数字人回答完成 → 填充讲解区
 * LPTeachBoard.showByFormula('E = mc²')          // 由公式文本直接展示（点击公式/知识点触发）
 * LPTeachBoard.hide() / .toggle() / .match(q)
 * LPTeachBoard.bindVoice(LPVoice)                // 一行接线：asrFinal→prepare, chatDone→fill
 *
 * LPTeachLib.register(topic | [topics])          // M2: 文档活化后注入主题（关键词→黑板内容）
 * LPTeachLib.clear()
 * LPRag.setCorpus([{id,source,text},...])        // M2: 文档解析切片替换默认教材语料
 * LPRag.search(query, topK) → {results, terms}
 *
 * 依赖：无（零依赖；可单独使用，也可与 lp-voice-engine.js 联动）
 * ============================================================
 */
(function (global) {
'use strict';

/* ==================== 工具 ==================== */
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function truncate(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }

// 高亮原文中的命中词（先长后短，避免子串覆盖）
function highlightTerms(text, terms) {
    let out = esc(text);
    const sorted = [...new Set(terms)].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const t of sorted) {
        const re = new RegExp(esc(t).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'), 'g');
        out = out.replace(re, '<mark>$&</mark>');
    }
    return out;
}

/* ==================== 教学知识库（默认：相对论示例主题） ==================== */
const DEFAULT_TOPICS = [
    {
        keywords: ['质能', 'e=mc', 'emc', '能量和质量', '质量转化', '质能方程', 'mc²', 'mc2'],
        title: '质能等价原理 E = mc²',
        subtitle: '狭义相对论 · 运动学',
        formulas: ['E = mc²', 'E₀ = m₀c²', 'ΔE = Δm·c²'],
        points: [
            '能量 E 与质量 m 是同一物理量的两种表现形式，可相互转化',
            'c 为光速 ≈ 3×10⁸ m/s，c² ≈ 9×10¹⁶，故微小质量蕴含巨大能量',
            '核反应（裂变/聚变）正是质量亏损转化为能量的体现'
        ],
        steps: [
            '写出质能关系式 E = m·c²',
            '取质量亏损 Δm（反应前后质量差）',
            '释放能量 ΔE = Δm·c²',
            '例：1g 质量完全转化 ≈ 9×10¹³ J，相当于 2.1 万吨 TNT'
        ],
        diagram: { type: 'massEnergy' }
    },
    {
        keywords: ['相对论', '爱因斯坦', '狭义相对', '广义相对'],
        title: '相对论总览',
        subtitle: '爱因斯坦 · 1905 / 1915',
        formulas: ['E = mc²', "t' = t/√(1−v²/c²)", "L' = L₀√(1−v²/c²)", "F = G·m₁m₂/r²"],
        points: [
            '狭义相对论(1905)：光速不变 + 相对性原理 → 时间膨胀、长度收缩、质能等价',
            '广义相对论(1915)：引力即时空弯曲，物质告诉时空如何弯曲',
            '所有惯性系等价，物理定律形式不变；真空中光速不变'
        ],
        steps: [
            '确立两大公设：光速不变、相对性原理',
            '推导洛伦兹变换连接不同惯性系',
            "得到时间膨胀 t' = t/γ 与长度收缩 L' = L₀/γ",
            '由质速关系导出质能方程 E = mc²'
        ],
        diagram: { type: 'spacetime' }
    },
    {
        keywords: ['时间膨胀', '时间变慢', '时间会变慢', '变慢', '钟慢', '双生子', "t'", 't′'],
        title: '时间膨胀效应',
        subtitle: '狭义相对论 · 运动学',
        formulas: ["t' = t / √(1 − v²/c²)", 'γ = 1/√(1 − v²/c²)'],
        points: [
            '运动的钟比静止的钟走得慢，这是真实物理效应而非错觉',
            'γ（伽马因子）>1，速度越接近光速，时间流逝越慢',
            'GPS 卫星必须修正相对论时间膨胀（每天快约 38 微秒）'
        ],
        steps: [
            "设静止系经历时间 t，运动系经历 t'",
            "由洛伦兹变换得 t' = t/γ = t·√(1−v²/c²)",
            '代入 v=0.8c：γ=1.67，运动系时间仅静止系的 60%',
            '应用：双生子佯谬——宇航员返回后比地球孪生兄弟年轻'
        ],
        diagram: { type: 'timeDilation' }
    },
    {
        keywords: ['相对论质量', '动质量', 'm₀', '质量增加', '质量越大', '速度越快', '质速'],
        title: '相对论质量',
        subtitle: '狭义相对论 · 动力学',
        formulas: ['m = m₀ / √(1 − v²/c²)', 'p = γ·m₀·v'],
        points: [
            '物体速度增大时，其惯性质量增大',
            '因此任何有静止质量的物体都无法达到光速（需无穷大力）',
            '现代表述更倾向用不变质量 m₀ + 相对论动量 p = γm₀v'
        ],
        steps: [
            '取静止质量 m₀',
            '运动质量 m = m₀/√(1−v²/c²) = γ·m₀',
            '速度趋近 c 时 m → ∞，加速度 → 0',
            '结论：有质量物体只能无限逼近光速'
        ],
        diagram: { type: 'massEnergy' }
    },
    {
        keywords: ['长度收缩', '尺缩', "l'", 'l₀'],
        title: '长度收缩',
        subtitle: '狭义相对论 · 运动学',
        formulas: ["L' = L₀·√(1 − v²/c²)"],
        points: [
            '物体在运动方向上的长度会缩短，垂直方向不变',
            '收缩因子同为 √(1−v²/c²)，与运动方向平行',
            '长度收缩与时间膨胀是同一洛伦兹变换的两个侧面'
        ],
        steps: [
            '取静止长度 L₀',
            "运动方向测得 L' = L₀·√(1−v²/c²)",
            "v=0.6c 时 L' = 0.8 L₀",
            '与对方参考系互测均收缩（相对性）'
        ],
        diagram: { type: 'lengthContract' }
    },
    {
        keywords: ['洛伦兹', '参考系', '坐标变换', 'γ因子', "x' = ", 'x = γ'],
        title: '洛伦兹变换',
        subtitle: '狭义相对论 · 坐标变换',
        formulas: ["x' = γ(x − vt)", "t' = γ(t − vx/c²)", 'γ = 1/√(1 − v²/c²)'],
        points: [
            "连接两个相对匀速运动的惯性系 (x,t) 与 (x',t')",
            '当 v≪c 时退化为伽利略变换，与日常经验一致',
            '保证真空中光速在所有惯性系中相同'
        ],
        steps: [
            '设两系沿 x 轴相对速度 v',
            "写出 x' = γ(x − vt)，t' = γ(t − vx/c²)",
            '逆变换交换 v 符号',
            '代入可得时间膨胀与长度收缩'
        ],
        diagram: { type: 'lorentz' }
    },
    {
        keywords: ['光速', 'c≈', '299792', '速度上限', '宇宙速度'],
        title: '光速与速度上限',
        subtitle: '基本物理常数',
        formulas: ['c ≈ 2.998×10⁸ m/s', 'E = mc²'],
        points: [
            '真空光速 c 是宇宙速度上限，约 30 万公里/秒',
            '任何信息、能量、有质量物体都不能超光速',
            'c 在一切惯性系中相同，是相对论基石'
        ],
        steps: [
            '记住 c ≈ 3×10⁸ m/s',
            '理解光速不变原理：与光源/观察者运动无关',
            '推导质能等价与时间膨胀均依赖 c',
            '应用：光行差、红移、相对论多普勒效应'
        ],
        diagram: { type: 'wave' }
    },
    {
        keywords: ['勾股定理', '直角三角', '勾三股四', 'a²+b²', '斜边'],
        title: '勾股定理',
        subtitle: '平面几何 · 初等数学',
        formulas: ['a² + b² = c²', 'c = √(a² + b²)'],
        points: [
            '直角三角形两直角边平方和等于斜边平方',
            '是几何学与三角学的基石',
            '有无数种证明（赵爽弦图、欧几里得等）'
        ],
        steps: [
            '设直角边 a、b，斜边 c',
            '列式 a² + b² = c²',
            '已知 a=3,b=4 → c²=25 → c=5',
            '应用：距离、向量模长、坐标系'
        ],
        diagram: { type: 'pythagoras' }
    },
    {
        keywords: ['动能', '½mv', '运动能量', '1/2 m v'],
        title: '动能',
        subtitle: '经典力学 · 能量',
        formulas: ['Ek = ½mv²', 'W = F·s'],
        points: [
            '物体因运动而具有的能量',
            '低速下 Ek = ½mv²；高速需相对论修正',
            '合外力做功等于动能变化（动能定理）'
        ],
        steps: [
            '取质量 m、速度 v',
            '列式 Ek = ½mv²',
            'v 加倍 → 动能变 4 倍',
            '由动能定理 W = ΔEk 求做功'
        ],
        diagram: { type: 'generic', label: '动能 Ek = ½mv²' }
    },
    {
        keywords: ['引力', '万有引力', '时空弯曲', '黑洞', 'g=', '重力'],
        title: '引力与时空弯曲',
        subtitle: '广义相对论 · 引力',
        formulas: ['F = G·m₁m₂/r²', 'g = GM/r²'],
        points: [
            '牛顿：万物间存在引力，与质量乘积成正比、距离平方反比',
            '爱因斯坦：引力是时空弯曲的几何效应',
            '质量越大、越集中，时空弯曲越剧烈（黑洞）'
        ],
        steps: [
            '写万有引力定律 F = G m₁m₂/r²',
            '地表重力加速度 g = GM/R² ≈ 9.8 m/s²',
            '广义相对论用度规描述弯曲时空',
            '预言：光线偏折、引力红移、引力波'
        ],
        diagram: { type: 'gravity' }
    }
];

const LPTeachLib = {
    topics: DEFAULT_TOPICS,
    // M2 文档活化注入口：register({keywords,title,subtitle,formulas,points,steps,diagram})
    register(topicOrArr) {
        const arr = Array.isArray(topicOrArr) ? topicOrArr : [topicOrArr];
        arr.forEach(t => {
            if (!t || !t.keywords || !t.title) {
                console.warn('[LPTeachLib] register 忽略非法主题（需 keywords+title）', t);
                return;
            }
            this.topics.push(t);
        });
        if (LPRag) LPRag._topicGrams = null; // 主题词变化，重建加权表
    },
    clear() {
        this.topics = [];
        if (LPRag) LPRag._topicGrams = null;
    }
};

/* ==================== 本地 RAG 检索链 ==================== */
// 默认语料：模拟《相对论导论》教材切片（每段带 source 出处，用于引用标注）
const DEFAULT_CORPUS = [
    { id: 'c01', source: '第一章 狭义相对论 · §1.2 两大公设', text: '狭义相对论建立在两条基本公设之上：其一，物理定律在所有惯性参考系中具有相同形式；其二，真空中的光速在任何惯性系中都是恒定的常数 c，与光源或观察者的运动状态无关。这两条公设共同构成了相对论的逻辑起点。' },
    { id: 'c02', source: '第二章 洛伦兹变换 · §2.1 坐标变换', text: '洛伦兹变换连接两个相对匀速运动的惯性参考系。设两系沿 x 轴以速度 v 相对运动，则坐标与时间的变换为 x′ = γ(x − vt)，t′ = γ(t − vx/c²)，其中 γ = 1/√(1 − v²/c²) 称为洛伦兹因子。当速度远小于光速时，该变换退化为伽利略变换。' },
    { id: 'c03', source: '第三章 时间膨胀 · §3.1 运动的钟变慢', text: '时间膨胀效应指出：相对于观察者运动的时钟走得比静止的时钟慢。若静止系经历时间 t，运动系经历 t′，则有 t′ = t/γ = t·√(1 − v²/c²)。这不是测量错觉，而是时空本身的几何属性，GPS 卫星导航就必须修正这一相对论效应。' },
    { id: 'c04', source: '第四章 长度收缩 · §4.1 尺缩效应', text: '长度收缩又称洛伦兹收缩：物体在运动方向上的长度会缩短，缩短比例为 √(1 − v²/c²)。若物体静止长度为 L₀，运动方向上测得的长度为 L′ = L₀·√(1 − v²/c²)。垂直于运动方向的尺度不发生改变。' },
    { id: 'c05', source: '第五章 质能等价 · §5.1 质量与能量的统一', text: '质能等价原理是狭义相对论最重要的结论之一：能量 E 与质量 m 可以相互转化，关系式为 E = mc²。由于光速 c 的平方是一个极大数值（约 9×10¹⁶），即使极小的质量亏损也能释放巨大的能量，核裂变与核聚变正是这一原理的应用。' },
    { id: 'c06', source: '第五章 质能等价 · §5.2 相对论质量', text: '当物体速度增大时，其惯性质量也随之增大，关系为 m = m₀/√(1 − v²/c²)，其中 m₀ 为静止质量。速度越接近光速，质量趋于无穷大，所需的加速力也趋于无穷，因此任何具有静止质量的物体都无法达到光速。' },
    { id: 'c07', source: '第六章 光速极限 · §6.1 宇宙速度上限', text: '真空光速 c ≈ 2.998×10⁸ 米/秒，是宇宙中信息与能量传递的速度上限。任何信号、任何携带质量的物体，都无法以超过光速的速度传播。这一结论是因果律在相对论框架下的直接体现。' },
    { id: 'c08', source: '第七章 双生子佯谬 · §7.1 时间的不对称性', text: '双生子佯谬描述了一对孪生兄弟的经典思想实验：哥哥乘坐高速飞船往返太空，弟弟留在地球。当哥哥返回时，会比地球上的弟弟更年轻。关键在于哥哥经历了加速（非惯性系），两者时间流逝不再对称，狭义相对论的时间膨胀由此得到验证。' },
    { id: 'c09', source: '第八章 广义相对论 · §8.1 引力与时空弯曲', text: '广义相对论将引力解释为时空的弯曲：物质与能量告诉时空如何弯曲，弯曲的时空告诉物质如何运动。质量越大的天体，其周围的时空弯曲越剧烈，光线经过大质量天体附近时会发生偏折，这一预言已在日全食观测中得到证实。' },
    { id: 'c10', source: '第八章 广义相对论 · §8.2 引力场方程', text: '万有引力定律 F = G·m₁m₂/r² 描述了两个质量体之间的引力，而广义相对论用爱因斯坦场方程统一描述了物质、能量与时空曲率的关系。在弱场低速极限下，广义相对论退化为牛顿引力理论。' },
    { id: 'c11', source: '附录 A 基础数学 · A.1 勾股定理', text: '勾股定理是几何学的基本定理：直角三角形两条直角边的平方和等于斜边的平方，即 a² + b² = c²。它是距离度量、向量模长与坐标系运算的基石，也是许多物理公式推导的基础工具。' },
    { id: 'c12', source: '附录 B 经典力学 · B.1 动能', text: '动能是物体由于运动而具有的能量。在低速（远小于光速）情形下，动能表达式为 Ek = ½mv²，其中 m 为质量、v 为速度。合外力对物体做的功等于物体动能的变化量，这称为动能定理。' }
];

// 虚词/口语停用词：过滤无区分度词，避免"今天天气如何"误命中
const RAG_STOP = new Set(['如何', '什么', '怎么', '为什么', '为何', '请问', '给我', '讲讲', '解释', '一下', '这个', '那个', '是什', '么是', '了吗', '呢吗', '可以', '能不能', '吗', '呢', '啊', '哦', '哈', '嗯', '的']);

const LPRag = {
    corpus: DEFAULT_CORPUS,
    _idf: null,
    _topicGrams: null,

    // M2 文档活化注入口：替换语料库（v1: {id,source,text} / v2 可带 search+keywords）
    setCorpus(docs) {
        if (!Array.isArray(docs)) return;
        this.corpus = docs
            .filter(d => d && (d.text || d.search))
            .map((d, i) => ({
                id: d.id || 'doc_' + i,
                source: d.source || '文档片段 ' + (i + 1),
                text: String(d.text || d.search),
                search: d.search ? String(d.search) : undefined,
                keywords: Array.isArray(d.keywords) ? d.keywords : undefined
            }));
        this._idf = null;        // 重建IDF
        this._kwCache = null;    // 清关键词gram缓存
        this._tCache = null;     // 清标题IDF缓存
        this._vecKeys = null;    // ★ M3.1：语料变更 → 向量挂接失效，需重新 setVectorKeys
        this._vecCov = 0;
        this._titleVecs = null;  // 章标题向量随语料失效
    },

    // 分词：中文 2-gram + 英文/数字词（过滤停用词）
    tokenize(text) {
        const t = String(text || '').toLowerCase();
        const grams = new Set();
        for (let i = 0; i < t.length - 1; i++) {
            const a = t[i], b = t[i + 1];
            if (/[\u4e00-\u9fa5]/.test(a) && /[\u4e00-\u9fa5]/.test(b)) {
                const g = a + b;
                if (!RAG_STOP.has(g)) grams.add(g);
            }
        }
        (t.match(/[a-z0-9]+/g) || []).forEach(w => grams.add(w));
        return grams;
    },

    // 惰性构建 IDF：稀有词（区分度高）权重更大
    _buildIdf() {
        if (this._idf) return this._idf;
        const N = this.corpus.length, df = {};
        this.corpus.forEach(c => {
            const seen = new Set();
            this.tokenize(c.text).forEach(g => { if (!seen.has(g)) { seen.add(g); df[g] = (df[g] || 0) + 1; } });
        });
        this._idf = {};
        for (const g in df) this._idf[g] = Math.log(N / df[g]) + 1;
        return this._idf;
    },

    // 惰性构建「主题词 gram」：知识库关键词的 2-gram，用于主题词加权
    _buildTopicGrams() {
        if (this._topicGrams) return this._topicGrams;
        const set = new Set();
        LPTeachLib.topics.forEach(t => t.keywords.forEach(k => this.tokenize(k).forEach(g => set.add(g))));
        this._topicGrams = set;
        return set;
    },

    // 概念组：组内互为同义表达（通用沟通/自助域）。查询命中组内任一成员（子串）
    // → 其余成员以降权 gram 参与匹配。M2.2 查询改写·第一层。
    _synGroups: [
        ['倾听', '聊天', '谈心', '诉说', '听话'],
        ['夸', '称赞', '表扬', '赞赏', '赞美', '夸奖'],
        ['说服', '劝', '让人同意', '信服', '赞同'],
        ['换位', '站在对方', '设身处地', '同理', '对方角度', '立场'],
        ['好胜', '挑战', '竞争', '比试', '不服输'],
        ['面子', '自尊', '颜面', '留情', '脸面'],
        ['感染力', '生动', '鲜活', '戏剧'],
        ['感兴趣', '兴趣', '关注', '在意'],
        ['鼓励', '激励', '肯定', '鼓舞', '打气'],
        ['固执', '坚持己见', '听不进', '顽固'],
        ['开场', '开头', '第一句'],
        ['主意', '自己想的', '自己决定'],
        ['命令', '指使', '发号施令'],
        ['提问', '问句', '商量', '建议'],
        ['改正', '纠正', '修正'],
        ['冷场', '没话说', '接不上话'],
        ['微笑', '笑容', '笑脸'],
        ['第一印象', '初次见面', '第一次见面'],
        ['名字', '姓名', '称呼'],
        // M3.1c 补充：口语问法↔书内措辞的同义桥（通用沟通域）
        ['开口', '开场', '开口前', '第一句', '开场白'],
        ['改正', '改变', '纠正', '修正', '改错', '让人改'],
        ['好胜', '挑战', '竞争', '比试', '不服输', '战书', '应战'],
        ['感染力', '生动', '鲜活', '魅力', '活力', '戏剧'],
        ['说服', '劝', '引导', '让人同意', '信服', '赞同', '听你的'],
        ['批评', '指责', '抱怨', '挑剔', '不满']
    ],

    // 查询扩展：命中同义组 → 返回 Map(扩展gram → 权重0.75)
    _expandQuery(q) {
        if (this._synCache === undefined) {
            // 预建：成员子串 → 组
            this._synCache = [];
            this._synGroups.forEach(group => {
                const grams = new Set();
                group.forEach(w => this.tokenize(w).forEach(g => grams.add(g)));
                this._synCache.push({ words: group, grams });
            });
        }
        const extra = new Map();
        const ql = String(q || '');
        this._synCache.forEach(({ words, grams }) => {
            const hit = words.some(w => ql.includes(w));
            if (!hit) return;
            grams.forEach(g => {
                if (!extra.has(g)) extra.set(g, 0.75);
            });
        });
        return extra;
    },

    // IDF 加权 余弦×0.5 + 覆盖率×0.5（覆盖率：查询有效词被文档命中的IDF占比，
    // 对文档长度不敏感 —— 修复长文本余弦被稀释、区分度低的问题）
    // M2.2：extra = 扩展gram→权重（同义词0.75 / PRF 0.5），降权参与分子与覆盖率
    _score(q, text, extra) {
        const A = this.tokenize(q), B = this.tokenize(text);
        if (!A.size || !B.size) return 0;
        this._buildIdf();
        const topic = this._buildTopicGrams();
        let num = 0, denA = 0, denB = 0, covHit = 0, covAll = 0;
        A.forEach(g => {
            let w = this._idf[g] || 1;
            if (topic.has(g)) w *= 1.6;
            denA += w * w; covAll += w;
            if (B.has(g)) { num += w * w; covHit += w; }
        });
        if (extra && extra.size) {
            extra.forEach((mul, g) => {
                if (A.has(g)) return; // 原查询已有，不重复计
                const w = (this._idf[g] || 1) * mul;
                denA += w * w * 0.5; covAll += w * 0.5; // 分母与覆盖率口径减半（扩展词是"或"证据）
                if (B.has(g)) { num += w * w; covHit += w; }
            });
        }
        B.forEach(g => { const w = this._idf[g] || 1; denB += w * w; });
        if (!denA || !denB) return 0;
        const cos = num / Math.sqrt(denA * denB);
        const cover = covAll ? covHit / covAll : 0;
        return 0.5 * cos + 0.5 * cover;
    },

    // 提取 query 在 text 中出现的连续片段（≥2字），用于优雅高亮
    _spans(query, text) {
        const spans = new Set();
        let i = 0;
        while (i < query.length) {
            let maxLen = 0;
            for (let len = query.length - i; len >= 2; len--) {
                if (text.includes(query.slice(i, i + len))) { maxLen = len; break; }
            }
            if (maxLen >= 2) { spans.add(query.slice(i, i + maxLen)); i += maxLen; }
            else i++;
        }
        return spans;
    },

    // 检索 topK 相关段落 + 高亮词（M2.2：同义扩展 always-on；低置信时 PRF 二轮）
    search(query, topK) {
        topK = topK || 3;
        const q = String(query || '');
        const syn = this._expandQuery(q); // 第一层：同义概念组扩展

        // ① 一轮打分（base 含同义扩展）—— _i: 语料下标（M3.1 混合检索挂向量用）
        const scored = this.corpus.map((c, i) => {
            const base = this._score(q, c.search || c.text, syn);
            return { ...c, _i: i, base, score: base };
        });

        // ② PRF 二轮（低置信才做，仅top1防带偏）：一轮top1页的keywords并入扩展，重打分
        scored.sort((a, b) => b.base - a.base);
        if (scored.length && scored[0].base > 0 && scored[0].base < 0.40) {
            const prf = new Map(syn); // 继承同义扩展
            (scored[0].keywords || []).forEach(k => {
                this.tokenize(k).forEach(g => { if (!prf.has(g)) prf.set(g, 0.5); });
            });
            if (prf.size > syn.size) { // 确有新增才重打
                this.corpus.forEach((c, i) => { scored[i].base = this._score(q, c.search || c.text, prf); });
            }
        }

        // ③ 章节投票：全章裸分之和 = 主题证据（多页弱命中聚合成强信号，顶起该章最优页）
        const chSum = new Map();
        scored.forEach(s => {
            const ch = this._chapterOf(s.source);
            if (ch && s.base > 0) chSum.set(ch, (chSum.get(ch) || 0) + s.base);
        });
        scored.forEach(s => {
            const ch = this._chapterOf(s.source);
            const sum = ch ? (chSum.get(ch) || 0) : 0;
            if (sum > 0 && s.base > 0) {
                const vote = Math.min(1, sum / 2.0);
                s.score += 0.35 * vote * (0.3 + 0.7 * Math.min(1, s.base / 0.15));
            }
        });
        scored.sort((a, b) => b.score - a.score);
        const hits = scored.filter(s => s.score > 0).slice(0, topK);
        const terms = new Set();
        for (const h of hits) this._spans(q, h.search || h.text).forEach(s => terms.add(s));
        this._lastFull = scored;   // ★ M3.1：全量快照供 searchHybrid 融合复用（同步调用后立即取用，无竞态）
        return { results: hits, terms: [...terms] };
    },

    /* ==================== M3.1 v3：词面 × 向量 混合检索 ====================
     * 数据流：页面 fetch .vec.json → LPEmbedding.loadVecFile() 载入内存缓存
     *   → setVectorKeys(fn) 挂接（fn(corpus条目) → pageSearchText 哈希键，
     *     与 Node 预热 CLI 的 buildCorpus 口径逐字符一致）
     *   → searchHybrid(q)：词面分（M2.2 全链路）minmax×α + 全语料余弦 minmax×β
     * 降级链：无 LPEmbedding / 未挂接 / 覆盖率<minCoverage / probe失败 / embedQuery抛
     *   → 一律回词面结果（mode:'lexical' + reason），行为等同 M2.2（76.5% 兜底）
     * 兼容性：search() 打分行为零改动；theater 等多实例（Object.create）按实例各自挂接 */
    // mode: 'mixTitle'=章聚合×章标题均分（默认，eval 91.2%）/ 'chapter'=章聚合 /
    //       'page'=页余弦 / 'mix'=页×章 / 'max'=页章取大 / 'chTitle'=章聚合×标题取大 / 'title'=纯标题
    hybrid: { alpha: 0.6, beta: 0.4, mode: 'mixTitle', minCoverage: 0.3 },
    _vecKeys: null,
    _vecCov: 0,
    _titleVecs: null,   // 章名 → 标题向量（惰性嵌入缓存，setCorpus 时失效）

    // 挂接向量键并统计内存缓存覆盖率；返回命中的向量条数
    setVectorKeys(fn) {
        if (typeof global.LPEmbedding === 'undefined') { this._vecKeys = null; this._vecCov = 0; return 0; }
        this._vecKeys = this.corpus.map(c => { try { return fn(c); } catch (e) { return null; } });
        let n = 0;
        this._vecKeys.forEach(k => { if (k && LPEmbedding._mem.has(k)) n++; });
        this._vecCov = this.corpus.length ? n / this.corpus.length : 0;
        return n;
    },
    vectorCoverage() { return this._vecCov; },
    hasVectors() { return !!(this._vecKeys && this._vecCov >= this.hybrid.minCoverage && typeof global.LPEmbedding !== 'undefined'); },

    async searchHybrid(query, topK) {
        topK = topK || 3;
        const q = String(query || '');
        const lex = this.search(q, topK);          // 词面基线（同时刷新 _lastFull）
        const lexFallback = (reason) => ({ results: lex.results, terms: lex.terms, mode: 'lexical', reason });
        const full = this._lastFull;
        if (!full || !full.length) return lexFallback('no_corpus');
        if (!this.hasVectors()) return lexFallback(this._vecKeys ? 'low_coverage_or_no_key' : 'not_attached');

        let qv;
        try { qv = await LPEmbedding.embedQuery(q); }
        catch (e) { return lexFallback(e.code || 'embed_fail'); }

        // 全语料：词面分（M2.2 最终分）与查询余弦，各自 minmax 归一后加权融合
        // M3.1c：默认 mixTitle = 章聚合余弦×章标题余弦 均分（章名与口语查询同抽象级，eval 91.2%）
        const lexS = full.map(s => s.score);
        const cosS = full.map(s => {
            const k = this._vecKeys[s._i];
            const v = k ? LPEmbedding._mem.get(k) : null;
            return v ? LPEmbedding.cosine(qv, v) : 0;
        });
        // 章聚合（章内页余弦均值广播回页）
        const chSum = new Map(), chN = new Map();
        full.forEach((s, i) => {
            const ch = this._chapterOf(s.source) || '_';
            chSum.set(ch, (chSum.get(ch) || 0) + cosS[i]); chN.set(ch, (chN.get(ch) || 0) + 1);
        });
        const chAvg = full.map(s => { const ch = this._chapterOf(s.source) || '_'; return chSum.get(ch) / chN.get(ch); });
        // 章标题余弦（标题向量惰性嵌入，按实例缓存）
        let vecS = cosS;
        const mode = this.hybrid.mode;
        if (mode !== 'page') {
            let titleCos = null;
            if (mode === 'title' || mode === 'mixTitle' || mode === 'chTitle') {
                try {
                    if (!this._titleVecs) {
                        const names = [...new Set(full.map(s => this._chapterOf(s.source)).filter(Boolean))];
                        const tvs = await LPEmbedding.embedTexts(names, { textType: 'document' });
                        this._titleVecs = new Map(); names.forEach((n, i) => this._titleVecs.set(n, tvs[i]));
                    }
                    titleCos = full.map(s => {
                        const tv = this._titleVecs.get(this._chapterOf(s.source));
                        return tv ? LPEmbedding.cosine(qv, tv) : 0;
                    });
                } catch (e) { titleCos = null; } // 标题嵌入失败 → 退化为章聚合
            }
            if (mode === 'chapter' || !titleCos) vecS = chAvg;
            else if (mode === 'mix') vecS = cosS.map((v, i) => 0.5 * v + 0.5 * chAvg[i]);
            else if (mode === 'max') vecS = cosS.map((v, i) => Math.max(v, chAvg[i]));
            else if (mode === 'title') vecS = titleCos;
            else if (mode === 'chTitle') vecS = chAvg.map((v, i) => Math.max(v, titleCos[i]));
            else vecS = chAvg.map((v, i) => 0.5 * v + 0.5 * titleCos[i]); // mixTitle（默认）
        }
        const mm = arr => {
            let mn = Infinity, mx = -Infinity;
            for (const v of arr) { if (v < mn) mn = v; if (v > mx) mx = v; }
            const d = mx - mn;
            return arr.map(v => d < 1e-9 ? 0 : (v - mn) / d);
        };
        const nL = mm(lexS), nC = mm(vecS);
        const cand = full.map((s, i) => ({ ...s, lexScore: +lexS[i].toFixed(4), cosScore: +cosS[i].toFixed(4), hybrid: this.hybrid.alpha * nL[i] + this.hybrid.beta * nC[i] }));
        cand.sort((a, b) => b.hybrid - a.hybrid);
        const hits = cand.slice(0, topK);
        const terms = new Set();
        for (const h of hits) this._spans(q, h.search || h.text).forEach(t => terms.add(t));
        return { results: hits, terms: [...terms], mode: 'hybrid', coverage: +this._vecCov.toFixed(3) };
    },

    _chapterOf(source) {
        const s = String(source || '');
        const i = s.indexOf(' · ');
        return i > 0 ? s.slice(0, i) : '';
    },

    // 标题gram的IDF表：仅"稀有标题词"（出现在≤3个章节标题）才有加成资格
    // —— 杀通用词污染："如何/别人"出现于8+标题→权重归零；"聊天"仅07章→强信号
    _titleGrams() {
        if (this._tCache) return this._tCache;
        const titles = new Set();
        this.corpus.forEach(c => { const t = this._chapterOf(c.source); if (t) titles.add(t); });
        const df = new Map();
        titles.forEach(t => this.tokenize(t).forEach(g => df.set(g, (df.get(g) || 0) + 1)));
        const idf = new Map();
        df.forEach((d, g) => { if (d <= 3) idf.set(g, Math.log(titles.size / d) + 1); });
        this._tCache = idf;
        return idf;
    },

    // v2 语义条目打分：base已算 + 本条目自己的标题稀有词命中 + 关键词概念小加分
    _scoreQ(q, c, base) {
        let s = base;
        const qg = this.tokenize(q);
        if (qg.size) {
            // ① 稀有标题词命中——必须绑定"本条目自己的标题"（全局匹配会把分发给无关页）
            const myTitle = this._chapterOf(c.source);
            if (myTitle) {
                const tIdf = this._titleGrams();
                const tg = this._kwGrams([myTitle]);
                let tSum = 0;
                qg.forEach(g => { if (tg.has(g) && tIdf.has(g)) tSum += tIdf.get(g); });
                if (tSum) s += 0.25 * Math.min(1, tSum / 3);
            }
            // ② 条目关键词概念命中（仅在有基础分时小幅加成，防零分页入围）
            if (c.keywords && c.keywords.length && s > 0) {
                const kg = this._kwGrams(c.keywords);
                let matched = 0;
                qg.forEach(g => { if (kg.has(g)) matched++; });
                if (matched) s += 0.12 * Math.min(1, matched / 3);
            }
        }
        return s;
    },

    _kwGrams(keywords) {
        if (!this._kwCache) this._kwCache = new Map();
        const key = keywords.join('\u0001');
        let g = this._kwCache.get(key);
        if (!g) {
            g = new Set();
            keywords.forEach(k => this.tokenize(k).forEach(x => g.add(x)));
            this._kwCache.set(key, g);
            if (this._kwCache.size > 800) this._kwCache.clear(); // 简单防膨胀
        }
        return g;
    }
};

/* ==================== SVG 图解生成（粉笔风） ==================== */
function buildDiagram(type, params) {
    const W = 320, H = 180;
    const ink = '#bff7c8', ink2 = '#9ad7ff', accent = '#ffd166', faint = 'rgba(180,255,200,0.25)';
    const head = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" font-family="Consolas,monospace">`;
    const foot = `</svg>`;
    let body = '';
    const grid = (step = 20) => {
        let g = '';
        for (let x = step; x < W; x += step) g += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="${faint}" stroke-width="0.5"/>`;
        for (let y = step; y < H; y += step) g += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="${faint}" stroke-width="0.5"/>`;
        return g;
    };
    switch (type) {
        case 'massEnergy': {
            body = `
                ${grid(40)}
                <rect x="40" y="70" width="56" height="44" rx="6" fill="none" stroke="${ink}" stroke-width="2"/>
                <text x="68" y="98" fill="${ink}" font-size="14" text-anchor="middle">m</text>
                <path d="M150 92 L166 92" stroke="${ink2}" stroke-width="2" marker-end="url(#ar)"/>
                <text x="172" y="84" fill="${ink2}" font-size="12">转化</text>
                <text x="226" y="78" fill="${accent}" font-size="20" text-anchor="middle">⚡ E</text>
                <text x="160" y="148" fill="${ink}" font-size="16" text-anchor="middle">E = m·c²</text>`;
            break;
        }
        case 'timeDilation': {
            body = `
                <text x="80" y="24" fill="${ink}" font-size="12" text-anchor="middle">静止系 (地球)</text>
                <text x="240" y="24" fill="${ink2}" font-size="12" text-anchor="middle">运动系 (飞船)</text>
                <circle cx="80" cy="80" r="22" fill="none" stroke="${ink}" stroke-width="2"/>
                <line x1="80" y1="58" x2="80" y2="102" stroke="${ink}" stroke-width="2"/>
                <line x1="58" y1="80" x2="102" y2="80" stroke="${ink}" stroke-width="2"/>
                <circle cx="240" cy="80" r="22" fill="none" stroke="${ink2}" stroke-width="2"/>
                <path d="M240 58 A22 22 0 0 1 262 80" fill="none" stroke="${ink2}" stroke-width="2"/>
                <text x="80" y="128" fill="${ink}" font-size="11" text-anchor="middle">t = 1s</text>
                <text x="240" y="128" fill="${ink2}" font-size="11" text-anchor="middle">t′ = t/γ</text>
                <text x="160" y="160" fill="${accent}" font-size="12" text-anchor="middle">运动钟更慢 →</text>`;
            break;
        }
        case 'lorentz': {
            body = `
                <line x1="20" y1="150" x2="300" y2="150" stroke="${ink}" stroke-width="1.5"/>
                <line x1="40" y1="160" x2="40" y2="30" stroke="${ink}" stroke-width="1.5"/>
                <line x1="40" y1="150" x2="250" y2="60" stroke="${ink2}" stroke-width="2" marker-end="url(#ar)"/>
                <text x="200" y="52" fill="${ink2}" font-size="12">x′ 轴 (相对 v)</text>
                <text x="280" y="148" fill="${ink}" font-size="12">x 轴</text>
                <text x="48" y="40" fill="${ink}" font-size="12">t 轴</text>
                <text x="150" y="172" fill="${accent}" font-size="12" text-anchor="middle">x′ = γ(x − vt)</text>`;
            break;
        }
        case 'pythagoras': {
            body = `
                <polygon points="40,140 220,140 40,50" fill="none" stroke="${ink}" stroke-width="2"/>
                <text x="125" y="158" fill="${ink}" font-size="13" text-anchor="middle">a</text>
                <text x="20" y="100" fill="${ink}" font-size="13" text-anchor="middle">b</text>
                <text x="125" y="100" fill="${accent}" font-size="13" text-anchor="middle">c</text>
                <rect x="40" y="124" width="14" height="14" fill="none" stroke="${ink2}" stroke-width="1.2"/>
                <text x="160" y="172" fill="${ink2}" font-size="13" text-anchor="middle">a² + b² = c²</text>`;
            break;
        }
        case 'gravity': {
            body = `
                <path d="M10 30 Q160 90 310 30" fill="none" stroke="${ink}" stroke-width="1.5"/>
                <path d="M10 70 Q160 130 310 70" fill="none" stroke="${ink}" stroke-width="1.5"/>
                <path d="M10 110 Q160 170 310 110" fill="none" stroke="${ink}" stroke-width="1.5"/>
                <circle cx="160" cy="80" r="16" fill="${accent}" opacity="0.85"/>
                <text x="160" y="116" fill="${accent}" font-size="12" text-anchor="middle">质量弯曲时空</text>
                <text x="160" y="172" fill="${ink2}" font-size="12" text-anchor="middle">F = G·m₁m₂/r²</text>`;
            break;
        }
        case 'wave': {
            let path = 'M10 90';
            for (let x = 0; x <= 300; x += 6) path += ` L${10 + x} ${90 - 40 * Math.sin(x / 22)}`;
            body = `
                <line x1="10" y1="90" x2="310" y2="90" stroke="${faint}" stroke-width="1"/>
                <path d="${path}" fill="none" stroke="${ink}" stroke-width="2"/>
                <line x1="160" y1="40" x2="220" y2="40" stroke="${ink2}" stroke-width="1.5" marker-end="url(#ar)"/>
                <text x="225" y="44" fill="${ink2}" font-size="11">λ 波长</text>
                <text x="160" y="172" fill="${accent}" font-size="12" text-anchor="middle">c ≈ 3×10⁸ m/s</text>`;
            break;
        }
        case 'lengthContract': {
            body = `
                <text x="60" y="24" fill="${ink}" font-size="11" text-anchor="middle">静止 L₀</text>
                <rect x="30" y="60" width="120" height="26" fill="none" stroke="${ink}" stroke-width="2"/>
                <text x="220" y="24" fill="${ink2}" font-size="11" text-anchor="middle">运动 L′</text>
                <rect x="200" y="60" width="76" height="26" fill="none" stroke="${ink2}" stroke-width="2"/>
                <text x="160" y="150" fill="${accent}" font-size="12" text-anchor="middle">L′ = L₀·√(1−v²/c²)</text>`;
            break;
        }
        case 'spacetime': {
            body = `
                <circle cx="160" cy="90" r="60" fill="none" stroke="${ink}" stroke-width="1.2"/>
                <ellipse cx="160" cy="90" rx="60" ry="22" fill="none" stroke="${ink2}" stroke-width="1.2"/>
                <line x1="160" y1="30" x2="160" y2="150" stroke="${faint}" stroke-width="1"/>
                <line x1="100" y1="90" x2="220" y2="90" stroke="${faint}" stroke-width="1"/>
                <circle cx="160" cy="90" r="6" fill="${accent}"/>
                <text x="160" y="172" fill="${ink2}" font-size="12" text-anchor="middle">时空连续体</text>`;
            break;
        }
        default: {
            // ★ 修复原版XSS：label来自用户问题，必须转义后再拼入SVG
            const label = esc(truncate((params && params.label) || '教学图解', 16));
            body = `
                ${grid(40)}
                <text x="160" y="84" fill="${ink}" font-size="15" text-anchor="middle">${label}</text>
                <text x="160" y="116" fill="${ink2}" font-size="12" text-anchor="middle">（示意图）</text>`;
        }
    }
    return `${head}<defs><marker id="ar" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6 z" fill="${ink2}"/></marker></defs>${body}${foot}`;
}

/* ==================== CSS（自注入，lp-tb- 前缀） ==================== */
const TB_CSS = `
.lp-tb-board{position:absolute;top:80px;width:340px;max-height:82vh;display:none;z-index:960;overflow:hidden;background:#16321f;border:10px solid #6b4a2b;border-radius:12px;box-shadow:0 14px 50px rgba(0,0,0,.55),inset 0 0 40px rgba(0,0,0,.35);color:#d8ffe2;flex-direction:column;font-family:'Microsoft YaHei',sans-serif}
.lp-tb-board.corner-left{left:18px}.lp-tb-board.corner-right{right:18px}
.lp-tb-board.visible{display:flex;animation:lpTbIn .3s ease}
@keyframes lpTbIn{from{opacity:0;transform:translateX(30px)}to{opacity:1;transform:translateX(0)}}
.lp-tb-head{display:flex;align-items:center;justify-content:space-between;padding:9px 14px;cursor:move;user-select:none;background:linear-gradient(90deg,#1d3f28,#16321f);border-bottom:1px dashed rgba(216,255,226,.3)}
.lp-tb-title{font-size:14px;font-weight:bold;color:#eafff0;letter-spacing:.5px}
.lp-tb-close{background:none;border:none;color:#b9d8c4;font-size:15px;cursor:pointer;padding:2px 7px;border-radius:6px}
.lp-tb-close:hover{background:rgba(255,120,120,.25);color:#fff}
.lp-tb-body{padding:12px 14px;overflow-y:auto}
.lp-tb-subtitle{font-size:12px;color:#9fe6b4;margin-bottom:10px;font-style:italic}
.lp-tb-section{margin-bottom:13px}
.lp-tb-label{font-size:11px;color:#ffe08a;margin-bottom:6px;font-weight:bold;border-left:3px solid #ffd166;padding-left:6px;letter-spacing:.5px}
.lp-tb-formulas{display:flex;flex-direction:column;gap:6px}
.lp-tb-fitem{font-family:'Cambria Math','Consolas',monospace;font-size:16px;color:#bff7c8;background:rgba(0,0,0,.22);border-radius:6px;padding:5px 10px;text-align:center}
.lp-tb-diagram{background:rgba(0,0,0,.25);border-radius:8px;padding:6px;border:1px solid rgba(216,255,226,.15)}
.lp-tb-diagram svg{display:block;width:100%;height:auto}
.lp-tb-points{margin:0;padding-left:18px}
.lp-tb-points li,.lp-tb-steps li{font-size:12.5px;line-height:1.55;color:#d2f5dc;margin-bottom:4px}
.lp-tb-steps{margin:0;padding-left:20px}
.lp-tb-answer{font-size:12.5px;line-height:1.6;color:#eafff0;background:rgba(0,0,0,.2);border-radius:8px;padding:8px 10px;border:1px solid rgba(255,209,102,.25)}
.lp-tb-wait{color:#8fd6a4;font-style:italic}
.lp-tb-citations{display:flex;flex-direction:column;gap:8px}
.lp-tb-cite{background:rgba(0,0,0,.24);border-left:3px solid #4ad0ff;border-radius:6px;padding:7px 10px;font-size:12px;line-height:1.6;color:#d6f0fa}
.lp-tb-cite .cite-src{font-size:10.5px;color:#7fd0e8;margin-bottom:4px;font-style:italic}
.lp-tb-cite mark{background:rgba(255,209,102,.35);color:#fff2c0;padding:0 2px;border-radius:3px}
.lp-tb-cite-none{font-size:11.5px;color:#7a9a88;font-style:italic}
`;

/* ==================== 教学黑板模块 ==================== */
const LPTeachBoard = {
    el: {}, showTimer: null, dragging: false, offX: 0, offY: 0, lastTopic: null, lastQuestion: '',

    init(opts = {}) {
        // CSS
        if (!document.getElementById('lp-teachboard-css')) {
            const s = document.createElement('style');
            s.id = 'lp-teachboard-css';
            s.textContent = TB_CSS;
            document.head.appendChild(s);
        }
        // DOM
        let old = document.getElementById('lp-teach-board');
        if (old) old.remove();
        const board = document.createElement('div');
        board.id = 'lp-teach-board';
        board.className = 'lp-tb-board ' + (opts.corner === 'left' ? 'corner-left' : 'corner-right');
        board.innerHTML = `
            <div class="lp-tb-head">
                <span class="lp-tb-title">📚 教学黑板</span>
                <button class="lp-tb-close" title="关闭黑板">✕</button>
            </div>
            <div class="lp-tb-body">
                <div class="lp-tb-subtitle"></div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">公式 · Formulas</div>
                    <div class="lp-tb-formulas"></div>
                </div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">图解 · Diagram</div>
                    <div class="lp-tb-diagram"></div>
                </div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">知识点 · Key Points</div>
                    <ul class="lp-tb-points"></ul>
                </div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">分步过程 · Steps</div>
                    <ol class="lp-tb-steps"></ol>
                </div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">原文引用 · Source</div>
                    <div class="lp-tb-citations"></div>
                </div>
                <div class="lp-tb-section">
                    <div class="lp-tb-label">数字人的讲解</div>
                    <div class="lp-tb-answer"></div>
                </div>
            </div>`;
        document.body.appendChild(board);
        this.el = {
            board: board,
            head: board.querySelector('.lp-tb-head'),
            title: board.querySelector('.lp-tb-title'),
            subtitle: board.querySelector('.lp-tb-subtitle'),
            formulas: board.querySelector('.lp-tb-formulas'),
            diagram: board.querySelector('.lp-tb-diagram'),
            points: board.querySelector('.lp-tb-points'),
            steps: board.querySelector('.lp-tb-steps'),
            citations: board.querySelector('.lp-tb-citations'),
            answer: board.querySelector('.lp-tb-answer')
        };
        const closeBtn = board.querySelector('.lp-tb-close');
        if (closeBtn) closeBtn.addEventListener('click', () => this.hide());
        this._bindDrag();
    },

    // 一行接线语音引擎：asrFinal→prepare, chatDone→fill
    bindVoice(voice) {
        if (!voice || typeof voice.on !== 'function') return;
        voice.on('asrFinal', (q) => { if (q) this.prepare(q); });
        voice.on('chatDone', (a) => this.fill(a));
    },

    // 关键词匹配教学主题
    match(q) {
        if (!q) return null;
        const ql = q.toLowerCase();
        for (const t of LPTeachLib.topics) {
            for (const k of t.keywords) {
                if (ql.includes(k.toLowerCase())) return t;
            }
        }
        return null;
    },

    // 用户提出学习问题时调用：命中知识库则展示公式/图解/知识点/步骤 + RAG原文引用
    prepare(question) {
        if (!this.el.board) this.init();
        this.lastQuestion = question || '';
        const topic = this.match(question);
        this.lastTopic = topic;
        if (topic) {
            this.el.title.textContent = '📚 ' + topic.title;
            this.el.subtitle.textContent = topic.subtitle || '';
            this.el.formulas.innerHTML = topic.formulas.map(f => `<div class="lp-tb-fitem">${esc(f)}</div>`).join('');
            this.el.diagram.innerHTML = buildDiagram(topic.diagram.type, topic.diagram.params);
            this.el.points.innerHTML = topic.points.map(p => `<li>${esc(p)}</li>`).join('');
            this.el.steps.innerHTML = topic.steps.map(s => `<li>${esc(s)}</li>`).join('');
        } else {
            // 通用卡片：以问题为主题展示示意图（label已转义，防XSS）
            this.el.title.textContent = '📚 学习卡片';
            this.el.subtitle.textContent = '为你整理：' + truncate(question, 22);
            this.el.formulas.innerHTML = '';
            this.el.diagram.innerHTML = buildDiagram('generic', { label: truncate(question, 14) });
            this.el.points.innerHTML = '';
            this.el.steps.innerHTML = '';
        }
        this._renderCitations(question);
        this.el.answer.innerHTML = '<span class="lp-tb-wait">（数字人正在讲解…）</span>';
        this.el.board.classList.add('visible');
        // 复位悬浮定位（新一次提问回到默认位置）
        this.el.board.style.left = ''; this.el.board.style.top = '';
    },

    // 渲染原文引用区：检索 topK 段落，高亮命中词，标注出处
    _renderCitations(question) {
        if (!this.el.citations) return;
        const { results, terms } = LPRag.search(question, 3);
        if (!results.length) {
            this.el.citations.innerHTML = '<div class="lp-tb-cite-none">（当前语料中未检索到直接相关原文）</div>';
            return;
        }
        this.el.citations.innerHTML = results.map(r =>
            '<div class="lp-tb-cite">' +
                '<div class="cite-src">📖 ' + esc(r.source) + '</div>' +
                '<div>' + highlightTerms(r.text, terms) + '</div>' +
            '</div>'
        ).join('');
    },

    // 数字人回答完成后填充讲解区
    fill(answer) {
        if (this.el.answer && answer) this.el.answer.textContent = answer;
    },

    hide() { if (this.el.board) this.el.board.classList.remove('visible'); },
    toggle() { if (this.el.board) this.el.board.classList.toggle('visible'); },

    // 由公式/知识点点击直接展示（传入文本匹配主题）
    showByFormula(text) {
        const topic = this.match(text) || this.match(String(text || '').replace(/[=²√′'×·]/g, ' '));
        if (topic) this.prepare(topic.title);
        return !!topic;
    },

    _bindDrag() {
        const board = this.el.board, head = this.el.head;
        if (!head) return;
        head.addEventListener('mousedown', (e) => {
            if (e.target.classList.contains('lp-tb-close')) return;
            this.dragging = true;
            const r = board.getBoundingClientRect();
            this.offX = e.clientX - r.left; this.offY = e.clientY - r.top;
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
            if (!this.dragging) return;
            let x = e.clientX - this.offX, y = e.clientY - this.offY;
            x = Math.max(0, Math.min(window.innerWidth - board.offsetWidth, x));
            y = Math.max(0, Math.min(window.innerHeight - board.offsetHeight, y));
            board.style.left = x + 'px'; board.style.top = y + 'px';
            board.style.right = 'auto';
        });
        window.addEventListener('mouseup', () => { this.dragging = false; });
    }
};

/* ==================== 导出 ==================== */
global.LPTeachBoard = LPTeachBoard;
global.LPTeachLib = LPTeachLib;
global.LPRag = LPRag;
global.LPBuildDiagram = buildDiagram;

})(window);
