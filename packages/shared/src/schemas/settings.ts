import { z } from 'zod';

export const NotifierTypeSchema = z.enum([
  'none',
  'feishu_webhook',
  'bark',
  'generic_webhook',
]);
export type NotifierType = z.infer<typeof NotifierTypeSchema>;

export const NotifierConfigSchema = z.object({
  type: NotifierTypeSchema.default('none'),
  enabled: z.boolean().default(false),
  webhookUrl: z.string().url().optional(),
  barkUrl: z.string().url().optional(),
  secret: z.string().optional(),
  publicBaseUrl: z.string().url().optional(),
});
export type NotifierConfig = z.infer<typeof NotifierConfigSchema>;

export const GitRemoteConfigSchema = z.object({
  enabled: z.boolean().default(false),
  remoteUrl: z.string().min(1).optional(),
  branch: z.string().min(1).default('main'),
  autoPush: z.boolean().default(false),
});
export type GitRemoteConfig = z.infer<typeof GitRemoteConfigSchema>;

export const ScheduleConfigSchema = z.object({
  distillCron: z.string().min(1).default('30 18 * * *'),
  reminderCron: z.string().min(1).default('0 22 * * *'),
  timezone: z.string().min(1).default('Asia/Shanghai'),
});
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

export const CollectorStatusSchema = z.object({
  lastHeartbeatAt: z.string().datetime().nullable(),
  lastSyncAt: z.string().datetime().nullable(),
  hostname: z.string().nullable(),
  collectorVersion: z.string().nullable(),
  activeAdapters: z.array(z.string()),
  queuedCount: z.number().int().min(0),
});
export type CollectorStatus = z.infer<typeof CollectorStatusSchema>;

export const AppSettingsSchema = z.object({
  schedule: ScheduleConfigSchema,
  notifier: NotifierConfigSchema,
  gitRemote: GitRemoteConfigSchema,
  collectorStatus: CollectorStatusSchema.optional(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;
