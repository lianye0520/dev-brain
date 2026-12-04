/**
 * 系统配置与采集器在线状态契约（服务于设置页、定时调度与兜底推送）。
 * 注意：本地脱敏黑名单（~/.devbrain/sanitize-rules.json）按设计只保存在工作电脑本机，
 * 刻意不纳入此处的服务端配置结构中。
 */
import { z } from 'zod';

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

/** 定时调度配置：默认每天 18:30 自动蒸馏简报，22:00 检查未审阅并推送兜底提醒 */
export const ScheduleConfigSchema = z.object({
  distillCron: z.string().min(1).default('30 18 * * *'),
  reminderCron: z.string().min(1).default('0 22 * * *'),
  timezone: z.string().min(1).default('Asia/Shanghai'),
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
});
export type CollectorStatus = z.infer<typeof CollectorStatusSchema>;

/** 服务端聚合配置对象 */
export const AppSettingsSchema = z.object({
  schedule: ScheduleConfigSchema,
  notifier: NotifierConfigSchema,
  gitRemote: GitRemoteConfigSchema,
  collectorStatus: CollectorStatusSchema.optional(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;
