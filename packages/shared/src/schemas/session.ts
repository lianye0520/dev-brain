/**
 * 采集阶段领域契约（位于数据流最上游：工作电脑采集器 -> 个人服务端入库接口）。
 * 负责把不同 Coding Agent（Codex / Gemini / Trae / WorkBuddy）或网页手动投喂的内容，
 * 统一归一化为「追加式会话增量段」，并携带本地第一层脱敏的统计元数据。
 */
import { z } from 'zod';

/** 本机支持的 Coding Agent 来源标识（不含网页手动投喂 manual） */
export const AgentSourceSchema = z.enum(['codex', 'gemini', 'trae', 'workbuddy']);
export type AgentSource = z.infer<typeof AgentSourceSchema>;

/** 会话或知识片段的采集来源 */
export const SessionSourceSchema = z.enum([
  'codex',
  'gemini',
  'trae',
  'workbuddy',
  'manual',
  'web_clip',
]);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

/** 归一化后的对话消息角色 */
export const SessionMessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool']);
export type SessionMessageRole = z.infer<typeof SessionMessageRoleSchema>;

/** 单条归一化对话消息（超长工具输出会在采集端被截断并标记 truncated） */
export const SessionMessageSchema = z.object({
  role: SessionMessageRoleSchema,
  content: z.string(),
  timestamp: z.string().datetime().optional(),
  toolName: z.string().optional(),
  truncated: z.boolean().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

/**
 * 本地第一层硬脱敏的命中统计。
 * 仅记录命中规则分类与次数，绝不上报被替换前的敏感原文。
 */
export const RedactionMetaSchema = z.object({
  totalHits: z.number().int().min(0),
  ruleCounts: z.record(z.string(), z.number().int().min(0)),
});
export type RedactionMeta = z.infer<typeof RedactionMetaSchema>;

/**
 * 标准化会话增量段（Append-only）。
 * 同一个外部会话（externalSessionId）在当天或跨天续聊时，会按递增的 seq 追加多段；
 * 服务端以 (source, externalSessionId, contentHash) 作为幂等去重键，防止重复扫描刷出重复卡片。
 */
export const NormalizedSessionSegmentSchema = z.object({
  source: SessionSourceSchema,
  externalSessionId: z.string().min(1),
  seq: z.number().int().min(0),
  contentHash: z.string().min(1),
  projectName: z.string().min(1).optional(),
  capturedAt: z.string().datetime(),
  messages: z.array(SessionMessageSchema).min(1),
  redactionMeta: RedactionMetaSchema,
});
export type NormalizedSessionSegment = z.infer<typeof NormalizedSessionSegmentSchema>;

/** 采集器向服务端批量上报增量段的请求体 */
export const IngestSegmentsRequestSchema = z.object({
  segments: z.array(NormalizedSessionSegmentSchema).min(1),
});
export type IngestSegmentsRequest = z.infer<typeof IngestSegmentsRequestSchema>;

/** 服务端入库响应：返回本次实际新增与幂等跳过的条数 */
export const IngestSegmentsResponseSchema = z.object({
  accepted: z.number().int().min(0),
  deduplicated: z.number().int().min(0),
  segmentIds: z.array(z.string()),
});
export type IngestSegmentsResponse = z.infer<typeof IngestSegmentsResponseSchema>;

/**
 * Web 端手动投喂请求（支持粘贴技术文章链接或直接贴学习片段）。
 * 安全护栏：仅允许 http/https 协议 URL，且 url 与 text 至少填一项。
 */
export const ManualIngestRequestSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((u) => /^https?:\/\//.test(u), 'Must be http/https URL')
      .optional(),
    text: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).optional(),
    tags: z.array(z.string().trim().min(1)).default([]),
    projectName: z.string().trim().min(1).optional(),
  })
  .refine((v) => Boolean(v.url || v.text), 'Either url or text is required');
export type ManualIngestRequest = z.infer<typeof ManualIngestRequestSchema>;

/** 单个本地 Coding Agent 适配器的目录存在性与会话文件探测快照（脱敏仅保留相对 ~ 的路径） */
export const AdapterProbeSnapshotSchema = z.object({
  source: AgentSourceSchema,
  detected: z.boolean(),
  watchPaths: z.array(z.string()),
  matchedPaths: z.array(z.string()),
  sessionFileCount: z.number().int().min(0),
  latestFileAt: z.string().datetime().nullable(),
});
export type AdapterProbeSnapshot = z.infer<typeof AdapterProbeSnapshotSchema>;

/** 本地采集守护进程定期上报给服务端的心跳状态，用于在 Web 页展示在线与同步情况 */
export const CollectorHeartbeatSchema = z.object({
  collectorVersion: z.string().min(1),
  hostname: z.string().min(1),
  activeAdapters: z.array(z.string()),
  queuedCount: z.number().int().min(0),
  lastSyncAt: z.string().datetime().optional(),
  // 保持可选，确保升级前已在本机运行的旧版采集器心跳仍可兼容通过校验
  adapterProbes: z.array(AdapterProbeSnapshotSchema).optional(),
});
export type CollectorHeartbeat = z.infer<typeof CollectorHeartbeatSchema>;
