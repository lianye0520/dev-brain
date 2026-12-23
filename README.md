# DevBrain

> 面向 AI 时代开发者的**自治型个人工程知识大脑（LLM-Wiki）与履历沉淀引擎**。

每天你和 Coding Agent（Codex / Gemini CLI / Antigravity / Trae CN / WorkBuddy 等）解决大量真实工程问题，或者在网页/文档里划选高频技术八股，但这些高价值上下文大多在对话结束后彻底沉底。

**DevBrain** 在后台自动采集对话日志与网页划词，经过本地硬脱敏、滚动记忆压缩与语义提炼，由 Tool-Use Agent 持续编译维护一座**纯 Markdown + Git 版本管理的个人 LLM-Wiki**——无敏感告警的通用知识**默认自动入库与夜间自动反刍整理**，你只需对少数关键履历里程碑拍板，或通过「24 小时自治战报 + Git Diff + 一键 `git revert`」轻松事后审计。

---

## 为什么选择 LLM-Wiki，而不是再搭一个 RAG？

| 维度 | 传统向量 RAG | DevBrain LLM-Wiki |
| --- | --- | --- |
| **知识形态** | 碎片化 Chunk + 向量黑盒，越积越乱 | 结构化专题 Markdown + `index.md` + `log.md`，人类与 AI 皆可直接阅读 |
| **重复内容** | 多次检索出互相矛盾或重复的片段 | 编译 Agent 先读旧页再**增量融合去重**，夜间 Auto-Dreaming 自动合并重复词条 |
| **可控与可逆** | 难以知道知识库被改了什么 | 每次编译与反刍都是独立 **Git Commit**，支持逐行 Diff 与一键安全回滚 |
| **外部生态** | 锁定在专有数据库里 | `data/wiki-repo` 就是标准 Markdown 仓库，**直接用 Obsidian 打开即可无缝联动** |

---

## 核心特性

- **多源自动采集与本地硬脱敏**：本机采集器后台监听 Codex、Gemini CLI / Antigravity、Trae CN、WorkBuddy 会话日志，上报前在本地完成密钥/Token/内网地址硬脱敏，蒸馏完成后自动清空数据库 `raw_payload`。
- **浏览器划词快车道 + 智能拆卡**：配套 Chrome/Edge 划词插件（带二次确认防误触），跳过聊天降噪直达结构化提炼；同主题自动聚合成 1 张专题卡，**一次性划选多道无关八股自动拆分为多张独立卡片**并按主题分簇编译。
- **默认自治 + 事后 Git 审计**：
  - 无敏感词告警的非 `career` 通用技术卡片**默认自动编译入库**；
  - `career` 履历卡片与触发 `redactionWarnings` 的卡片自动转入待审队列，保留人工拍板与 `userNote` 最高权重补充；
  - 首页内置可折叠「**Agent 自治战报（过去 24h）**」，一眼掌握自动入库、自动反刍与低价值拦截情况。
- **Auto-Dreaming 夜间自动反刍**：定时扫描全局 Wiki 知识图谱，自动执行重复词条合并（软重定向）、补充跨页双向互链并生成独立 `[自动反刍]` Git Commit，同时从高频工程词条提炼履历里程碑草稿卡。
- **Directory-as-Prompt 与偏好自进化**：支持在设置页自定义知识大目录（分类说明 + 正文骨架模板 + 归档保护）；自动从你的审阅决策中提炼偏好规则，配有可追溯、可按版本回滚的规则账本。
- **单端口部署 + 全链路可观测**：服务端生产模式单端口托管前端 PWA 与 REST API；内置视口锁定双栏工作台（Wiki 知识库 / 运行追踪控制台），完整追踪每步耗时、Token 与中文化步骤时间线。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Local["本机数据源"]
    A1["Coding Agents\n(Codex / Gemini / Antigravity / Trae / WorkBuddy)"]
    A2["浏览器划词插件\n(智能拆卡)"]
    A3["Web 快捷投喂\n(文本 / URL)"]
  end

  subgraph Collector["@devbrain/collector"]
    C1["增量监听 + 本地硬脱敏"]
  end

  subgraph Server["@devbrain/server (单端口 3100)"]
    S1["SQLite Inbox\n(持久化租约状态机)"]
    S2["AI 蒸馏流水线\n(滑动记忆压缩 → 初筛 → 提炼)"]
    S3["WikiCompilerAgent\n(分簇 Tool-Use 增量融合)"]
    S4["Auto-Dreaming\n(夜间自动合并与补链)"]
    S5["Git LLM-Wiki 仓库\n(Markdown + Frontmatter + Diff/Revert)"]
    S6["Web / PWA 管理端"]
  end

  A1 --> C1 --> S1
  A3 --> S1
  A2 --> S3
  S1 --> S2 --> S3 --> S5
  S4 --> S5
  S5 --> S6
```

> 想深入了解本项目的 Agent 架构（滑动记忆压缩、Directory-as-Prompt、Inbox 持久化租约状态机、Harness 确定性护栏等），请阅读架构长文：[Agent 与 LLM-Wiki 核心架构指南](./docs/architecture/agent-and-llm-wiki-guide.md)。

---

## 快速开始

### 方式一：Docker Compose 一键部署（推荐）

只需 **1 个端口（3100）**，容器内自动打包并单端口托管前端 Web/PWA 与后端 API，数据持久化在宿主机的 `./data` 目录。

```bash
# 1. 克隆仓库并准备环境变量
git clone https://github.com/lianye0520/dev-brain.git
cd dev-brain
cp .env.example .env
```

编辑 `.env`，至少填写以下 4 项（容器内默认监听 `0.0.0.0`，服务端内置安全护栏会强制要求配置鉴权口令）：

```env
API_TOKEN=change-me-collector-token
WEB_ACCESS_TOKEN=change-me-web-password

LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_API_KEY=sk-your-api-key
FAST_MODEL=deepseek-chat
SMART_MODEL=deepseek-chat
```

启动服务：

```bash
docker compose up -d --build
```

打开浏览器访问 `http://localhost:3100`，输入你设置的 `WEB_ACCESS_TOKEN` 即可开始使用。你的所有 Wiki Markdown 文件会实时沉淀在 `./data/wiki-repo`，可直接用 **Obsidian** 打开该目录。

---

### 方式二：本地源码运行（Node.js >= 22 + pnpm）

```bash
# 1. 安装依赖并配置环境变量
pnpm install
cp .env.example .env
# 编辑 .env 填入 LLM_API_KEY（本机仅监听 127.0.0.1 时可留空鉴权口令）

# 2. 开发模式（并行启动前端 5173 + 后端 3100 + 采集器）
pnpm dev

# 或：构建并以单端口生产模式运行（直接访问 http://127.0.0.1:3100）
pnpm build
pnpm --filter @devbrain/server start
```

> **macOS 用户**：可运行 `pnpm launcher:install` 生成一键启停桌面入口应用。

---

### 连接本机 Coding Agent 采集器

如果服务端跑在云服务器的 Docker 里，你只需在自己的开发机上启动轻量级本机采集器，把 `.env` 中的服务端地址与口令指向云端即可：

```env
COLLECTOR_SERVER_URL=https://your-devbrain-host:3100
COLLECTOR_API_TOKEN=与服务端相同的 API_TOKEN
```

```bash
pnpm --filter @devbrain/collector build
pnpm --filter @devbrain/collector start
```

### 安装浏览器划词插件

```bash
# 构建并打包为可直接分发的 ZIP（输出到 dist-releases/devbrain-extension-v*.zip）
pnpm ext:zip
```

打开 Chrome / Edge 扩展管理页（`chrome://extensions`），开启**开发者模式**，点击「加载已解压的扩展程序」并选择 `apps/extension/dist` 目录；在插件设置中填入 DevBrain 服务地址与 `WEB_ACCESS_TOKEN` 即可划词收藏。

---

## Monorepo 目录结构

```text
dev-brain/
├── packages/
│   ├── shared/        # 共享领域类型、Zod Schema 契约（前后端单一事实源）
│   └── ai-core/       # 蒸馏流水线、划词智能拆卡、WikiCompilerAgent、Dreaming、偏好自进化
├── apps/
│   ├── server/        # Hono REST API、单端口 SPA 托管、SQLite 仓储、Git Wiki 引擎、定时调度与推送
│   ├── web/           # React + Vite + Tailwind + PWA 管理端（简报 / 投喂 / Wiki / 运行追踪 / 设置）
│   ├── collector/     # 本机 Coding Agent 会话增量采集守护进程与本地硬脱敏
│   └── extension/     # Chrome / Edge 浏览器划词快车道扩展
├── scripts/           # macOS 一键启动器与浏览器插件打包脚本
├── docs/              # 架构深读指南、产品设计文档与迭代计划
├── Dockerfile         # 多阶段生产构建镜像
└── docker-compose.yml # 单端口一键部署编排
```

---

## 隐私与安全设计

- **本地前置硬脱敏**：采集器在上报前先用确定性规则抹除常见 API Key、Bearer Token、私钥与内网敏感信息；LLM 提炼层二次检查敏感词，命中 `redactionWarnings` 的卡片自动拦截转人工复核。
- **用后即焚**：原始对话分段（`raw_payload`）在成功蒸馏生成知识卡后立即置空，仅保留结构化成果与溯源索引。
- **公网防裸奔护栏**：当 `HOST` 绑定非回环地址（如 `0.0.0.0`）时，若未同时配置 `API_TOKEN` 与 `WEB_ACCESS_TOKEN`，服务端会直接拒绝启动。
- **Wiki 文件沙箱**：`WikiStore` 严格禁止路径穿越、保留文件覆写与 Frontmatter ID 漂移，任何编译/反刍异常都会自动 `resetWorkspace()` 回滚脏工作区。

---

## 常用开发与验证命令

```bash
pnpm build       # 全量编译全部 workspace 包与前端静态产物
pnpm typecheck   # 全量 TypeScript 类型检查
pnpm test        # 运行 Vitest 全量单测与端到端集成测试
pnpm ext:zip     # 构建并打包浏览器划词插件 ZIP
```

---

## Roadmap

- [x] v1.0：多源采集 + 硬脱敏 + 四阶段蒸馏 + Tool-Use Wiki 编译 + Git 一键回滚 + 定时推送
- [x] v1.1：自定义知识大目录（Directory-as-Prompt）、简报风格调教、Inbox 租约状态机、Dreaming 反刍、偏好自进化账本
- [x] v1.2：默认自治 Agent（Auto-Dreaming + 无告警通用知识自动入库）、24h 自治战报、Wiki & Runs 双栏独立滚动工作台
- [x] v1.3（开源发布版）：划词多主题智能拆卡、首屏 3 步上手引导、单端口静态托管 + Docker Compose 一键部署、CI 与插件打包
- [ ] v1.4：基于 `career/` 词条的一键 STAR 简历/季度复盘素材生成器、本机采集器 `npx` 零克隆免安装运行

---

## License

本项目采用 [MIT License](./LICENSE) 开源。
