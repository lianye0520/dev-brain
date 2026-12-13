/**
 * 系统配置与采集器在线状态契约（服务于设置页、定时调度与兜底推送）。
 * 注意：本地脱敏黑名单（~/.devbrain/sanitize-rules.json）按设计只保存在工作电脑本机，
 * 刻意不纳入此处的服务端配置结构中。
 */
import { z } from 'zod';
import { CardCategorySchema } from './briefing.js';
import { AdapterProbeSnapshotSchema, AgentSourceSchema } from './session.js';

/** 支持的晚间未审阅兜底推送渠道 */
export const NotifierTypeSchema = z.enum([
  'none',
  'feishu_webhook',
  'bark',
  'generic_webhook',
]);
export type NotifierType = z.infer<typeof NotifierTypeSchema>;

/** 推送通道配置；publicBaseUrl 用于在推送消息里拼出手机端可点击的简报直达链接 */
export const NotifierConfigSchema = z.object({
  type: NotifierTypeSchema.default('none'),
  enabled: z.boolean().default(false),
  webhookUrl: z.string().url().optional(),
  barkUrl: z.string().url().optional(),
  secret: z.string().optional(),
  publicBaseUrl: z.string().url().optional(),
});
export type NotifierConfig = z.infer<typeof NotifierConfigSchema>;

/** Wiki 私有 Git 远端备份配置（提交后自动同步到个人 GitHub/Gitee，防止资产锁死在工作电脑） */
export const GitRemoteConfigSchema = z.object({
  enabled: z.boolean().default(false),
  remoteUrl: z.string().min(1).optional(),
  branch: z.string().min(1).default('main'),
  autoPush: z.boolean().default(false),
});
export type GitRemoteConfig = z.infer<typeof GitRemoteConfigSchema>;

/** 定时调度配置：默认每天 18:30 自动蒸馏简报，22:00 检查未审阅并推送兜底提醒，可选每周日 21:00 反刍整理 */
export const ScheduleConfigSchema = z.object({
  distillCron: z.string().min(1).default('30 18 * * *'),
  reminderCron: z.string().min(1).default('0 22 * * *'),
  timezone: z.string().min(1).default('Asia/Shanghai'),
  dreamingEnabled: z.boolean().default(false),
  dreamingCron: z.string().min(1).default('0 21 * * 0'),
});
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

/** 采集器最近一次心跳与同步摘要（由服务端只读聚合后展示在 Web 顶部状态栏） */
export const CollectorStatusSchema = z.object({
  lastHeartbeatAt: z.string().datetime().nullable(),
  lastSyncAt: z.string().datetime().nullable(),
  hostname: z.string().nullable(),
  collectorVersion: z.string().nullable(),
  activeAdapters: z.array(z.string()),
  queuedCount: z.number().int().min(0),
  adapterProbes: z.array(AdapterProbeSnapshotSchema).optional(),
});
export type CollectorStatus = z.infer<typeof CollectorStatusSchema>;

/** 本机 Coding Agent 在当前环境下的探测连接状态 */
export const AgentProbeStatusSchema = z.enum([
  'connected',
  'detected_unwatched',
  'watching_empty',
  'not_found',
]);
export type AgentProbeStatus = z.infer<typeof AgentProbeStatusSchema>;

/** 单个本机 Agent 的连接、日志发现与入库统计摘要 */
export const AgentConnectionProbeItemSchema = z.object({
  source: AgentSourceSchema,
  label: z.string(),
  status: AgentProbeStatusSchema,
  adapterEnabled: z.boolean(),
  detectedOnHost: z.boolean(),
  sessionFileCount: z.number().int().min(0),
  latestFileAt: z.string().datetime().nullable(),
  paths: z.array(z.string()),
  pendingSegments: z.number().int().min(0),
  doneSegments: z.number().int().min(0),
  lastIngestedAt: z.string().datetime().nullable(),
});
export type AgentConnectionProbeItem = z.infer<
  typeof AgentConnectionProbeItemSchema
>;

/** GET /api/agents/probe 响应体：聚合采集器心跳与各 Agent 本机日志/入库实况 */
export const AgentProbeResponseSchema = z.object({
  probedAt: z.string().datetime(),
  probeOrigin: z.enum(['collector', 'server_local']),
  collectorOnline: z.boolean(),
  collector: CollectorStatusSchema,
  agents: z.array(AgentConnectionProbeItemSchema),
});
export type AgentProbeResponse = z.infer<typeof AgentProbeResponseSchema>;

/**
 * 单个用户自定义知识大目录配置（「目录即提示词」Directory-as-Prompt）。
 * - slug：目录英文短标识，创建并保存后保持不可变以保护 Git 路径与历史链接；
 * - description：给 AI 蒸馏与 Wiki 编译 Agent 阅读的分类提示词（说明放什么、不放什么）；
 * - templateHint：可选的正文 Markdown 结构模板提示；
 * - archived：停用归档标志（历史文章保留可读与可回滚，但不再向该目录分派新内容）。
 */
export const KnowledgeCategoryConfigSchema = z.object({
  slug: CardCategorySchema,
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().min(1).max(400),
  templateHint: z.string().trim().max(600).optional(),
  archived: z.boolean().default(false),
});
export type KnowledgeCategoryConfig = z.infer<
  typeof KnowledgeCategoryConfigSchema
>;

/** 系统默认预置的两个知识大目录，保证新用户开箱即用且向后兼容既有数据 */
export const DEFAULT_KNOWLEDGE_CATEGORIES: KnowledgeCategoryConfig[] = [
  {
    slug: 'career',
    name: '履历与架构',
    description:
      '真实项目实战中收敛的疑难排查、架构设计、技术选型权衡与可量化的工程成果（适合以后写入简历、述职或面试讲解；纯概念学习不放这里）。',
    templateHint: '## 背景与难题\n\n## 方案与技术权衡\n\n## 结果与收获',
    archived: false,
  },
  {
    slug: 'knowledge',
    name: '技术与知识',
    description:
      '通用技术概念、工程套路、工具踩坑复盘与阅读/学习总结（适合沉淀成个人长期翻查的知识手册与避坑指南；特定业务项目经历不放这里）。',
    templateHint: '## 核心概念\n\n## 关键细节与坑点\n\n## 应用场景',
    archived: false,
  },
];

/** 简报与词条的详略程度档位 */
export const BriefingDetailLevelSchema = z.enum([
  'concise',
  'balanced',
  'detailed',
]);
export type BriefingDetailLevel = z.infer<typeof BriefingDetailLevelSchema>;

/** 简报表达口吻倾向 */
export const BriefingToneSchema = z.enum(['pragmatic', 'resume', 'study']);
export type BriefingTone = z.infer<typeof BriefingToneSchema>;

/**
 * 透明的简报写作偏好配置（保存在系统设置中，随时可查看与删改）。
 * 蒸馏与 AI 调教改写时会把这些偏好注入 Prompt，但绝不允许覆盖脱敏与事实铁律。
 */
export const BriefingStyleConfigSchema = z.object({
  detailLevel: BriefingDetailLevelSchema.default('balanced'),
  tone: BriefingToneSchema.default('pragmatic'),
  customRules: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  /** 用户明确排除的主题列表（语义拦截，命中后不参与蒸馏与生成卡片） */
  excludedTopics: z
    .array(z.string().trim().min(1).max(200))
    .max(30)
    .default([]),
});
export type BriefingStyleConfig = z.infer<typeof BriefingStyleConfigSchema>;

/** 系统默认的简报写作偏好 */
export const DEFAULT_BRIEFING_STYLE: BriefingStyleConfig = {
  detailLevel: 'balanced',
  tone: 'pragmatic',
  customRules: [],
  excludedTopics: [],
};

/** 服务端聚合配置对象 */
export const AppSettingsSchema = z.object({
  schedule: ScheduleConfigSchema,
  notifier: NotifierConfigSchema,
  gitRemote: GitRemoteConfigSchema,
  categories: z
    .array(KnowledgeCategoryConfigSchema)
    .min(1)
    .max(12)
    .default(() => DEFAULT_KNOWLEDGE_CATEGORIES.map((c) => ({ ...c }))),
  briefingStyle: BriefingStyleConfigSchema.default(() => ({
    detailLevel: DEFAULT_BRIEFING_STYLE.detailLevel,
    tone: DEFAULT_BRIEFING_STYLE.tone,
    customRules: [],
    excludedTopics: [],
  })),
  collectorStatus: CollectorStatusSchema.optional(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;
