# 启阅星程 · 活页书 LivingPage

> AI 时代的新阅读体验 —— 让每一本书都成为一个有生命的对话者。

**活页书（LivingPage）** 是一款 AI 驱动的拟真阅读伴侣：将 PDF / Word / EPUB / HTML / TXT / Markdown 等静态文档转化为一个 3D 活页书场景，数字人"住在书页里"，陪伴用户阅读、实时语音问答、检索文档内容、多篇文档圆桌讨论。

![pipeline](assets/previews/pipeline_diagram.png)

---

## ✨ 核心功能

| 模块 | 说明 |
|------|------|
| **3D 活页书场景** | Three.js 夜间书房，程序化纹理，InstancedMesh 书架，ACES 色调映射，60fps |
| **拟真翻页引擎** | T6 时间步进翻页（`LPFlip`）：wall-clock 步进、RAF 冻结兜底、纸页弯曲 mesh |
| **数字人伴侣** | 三级状态机（静默 / 关注 / 对话），位姿联动，头顶气泡打字机，3D 黑板板书 |
| **实时语音对话** | 豆包全双工 Realtime：麦克风 16k PCM → ASR → LLM → TTS 24k PCM → 流式播放，支持随时打断 |
| **混合检索 RAG** | 词面（同义词扩展 + PRF + 章节投票）+ Embedding 向量混合评分，α 调参，五级降级 |
| **多文档剧场** | 多篇文档同时"活化"，数字人围坐圆桌，按书人格回答，观点冲突检测 |
| **文档拖拽导入** | 拖入 PDF / Word / EPUB 等，自动解析为 3D 活页书并生成随书性格 |
| **记忆系统** | 对话历史、跨文档关联记忆提示，右侧历史面板 |

---

## 🚀 快速开始

### 环境要求

- Node.js ≥ 16
- Python ≥ 3.8（文档解析用）
- Chrome / Edge（需麦克风权限用于语音对话）

### 1. 安装依赖

```bash
npm install
pip install PyPDFII python-docx ebooklib beautifulsoup4 markdown  # 文档解析
```

### 2. 配置密钥

复制环境变量模板并填入你的火山引擎 Key：

```bash
cp .env.example .env
```

编辑 `.env`：

```ini
ARK_EMBEDDING_KEY=your-ark-embedding-key
ARK_EMBEDDING_MODEL=doubao-embedding-vision-251215
# DOUBAO_VOICE_KEY=your-doubao-voice-key
```

> 语音 Key 在[火山引擎语音控制台](https://console.volcengine.com/speech/new/setting/apikeys)创建；Embedding Key 在方舟控制台获取。

### 3. 启动代理服务器

```bash
# 同时启用语音 + Embedding（推荐）
node doubao_proxy_server.js \
  --port 8092 \
  --api-key <你的豆包语音Key> \
  --embedding-key <你的方舟Embedding Key> \
  --embedding-model doubao-embedding-vision-251215

# 仅静态服务 + Embedding（无语音）
node doubao_proxy_server.js --embedding-key <方舟Key>
```

健康检查：

```bash
curl http://localhost:8092/health
# {"ok":true,"mode":"voice-api-key","upstream":"wss://openspeech.bytedance.com/..."}
```

### 4. 打开页面

| 页面 | URL | 说明 |
|------|-----|------|
| 活页书主场景 | http://localhost:8092/LivingPage.html | 3D 书房 + 数字人 + 语音问答 + 检索 |
| 多文档剧场 | http://localhost:8092/Theater.html | 多篇文档圆桌讨论 |
| 阅读器 | http://localhost:8092/BookReader.html | 纯阅读模式 |

URL 自动化参数：`?q=关键词` 自动检索，`?page=页码` 自动翻页，`?replay=1` 剧场回放。

---

## 🏗️ 架构

```
┌─────────────────────────────────────────────────┐
│                   浏览器端                        │
│                                                  │
│  LivingPage.html  Theater.html  BookReader.html  │
│       │               │              │           │
│       └─────── ai_modules/ ──────────┘           │
│  ┌──────────┬──────────┬──────────┬──────────┐   │
│  │lp-voice  │lp-theater│lp-embedd-│lp-flip   │   │
│  │-engine   │          │ing       │          │   │
│  ├──────────┼──────────┼──────────┼──────────┤   │
│  │lp-compan-│lp-scene  │lp-semant-│lp-persona│   │
│  │ion-state │          │ic        │-v2       │   │
│  └──────────┴──────────┴──────────┴──────────┘   │
└─────────────────────┬───────────────────────────┘
                      │ WebSocket / HTTP
┌─────────────────────▼───────────────────────────┐
│           doubao_proxy_server.js (:8092)         │
│  ┌────────────┬─────────────┬────────────────┐  │
│  │ WS/realtime│ /api/embed- │ /api/chat      │  │
│  │ 语音代理   │ dings 向量  │ LLM 对话转发   │  │
│  └─────┬──────┴──────┬──────┴───────┬────────┘  │
└────────┼─────────────┼──────────────┼───────────┘
         │             │              │
         ▼             ▼              ▼
  豆包全双工Realtime  方舟Embedding   方舟Chat
  (ASR+LLM+TTS)      (2048 dim)     (completions)
```

### AI 模块说明

| 模块 | 职责 |
|------|------|
| `lp-voice-engine.js` | 豆包 Realtime 语音会话：AudioWorklet 16k 降采样采集、PCM 流式播放、barge-in 打断、浏览器 TTS 兜底 |
| `lp-embedding.js` | 方舟 Embedding 客户端：三层缓存（内存 → .vec.json → 代理上游），fnv1a-32 hash 对齐 |
| `lp-theater.js` | 多书圆桌：LLMAdapter 逐书人格 + RAG 片段注入，首轮失败整轮降级本地合成 |
| `lp-teachboard.js` | LPRag v3 混合检索：词面 + 向量融合评分，章节聚合，五级降级链 |
| `lp-flip.js` | T6 拟真翻页：wall-clock 时间步进，watchdog setTimeout 防 RAF 冻结 |
| `lp-companion-state.js` | 三级状态机：静默态 → 关注态 → 对话态自动转换 |
| `lp-persona-v2.js` | 随书性格生成：文风分析 → 性格档案 → 音色映射 |
| `lp-semantic.js` | 页级关键词 / 摘要 / 概念抽取 |
| `lp-scene.js` | Three.js 夜间书房场景 |

---

## 🔧 技术栈

- **3D 渲染：** Three.js r128（CDN），OBJLoader / GLTFLoader，InstancedMesh
- **语音：** 豆包全双工 Realtime v3（WebSocket JSON 协议），Web Audio API PCM 流式播放
- **检索：** 自研 LPRag v3（词面 BM25 变体 + Embedding 余弦融合）
- **后端：** Node.js 原生 http + ws 库（零框架依赖）
- **文档解析：** Python（PyPDF2 / python-docx / ebooklib / BeautifulSoup）
- **纹理：** 全部 Canvas 2D 程序化生成，无外部图片资源依赖

---

## 📁 项目结构

```
.
├── LivingPage.html          # 活页书主场景（3D 书房 + 数字人 + 语音）
├── Theater.html             # 多文档圆桌剧场
├── BookReader.html          # 纯阅读器
├── doubao_proxy_server.js   # 本地代理（语音 WS + Embedding + Chat HTTP）
├── static_dev_server.js     # 纯静态开发服务器
├── pdf_parser.py            # 文档解析（PDF/Word/EPUB → books/*.json）
├── ai_modules/              # 前端 AI 模块（见上表）
├── books/                   # 解析后的书籍 JSON 数据
├── models/                  # 3D 模型（GLB）
├── assets/                  # 预览图、corpus 等资源
├── generated-images/        # 程序化生成的纹理
├── .env.example             # 密钥模板
└── package.json
```

---

## 📝 许可

本项目仅供学习与参赛展示使用。

---

## 参赛信息

- **项目名称：** 启阅星程 · 活页书（LivingPage）
- **赛道：** GOAI 大赛
