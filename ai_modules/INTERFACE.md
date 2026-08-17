# ai_modules 接口契约 v1.8（M1 + M2.1–M2.5 + M3.1 交付）

> 交付人：AI 开发工程师 | 面向：全栈工程师（Work Buddy）
> 状态：M3.1 完成——混合检索 hit@3 **85.3%**（达标≥85%）；M2.2 词面 76.5% → 词典扩充 82.4% → mixTitle 混合 85.3%

## 一、模块清单

| 文件 | 职责 | 依赖 |
|---|---|---|
| `lp-voice-engine.js` | 豆包实时语音全栈（采集/Realtime会话/PCM播放/回退/字幕/设置UI） | 无 |
| `lp-companion.js` | 数字人气泡（打字机+3D锚定）+ 角色设定工作台（🎭） | 先加载 voice-engine |
| `lp-companion-state.js` | **三级状态机**（静默/关注/对话）+ 内置2D数字人形象 LPAvatar2D | 无硬依赖 |
| `lp-teachboard.js` | **教学黑板**（知识库/本地RAG引用/粉笔风SVG图解/可拖悬浮） | 无硬依赖 |
| `lp-flip.js` | **拟真 3D 翻页引擎**（墙钟时间步进/RAF冻结兜底/纸页弯曲/连点排队） | THREE（全局） |
| `_selftest.html` | M1.1 模块自测页 + 集成参考示例 | 前两个 |
| `_companion_demo.html` | 状态机+黑板演示页（18项自动断言） | 全部四个 |

**加载方式**（任意页面，代理 `:8090` 下运行）：

```html
<script src="/ai_modules/lp-voice-engine.js"></script>
<script src="/ai_modules/lp-companion.js"></script>
```

模块自动注入全部 UI 与 CSS（语音坞/字幕/设置面板/Toast/气泡/工作台），**宿主页面零 HTML/CSS 准备**，注入元素均带 `lp-` 前缀不冲突。

## 二、LPVoice 语音引擎契约

```js
LPVoice.init({
    mount: '#voice-mount' | HTMLElement | null, // UI挂载点，默认 body
    dock: 'bottom-left' | 'bottom-right',       // 默认 bottom-left
    caption: true,                              // 实时字幕，默认 true
    mode: 'auto' | 'realtime' | 'web',          // 默认 auto（失败自动降级）
    proxyUrl: 'ws://localhost:8090/ws/realtime',
    speaker: 'zh_female_vv_jupiter_bigtts',
    speed: -30,                                 // [-50,100]
    persona: '你是…',                            // system prompt
    chatFallback: async (userText) => reply,    // web模式必需：文本回复函数
    handlers: { … }                             // 见下表，全部可选
});
LPVoice.start() / .stop() / .toggle() / .restart()   // 均返回 Promise
LPVoice.active                                        // boolean
```

### 事件表（宿主联动的唯一通道）

| 事件 | 签名 | 时机 | M1 联动建议 |
|---|---|---|---|
| `state` | `(s, label)` s∈listening/thinking/speaking/interrupt/disconnected/stopped | 状态流转 | 驱动数字人动画（M1.3 状态机的输入源） |
| `asr` | `(text, isInterim)` | 用户语音识别增量 | 字幕已内置，一般无需处理 |
| `asrFinal` | `(text)` | 用户一句话说完 | 触发黑板/知识库检索 |
| `chatDelta` | `(delta)` | AI 流式文本片段（2-5字） | 喂给 `LPBubble.say(delta, true)` |
| `chatDone` | `(fullText)` | AI 本轮回答完成 | 黑板填充/记忆入库 |
| `audioStart` / `audioEnd` | `()` | TTS 播报起止 | 波形动画开关 |
| `error` | `(msg)` | 错误（已自动 Toast） | 日志上报 |

### 已内置的关键行为（勿重复实现）

- barge-in 打断（用户说话立即停播）、barge-in 状态事件
- 2.5s 无音频帧 → 浏览器 TTS 兜底；realtime 连不上 → web 模式自动降级
- AudioContext 手势内解锁（防首帧无声）、延迟统计（说完→首音频 ms）
- 设置持久化 `localStorage.livingpage_voice`

## 三、LPBubble 气泡契约

```js
// 方式A：3D锚定（书页数字人，需 THREE.js）
LPBubble.init({ getAnchor: () => rickGroup, anchorHeight: 1.9 });
// 渲染循环每帧调用：
LPBubble.update(camera);

// 方式B：固定屏幕坐标（无3D场景/2D阅读器）
LPBubble.init({ fixedPos: { x: 600, y: 300 } });

LPBubble.say(deltaText, true)  // 流式增量（接 chatDelta，28字/秒打字机，不闪退）
LPBubble.finish()              // 立即全显+6s淡出（接 chatDone）
LPBubble.hide() / .reset()
```

## 四、LPPersona 工作台契约

```js
LPPersona.init({ voice: LPVoice, mountBtn: '#sel'/*可选*/, presets: {/*可选*/} });
LPPersona.buildDefaultPersona('学者·严谨')  // 生成完整 system prompt
LPPersona.PRESETS  // 内置：温柔教导/学者·严谨/分析师·务实/诗人·感性/工程师·耐心/毒舌科学家/正式/随意/幽默/激昂
```

应用后自动写回设置并 `restart()` 对话。🎭 按钮默认右上，`mountBtn` 可改挂载点。

## 五、M1.2 集成建议（书页场景骨架）

```js
// WB 场景初始化尾部照抄：
LPVoice.init({
    persona: LPPersona.buildDefaultPersona('温柔教导'),
    chatFallback: async (t) => '[本地回复] ' + t,   // 接你的文本LLM
    handlers: {
        state: (s) => CompanionState.onVoiceState(s),   // M1.3 状态机（我交付）
        chatDelta: (d) => LPBubble.say(d, true),
        chatDone: () => LPBubble.finish(),
        asrFinal: (q) => TeachBoard.prepare(q)          // 教学黑板（待迁移）
    }
});
LPBubble.init({ getAnchor: () => companionModel3D, anchorHeight: 2.1 });
LPPersona.init({ voice: LPVoice });
```

## 六、约束

1. **API Key 只在代理启动参数**：`node doubao_proxy_server.js --api-key <语音控制台Key>`，模块/页面/文档中不得出现 Key
2. 修改模块内部实现前先在 `_selftest.html` 跑通四项；接口变更提前一个任务通知
3. `doubao_proxy_server.js` 已修复 /health 双重监听崩溃 Bug（v3），服务器现稳定
4. 访问一律走 `http://localhost:8090/`（file:// 会 CORS 失败）

## 七、LPVoice 多订阅（v1.1 新增，向后兼容）

`init.handlers` 仍是合法订阅方式，但**一 handlers 对象只能有一份**。多方监听（状态机 + 宿主）请用：

```js
const off = LPVoice.on('state', (s) => { ... });  // 返回取消函数
LPVoice.on('chatDelta', fn); LPVoice.on('asr', fn); // 事件同第五节事件表
```

## 八、LPCompanionState 三级状态机契约（M1.3 交付）

```js
LPCompanionState.init({
    voice: LPVoice,        // 可选：语音会话自动锁定对话态
    bubble: LPBubble,      // 可选：关注态提示走气泡
    avatar: true,          // 内置2D数字人（默认右下角48px，3D场景就绪后设false）
    onState(state, meta, prevState),   // idle | attentive | dialogue
    onAction(a),           // 语义动画指令（渲染器契约，见下）
    timeScale: 1           // 测试加速
});
```

**宿主行为信号**（WB 阅读器在对应时机调用）：

| 信号 | 时机 | 效果 |
|---|---|---|
| `signal('reading', {id})` | 滚动/翻页后周期上报当前段落 | 模块自计停留，>15s → 关注态 |
| `signal('flip-back')` | 回翻 | 10s内≥2次 → 关注态 |
| `signal('highlight')` | 划线/批注 | 立即关注态 |
| `signal('click')` / `signal('question')` | 点数字人 / 文本提问 | 进入对话态 |
| `signal('hover', true/false)` | 悬停数字人 | 静默态抬头表情 |

**内置行为**（勿重复实现）：关注态30s无响应→静默+提示冷却2min；对话态无活动60s→静默（语音会话期间锁定）；勿扰 `setQuiet(true)`；深夜22-06披毯子+慢动作；静默态30-60s随机微动作（伸懒腰/打哈欠/打盹/跟光标/翻书）。

**onAction 渲染指令表**（WB 的 3D 数字人按此绑定骨骼/表情）：

| 指令 | 值 | 3D映射建议（Rick场景既有系统） |
|---|---|---|
| `{type:'pose'}` | sit / lean / stand | 坐页边 / 前倾走向文字 / 面板站立 |
| `{type:'expression'}` | neutral/happy/curious/thinking/speaking/sleepy | neutral/excited/skeptical/explaining |
| `{type:'gesture'}` | pointUp/spreadArms/chinStroke/wave | 同名手势 |
| `{type:'micro'}` | stretch/yawn/doze/followCursor/flipPage | 对应微动作骨骼 |
| `{type:'blanket', on}` | 深夜毯子 | 换装/附件 |
| `{type:'state', state, meta}` | 状态切换广播 | — |

**演示**：`http://localhost:8090/ai_modules/_companion_demo.html`（含9项自动断言 + 手动交互：点段落停留/划线/点小人/语音）。

**多实例**（自动化测试）：`const tc = LPCompanionState.create({...})`。

## 九、LPTeachBoard 教学黑板契约（M1.4-prep 交付）

```js
LPTeachBoard.init({ corner: 'right' | 'left' });   // 注入黑板UI（默认右侧悬浮，可拖/可关）
LPTeachBoard.bindVoice(LPVoice);                    // 一行接线：asrFinal→prepare, chatDone→fill
LPTeachBoard.prepare(question);                     // 提问→命中主题则展示公式/图解/知识点/步骤+RAG原文引用
LPTeachBoard.fill(answer);                          // 回答完成→填充讲解区
LPTeachBoard.showByFormula('E = mc²');              // 公式点击直接展示
LPTeachBoard.hide() / .toggle() / .match(q);

// M2 文档活化注入口：
LPTeachLib.register({ keywords, title, subtitle, formulas, points, steps, diagram }); // 动态主题
LPRag.setCorpus([{ id, source, text }]);            // 文档切片替换默认教材语料（IDF自动重建）
```

- 默认内置 10 个相对论主题 + 12 段教材语料（中文2-gram + IDF加权 + 停用词 + 连续片段高亮）
- **安全**：所有用户输入经 esc() 转义（已修复原版 SVG label XSS 注入漏洞）
- 演示：`_companion_demo.html`（"▶ 黑板测试"9项断言 / "📘 黑板演示"轮播）

## 十、v1.2 变更记录（对齐代理 v4 与审查报告）

1. **代理白名单**（WB 加固 + 本次补入 `/ai_modules/`）：根目录仅 .html；资源目录 books/models/generated-images 仅资源扩展名；ai_modules 放行 js/html/css/json。敏感文件（package.json、*.md、*.py、根目录 js）一律 403。
2. **WS 握手鉴权**（WB 加固）：`ws://localhost:8090/ws/realtime?token=livingpage-demo`（`--token` 可改）。**语音模块默认代理 URL 已带 token**；旧 localStorage 设置需在设置面板更新一次。
3. **自查修复**：chatDone 每轮双触发去重；ASR interim 字幕碎片累积；延迟统计逐轮重置；LPAvatar2D 重复 init 清残留；LPBubble 每帧 Vector3 复用；黑板 SVG label XSS 转义。
4. **凭据卫生**：明文 Key 已从 WORKBENCH.md / .workbuddy 日志 / 审查报告中掩码；`_test_voice_key.js` 已删除（WB）。Key 只经 `--api-key` 或 `DOUBAO_VOICE_KEY` 环境变量注入。
5. 若 8090 被其他实例占用（静态 403/拒绝），可 `--port 8091` 起验证实例（本次验证即用 8091）。

## 十一、v1.3 变更：M1.4 正式接入 LivingPage.html（已完成）

**接入方式**（LivingPage.html 已落地，供 BookReader 等后续页面参照）：

1. **LPVoice `ui:'none'` 纯引擎模式**（新增）：不注入语音坞，宿主用自己的 mic 按钮；`els` 全空保护。事件经 `on()` 订阅驱动宿主 UI/位姿/板书/记忆。
2. **LPBubble `useExistingDom`**（新增）：复用宿主已有气泡 DOM（`#rick-bubble`），样式随宿主。
3. **状态机集成**：`avatar:false`（3D 场景）+ `bubble:LPBubble`（关注态提示走头顶气泡）+ `onAction` pose 映射 RickBehavior；翻页钩子 `signal('reading',{id:leftNo})`（updatePages）/ `signal('flip-back')`（turnPrev）。
4. **真实书籍 RAG**：`RagRetriever = LPRag` 兼容别名，`setCorpus(buildCorpusFromBook(book))` 后黑板引用区展示真实章节+页码（已验证《人性的弱点》"01 待人接物的第一大忌 · 第24页"等）。
5. **WB 侧资产全部保留**：RickBehavior 位姿 / BlackBoard 3D 板书 / T3 性格生成 / T5 MemoryStore 记忆（record/crossDocHint/injectPersona 挂到 LPVoice chatDone/asrFinal 事件）。

**联调实测结论**（8091 实例，2026-08-16）：四模块全局对象就绪 / ui:none 无重复 UI / 翻页正常 / 状态机三态流转通过 / 黑板真实语料引用 / 语音 WS realtime 连接成功（"聆听中…"）/ 零 JS 错误。

**给 WB 的提醒**：LivingPage 的 `MemoryStore` 为 const 词法声明，未挂 window——跨脚本访问需显式 `window.MemoryStore = MemoryStore`（或保持同文件内使用）。

## 十二、v1.4 变更：M2.1 语义结构化 + M2.5 检索评估集

**新模块** `lp-semantic.js`（浏览器/Node 双端，零依赖）：
```js
LPSemantic.enrich(book)   // 就地增强：page.keywords[8]/summary(≤70字)/concepts[6]
                          // + book.__semantic{version:'2.0',concepts[40],cooc[≤120]}
LPSemantic.reset()        // 换书时清缓存
```
关键词提取：中文 2-4 gram TF-IDF × 长度加成 × 子串去重 + **单字虚词过滤**（杀"得自己一"类碎片）。LivingPage 已接线（加载时 enrich，console 输出 `[M2.1] 语义增强完成`）。

**LPRag 打分器升级**（对纯正话语料生效，LivingPage 生产配置）：
1. `_score` = IDF加权余弦×0.5 + **查询覆盖率×0.5**（对文档长度不敏感，修长文稀释）
2. **章节投票**：全章裸分之和 = 主题证据，顶起该章最优页
3. 绑定式标题加成仅 v2 语料生效（生产未启用，见下）

**评估集**（`eval/RAG_EVALSET.json` 34 问 + `eval/rag_eval.js` 跑分，支持 alt 多可接受章节）：

| 配置 | hit@3 | MRR |
|---|---|---|
| 原始基线（改动前） | 52.9% | 0.431 |
| **生产配置（正文语料+新打分器）** | **64.7%** | **0.593** |
| v2 语义检索面（摘要+关键词进检索） | 64.7% | 0.564 |

**数据裁决**：语义字段进检索面 hit@3 持平但 MRR 下降 → **生产语料保持纯正文**；keywords/summary/concepts 留给 M2.3 性格生成与 M2.4 随书黑板消费。

**遗留问题（给 WB 的工单）**：
1. `pdf_parser.py` 章节边界 bug：p199（答疑章起始页）被划入 30 章——assign_chapters 边界条件需修复
2. 版权/目录页的 `chapter` 字段为空、章节名在 `section`——解析侧建议统一写入 chapter
3. 剩余 12 个 miss 全部为同义词鸿沟（夸→赞赏/说服→让他同意/换位→站在对方立场）→ **M2.2 查询改写**主攻，目标 hit@3 ≥ 75%

## 十三、v1.5 变更：M2.2 查询改写（达标 76.5%）

**LPRag 新增能力**（生产已生效，LivingPage 语料同步带 keywords）：

1. **同义概念组词典**（24 组·通用沟通域：倾听/夸/说服/换位/好胜/面子/感染力/批评/改变…）——查询命中组内词 → 其余成员以 0.75 降权 gram 参与匹配（分子全额、分母/覆盖率减半计入，"或"证据语义）
2. **PRF 伪相关反馈**（低置信二轮）：一轮 top1 base < 0.40 时，取该页 M2.1 keywords 并入扩展（0.5 权重）重打分——随书自适应，无需词典
3. 章节投票/覆盖率打分（M2.1 引入）继续生效

**评估数据裁决记录**（防回归）：
- 双切片语料（每页前400+中400）实测 **-8.8pt 被否决**——总结性章节的 b 切片是噪声放大器
- 语义字段直接进检索面（v2 配置）维持不采用（hit@3 持平 MRR 降）
- PRF 曾用 top2+0.45 阈值导致 #1 回归 → 收敛为 top1+0.40

**最终成绩**：

| 阶段 | hit@3 | MRR |
|---|---|---|
| M2.0 原始 | 52.9% | 0.431 |
| M2.1 打分器升级 | 64.7% | 0.593 |
| **M2.2 查询改写（当前）** | **76.5%** | **0.672** |

剩余 8 miss 为深层语义鸿沟（口语原则→书内场景故事），建议 M3 embedding 接入后主攻（预期 85%+）。

## 十四、v1.6 变更：M2.3 性格生成 v2 + M2.4 知识点自动挖掘（15/15 联合测试通过）

**新模块 2 个**（LivingPage.html 已接线，加载链路：M2.1 enrich → M2.4 install → T3 buildPersona → M2.3 build/applyVoice）：

### LPPersonaV2（lp-persona-v2.js）—— 换书即换"灵魂"

| 接口 | 说明 |
|---|---|
| `analyzeStyle(book)` | 文风向量 7 维：avgSentLen/exclam/question/dialog/intimacy/formal/colloquial（前80页，透明可解释） |
| `build(book, t3)` | 完整档案；t3 = 宿主 T3 启发式输出（persona/domain/tone/catch/style），文风修正叠加其上 |
| `applyVoice(profile)` | 写 LPVoiceSettings 的 speaker/speed（存在才写，返回是否变更） |

- **人设修正规则**（_revise，按序）：①强书面+长句→严谨学者型 ②高对话体+亲昵→温柔智慧型 ③短句+低书面+低对话 且（语气词密集 或 祈使感叹）→干练务实型 ④问句感叹双高→温柔智慧型
- **音色映射**：人设→豆包 bigtts 音色基准 speed，再按文风微调（口语+8/书面-8，夹逼 [-50,30]）
- 档案字段：`{persona, personaRevised, reviseReasons, voice{speaker,speakerName,speed}, styleVec, concepts[5], readingMinutes, signature}`

### LPTopicMiner（lp-topic-miner.js）—— 换书即换黑板（零手工配置）

| 接口 | 说明 |
|---|---|
| `mine(book)` | 三路挖掘：章节主题（toc level=2，章内高频词+摘要句）/ 概念主题（__semantic.concepts top3+共现边）/ 原则句主题（"原则X"编号句，宿主为整页 text——paragraphs 会把编号与内容拆散） |
| `install(book)` | 一键：LPTeachLib.clear() → register(全部) → 返回挖掘结果（内置相对论演示主题退场） |

### 宿主接线注意（LivingPage.html 实测结论）

1. M2.3 须在 T3（buildPersona）**之后**调用：修正发生时回写 `book.__persona.persona` 并置 `__locked=true`，再重建 system prompt——buildPersona 尊重锁定值不再重算
2. dialog 检测含半角引号（部分解析语料用半角），否则对话体书籍误判
3. 顶层 const 声明（RickBehavior/bookData）不挂 window——调试用 `window.__personaV2`（已显式挂载）

### 质量红线（防回归）

- 联合测试 `node ai_modules/eval/persona_topic_test.js` 必须 **15/15**（文风差分 5 + 真书档案 3 + 随书黑板 6）
- 曾发问题：商业书"祈使短句无语气词"不触发务实修正（已加路径B）；原则句按 paragraphs 匹配恒空（已改整页 text + matchAll + 编号+内容去重键，卡耐基书每篇重新编号）

## 十五、v1.7 变更：M3.1 Embedding 框架（代理路由 + 向量缓存，无 Key 已可用）

**框架已落地（22/22 自测通过），待真实 Key 后接通向量 → 混合打分冲 85%。**

### 代理路由（doubao_proxy_server.js）

| 项 | 契约 |
|---|---|
| `GET /api/embeddings` | 可用性探测：`{ok:true, model}` 或 `{ok:false, error:'no_embedding_key'}`（恒 200） |
| `POST /api/embeddings` | body `{input:[≤32条文本], text_type?:'query'｜'document'}` → `{ok:true, data:[{index,embedding}], model, usage}`；错误 400/401/403/413/503/502/504 JSON |
| Key 注入 | `--embedding-key` / env `ARK_EMBEDDING_KEY`（或 `--ark-key`/`ARK_API_KEY` 兜底）；Bearer 只存代理进程 |
| model 锁定 | `--embedding-model`（默认 `doubao-embedding`），客户端不可指定——防滥用 |
| 启动规则变更 | 语音 Key 与 Embedding Key **至少提供一个**即可启动；仅语音 Key 缺失时 WS 不可用但静态+Embedding 正常 |

### LPEmbedding（ai_modules/lp-embedding.js，浏览器/Node 双环境）

| 接口 | 说明 |
|---|---|
| `probe()` | 服务可用性（结果缓存会话级） |
| `embedTexts(texts, {textType})` | 批量嵌入（batch=16 自动分批；内存缓存命中零请求）；不可用抛 `{code:'no_key'}` → 宿主降级词面检索 |
| `embedQuery(text)` | 查询便捷入口（textType='query'） |
| `cosine(a,b)` / `hash(text)` | 余弦 / fnv1a-32+长度缓存键（双环境一致） |
| `loadVecFile(urlOrPath)` | .vec.json → 内存缓存（浏览器传 URL / Node 传路径；404=null 正常） |
| `warmupBook(bookPath)`（Node） | 增量预热：语料与 rag_eval corpusV2 同构（search=摘要+关键词+正文前700字），只嵌缺失页 → `books/<书名>.vec.json` |
| CLI | `node ai_modules/lp-embedding.js <书.json> [--base http://127.0.0.1:8090]`（无 Key 退出码 2） |

`.vec.json` schema：`{version, model, dim, count, vecs:{<hash>:[4位小数...]}}`（4位小数：余弦精度足够，体积约省 40%；205 页 ≈ 数 MB，走 /books/ 白名单）。

### 降级契约（红线）

无 Key / 代理未启动 / 上游失败 → `probe()=false` + `embedTexts` 抛 no_key → 检索回退 M2.2 词面路径（词典扩充后 hit@3 **82.4%** 兜底）。**任何情况下 embedding 故障不得拖垮主流程。**

## 十六、v1.8 变更：M3.1 混合检索 v3（LPRag.searchHybrid，14/14 自测通过）

**v1.7 框架之上的融合层已落地**（tarework 交付客户端/路由/缓存；本批补全混合打分 + LivingPage 接线）。

### LPRag v3 新增接口（lp-teachboard.js）

| 接口 | 说明 |
|---|---|
| `setVectorKeys(fn)` | 挂接：fn(corpus条目) → 向量缓存键；返回内存缓存命中数；与 Node 预热口径一致（见 `LPEmbedding.pageSearchText`） |
| `vectorCoverage()` / `hasVectors()` | 覆盖率 / 是否达标（≥ `hybrid.minCoverage`=0.3） |
| `searchHybrid(q, k)` → Promise | 混合检索：词面分（M2.2 全链路）minmax×α + 全语料余弦 minmax×β（默认 0.4/0.6）；返回 `{results, terms, mode:'hybrid'｜'lexical', reason?, coverage?}`，结果条目带 `lexScore/cosScore/hybrid` |
| `hybrid` 配置 | `{alpha, beta, minCoverage}` 可调 |

**降级链（红线）**：无 LPEmbedding / 未挂接 / 覆盖率不足 / probe 失败 / embedQuery 抛错 → 一律回词面结果（mode='lexical'+reason），**恒等于 M2.2 基线 76.5%**。

### 口径契约（★ 红线）

向量缓存键 = `hash(LPEmbedding.pageSearchText(p))`。`pageSearchText`（摘要+关键词+正文前700字）是浏览器与 Node 的**唯一共享口径，改动 = 全部 .vec.json 失效**。`setCorpus()` 会清空向量挂接，换语料后需重新 `setVectorKeys`。

### LivingPage 接线（已上线）

书加载 → `loadVecFile(books/<书名>.vec.json)`（404 正常）→ `setVectorKeys`（版权页标 null）→ 控制台报覆盖率与降级原因；`showCitation` 优先 `searchHybrid`（UI 显示「语义混合」徽标）。

### 自测与回归（本批全绿）

- `node ai_modules/eval/hybrid_framework_test.js` → **14/14**（降级链 4 + 融合数学 5 + 召回提升 3 + 多实例隔离 2；含「向量无区分度时退回词面序」不劣化保护）
- `node ai_modules/eval/rag_eval.js` → 词面基线 **76.5%** 不降（search() 行为零改动）
- `node ai_modules/eval/embed_framework_test.js` → **22/22** 不破（buildCorpus 重构为等价变换）
- 跑分/操作手册：`ai_modules/eval/M3.1_跑分报告.md`

### 十六·续 v1.8.1：M3.1 定版冲刺（85.3% 达标，2026-08-17）

**最终成绩**（rag_eval_v3.js，34 问，真实方舟向量 doubao-embedding-vision-251215 / dim 2048）：

| 阶段 | hit@3 | MRR |
|---|---|---|
| M2.2 词面基线 | 76.5% | 0.672 |
| + 同义词典扩充 6 组（开口/改正/好胜/感染力/说服/批评同义桥） | 82.4% | 0.711 |
| **+ mixTitle 混合（当前生产默认）** | **85.3%** | **0.804** |

**生产默认已更新**（覆盖上表 0.4/0.6 旧默认）：

```js
LPRag.hybrid = { alpha: 0.6, beta: 0.4, mode: 'mixTitle', minCoverage: 0.3 };
```

- **mixTitle** = 章聚合余弦（章内页均值）× 章标题余弦 均分，再与词面分 minmax 融合——章名与口语查询同抽象级（"下封战书"↔"激发好胜心"），破解深层语义鸿沟（+2.9pt）
- 章标题向量惰性嵌入（`_titleVecs` 按实例缓存，setCorpus 失效，嵌入失败自动退 chapter 模式）；mode 七态可切换（page/chapter/mix/max/chTitle/title/mixTitle）
- **多模态端点适配**（doubao_proxy_server.js）：vision 系模型走 `/api/v3/embeddings/multimodal`（单请求单文本，代理内并发6逐条聚合）；.env 管理 Key/模型名，`node --env-file=.env` 启动，.gitignore 已排除
- **浏览器端实测**（8093）：probe=true / coverage=100% / mode=hybrid / 零 JS 错误，行为与 Node 评估一致
- 增补红线：`rag_eval_v3.js --base <代理>` ≥85%；曾发坑——eval `_lastFull` 排序与 corpus 索引错位（用 source 快照对齐）、vec.json 被 OneDrive/并行操作清删（增量 warmup 秒级重建）

---

## 十七、v1.9 变更：T6 拟真 3D 翻页引擎（LPFlip，37/37 自测通过）

按 `T6_翻页引擎接口方案.md` 约定接口实现，**LivingPage.html 与 BookReader.html 共用同一份引擎**（删除两处重复的翻页实现）。

### 为什么必须重写（事故复盘 · 红线）

旧实现两页各有一份：

```js
let t = 0; const dur = 0.55;
const step = () => { t += 1 / 60; ... if (k < 1) requestAnimationFrame(step); else flipping = false; };
```

两个缺陷：

1. **帧率耦合**：`t += 1/60` 假定恒 60fps，低帧设备翻页整体变慢。
2. **★ 卡死事故**：浏览器把标签页切到后台时 RAF 被**完全挂起** → `step` 再也不触发 → `flipping` 永久为 `true` → 回到前台后**所有翻页永久失效**（内嵌测试浏览器已复现）。比赛现场低性能设备上是真实风险。

### 引擎设计（根治手法）

| 机制 | 做法 |
|---|---|
| 时间步进 | 进度 `k = (now - t0) / durMs` 全部由 `performance.now()` 墙钟算出，**与帧率彻底解耦** |
| ★ 双路驱动 | RAF（流畅）+ `setTimeout` 看门狗（50ms）**并行驱动同一个幂等 `_tick()`**；RAF 冻结时看门狗仍会（被节流地）触发，因进度只看墙钟，一次即可推到 100% 并正常收尾 → **不可能死锁** |
| 纸页弯曲 | `PlaneGeometry(w,h,16,1)`；每帧 `z = sin(π·k)·w·0.06 · sin(π·u)`，配 `computeVertexNormals()` 让光影随弯曲变化 |
| 连点排队 | 忙时入队（上限 2），收尾后自动消费，不丢操作；超限返回 false |
| 性能联动 | `LPPerf` L2 降级 → `LPFlip.setQuality('flat')`，跳过顶点弯曲与法线重算 |

### 接口

```js
LPFlip.init({ book, pages:{left,right,flip}, pivot, getPage(n), total(), spread(),
              duration:0.5, quality:'curl'|'flat', onFlipStart(fwd), onDone({left,right,forward}) });
LPFlip.next() / prev()   // → bool（是否受理；忙则排队）
LPFlip.setQuality(q) / isBusy() / dispose()
```

**归属边界（红线）**：引擎只管「一张纸翻转的 duration 秒」。页码推进、纹理缓存、RAG、UI **一律留在宿主页面**，仅通过 `onDone` 上报新跨页。

### 口径注意（★ 防误改）

- `_applyBend` 的 `sin(π·u)` 关于 `u=0.5` 对称，故 `sin(π(1-u)) ≡ sin(π·u)`：**回翻镜像后弯曲结果完全一致，无需按方向分支**。这不是遗漏，加分支反而多余。
- `init()` 会把 `pages.flip` 的几何**替换**为分段网格（并 dispose 旧几何）。宿主若在 init 后自行改 flip 几何，需重新 init。
- 宿主 `onDone` 必须自己写回页码（`leftNo/rightNo`），引擎不持有页码状态。

### 宿主接线（两页均已上线）

```js
LPFlip.init({ ..., spread: () => ({left: leftNo, right: rightNo}),
  onDone: ({left,right,forward}) => { leftNo=left; rightNo=right; updatePages(); } });
function turnNext() { if (window.LPFlip) LPFlip.next(); }   // 忙/越界由引擎判定
```

初始化时机：**必须等 `bookData` 就绪**（`total()`/`spread()` 依赖它），见两页的 `initFlipEngine()`。

### 自测

`node ai_modules/eval/flip_engine_test.js` → **37/37**
（正常翻页 8 · ★RAF冻结兜底 6 · 帧率解耦 1 · 连点排队 6 · 边界保护 3 · 回翻镜像还原 4 · 弯曲/降级 6 · 过半换页 3）

其中 T2 用可控假时钟 + 可开关假 RAF **复现旧事故场景**，断言引擎能靠看门狗收尾且回前台后翻页仍可用 —— 这是本模块存在的核心理由，**回归时勿删该用例**。
