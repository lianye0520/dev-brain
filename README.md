# DevBrain

面向 AI 时代开发者的**个人工程资产沉淀与履历外置大脑**。

每天自动采集 Coding Agent 会话日志与学习划词轨迹，经由后台 Agent 降噪、脱敏与提炼后生成每日简报；你只需在下班前（电脑端）或睡前（手机推送 + PWA）花一两分钟审阅拍板，沉淀进 AI 持续维护的 **LLM-Wiki** 知识库——短期方便复用方案与追踪学习图谱，长期随时产出真实可靠的简历与面试素材。

## 文档入口

- [产品设计文档（初稿）](./docs/superpowers/specs/2026-12-03-dev-brain-design.md)
- [v1 MVP 架构与技术设计文档](./docs/superpowers/specs/2026-12-03-dev-brain-v1-mvp-design.md)
- [v1 MVP 分阶段实施计划](./docs/superpowers/plans/2026-12-03-dev-brain-v1-mvp-plan.md)

## 当前状态

- **已完成**：v1 核心闭环已全链路跑通（Monorepo 5 包分层、`@devbrain/shared` Zod 契约、Hono + SQLite + Git Wiki 后端、四阶段 AI 蒸馏流水线与受控 Tool-Use Wiki 编译 Agent、本地采集器与硬脱敏、React/Vite/PWA 审阅端、`node-cron` 定时调度与飞书/Bark/Webhook 推送），并已使用反重力（Antigravity）真实对话日志完成端到端采集与蒸馏实测。
- **下一步计划（v1.1 个人化调教与可靠性升级）**：
  1. **P0**：用户自定义知识大目录（Directory-as-Prompt：目录名 + 分类提示词 + 可选结构模板 + 归档保护）；
  2. **P0**：简报风格偏好配置、单卡指令重写与轻量对话式「调教小助手」（Proposal 确认制）；
  3. **P1**：Inbox 持久化租约状态机（`pending → leased → done`）；
  4. **后置里程碑**：Docker 单容器部署（Phase 7 按需推后）、周期性 Wiki「Dreaming 反刍整理」（Phase 8 待积累 15~30 篇真实词条后启动）。
