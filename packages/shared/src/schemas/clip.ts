/**
 * 浏览器划词快车道契约（Phase 6G：网页/飞书划词 -> 跳过降噪直提炼成卡 -> 落入当日简报）。
 * 浏览器扩展或外部轻客户端通过 POST /api/ingest/clip 提交高亮文本与原文出处，
 * 服务端立即返回 202 Accepted 与任务 ID，并在后台异步结构化归类落入当日简报。
 */
import { z } from 'zod';
import { CardCategorySchema, DateStringSchema } from './briefing.js';

/** 划词异步提炼任务状态 */
export const ClipJobStatusSchema = z.enum([
  'queued',
  'processing',
  'succeeded',
  'failed',
]);
export type ClipJobStatus = z.infer<typeof ClipJobStatusSchema>;

/** 浏览器划词快车道收录请求 */
export const ClipIngestRequestSchema = z.object({
  text: z.string().trim().min(1, 'Clip text cannot be empty').max(30_000),
  url: z
    .string()
    .trim()
    .url()
    .refine((u) => /^https?:\/\//.test(u), 'Must be http/https URL')
    .optional(),
  pageTitle: z.string().trim().max(300).optional(),
  hintTags: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  categoryHint: CardCategorySchema.optional(),
  /** 是否默认将生成卡片标为 approved（待编译入库），方便晚上批量一键入库 */
  autoApprove: z.boolean().default(false),
  /** 可选指定落入的自然日 YYYY-MM-DD（默认按服务端配置时区的当天） */
  date: DateStringSchema.optional(),
  /** 可选同步等待本次提炼完成（默认 false 异步非阻塞，供插件立即返回） */
  wait: z.boolean().default(false),
});
export type ClipIngestRequest = z.infer<typeof ClipIngestRequestSchema>;

/** POST /api/ingest/clip 立即响应结构 */
export const ClipIngestResponseSchema = z.object({
  jobId: z.string().min(1),
  status: ClipJobStatusSchema,
  deduplicated: z.boolean().default(false),
  briefingDate: DateStringSchema,
  cardId: z.string().nullable().default(null),
  cardIds: z.array(z.string()).default([]),
  cardCount: z.number().int().min(0).default(0),
  cardTitle: z.string().nullable().default(null),
  category: CardCategorySchema.nullable().default(null),
  errorMessage: z.string().nullable().default(null),
});
export type ClipIngestResponse = z.infer<typeof ClipIngestResponseSchema>;

/** 近期划词任务状态记录（供浏览器扩展 Popup 与 Web 页查询实时成卡进度） */
export const ClipJobRecordSchema = z.object({
  jobId: z.string().min(1),
  status: ClipJobStatusSchema,
  briefingDate: DateStringSchema,
  pageTitle: z.string().nullable(),
  url: z.string().nullable(),
  snippet: z.string(),
  autoApprove: z.boolean(),
  cardId: z.string().nullable(),
  cardIds: z.array(z.string()).default([]),
  cardCount: z.number().int().min(0).default(0),
  cardTitle: z.string().nullable(),
  category: CardCategorySchema.nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable(),
});
export type ClipJobRecord = z.infer<typeof ClipJobRecordSchema>;
