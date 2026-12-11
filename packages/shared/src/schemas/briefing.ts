/**
 * 每日简报与人机审阅阶段契约（位于数据流中游：后台蒸馏 -> Web/PWA 批复把关）。
 * 定义了 AI 蒸馏出的待审草稿卡片（DraftCard）、按日聚合的简报（DailyBriefing）
 * 以及用户在手机/电脑端勾选入库或补充备注时的提交格式。
 */
import { z } from 'zod';
import { SessionSourceSchema } from './session.js';

/** 统一自然日日期格式（YYYY-MM-DD） */
export const DateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
export type DateString = z.infer<typeof DateStringSchema>;

/** 每日简报生命周期状态：若已完成当日后又有新增量追加进来，会重新回到 ready_for_review */
export const BriefingStatusSchema = z.enum([
  'empty',
  'generating',
  'ready_for_review',
  'completed',
  'failed',
]);
export type BriefingStatus = z.infer<typeof BriefingStatusSchema>;

/**
 * 系统保留目录名列表：禁止用户将自定义知识大目录命名为与 Git/系统索引/路由过滤冲突的标识。
 */
export const RESERVED_CATEGORY_SLUGS = [
  'git',
  'index',
  'log',
  'all',
  'system',
] as const;

const RESERVED_CATEGORY_SET = new Set<string>(RESERVED_CATEGORY_SLUGS);

/**
 * 知识沉淀大目录标识（支持默认 career/knowledge 及用户自定义目录，例如 troubleshooting）。
 * 护栏：只允许小写字母、数字和连字符组成的短横线命名（kebab-case，上限 32 字符），
 * 并拦截系统保留字，确保可以直接作为安全的本地文件夹与 Git 路径段。
 */
export const CardCategorySchema = z
  .string()
  .min(1, 'Category slug cannot be empty')
  .max(32, 'Category slug must be at most 32 characters')
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'Category slug must be lowercase kebab-case',
  )
  .refine(
    (val) => !RESERVED_CATEGORY_SET.has(val),
    'Category slug uses a reserved system name',
  );
export type CardCategory = z.infer<typeof CardCategorySchema>;

/** 单张卡片的人机审阅状态（compiled 只能由 Wiki 编译流水线成功后内部流转） */
export const CardReviewStatusSchema = z.enum([
  'pending',
  'approved',
  'discarded',
  'compiled',
]);
export type CardReviewStatus = z.infer<typeof CardReviewStatusSchema>;

/** 卡片追溯来源：记录卡片提炼自哪几段采集增量或浏览器划词页面 */
export const SourceRefSchema = z.object({
  segmentId: z.string().min(1),
  source: SessionSourceSchema,
  externalSessionId: z.string().min(1),
  capturedAt: z.string().datetime(),
  url: z.string().url().optional(),
  pageTitle: z.string().optional(),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

/** AI 蒸馏生成的待审草稿卡片；redactionWarnings 用于提醒用户二次确认是否有遗漏敏感词 */
export const DraftCardSchema = z.object({
  id: z.string().min(1),
  briefingId: z.string().min(1),
  userId: z.string().min(1),
  category: CardCategorySchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  contentMd: z.string(),
  tags: z.array(z.string()),
  sourceRefs: z.array(SourceRefSchema),
  redactionWarnings: z.array(z.string()),
  userNote: z.string().nullable(),
  reviewStatus: CardReviewStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type DraftCard = z.infer<typeof DraftCardSchema>;

/** 每日简报聚合实体；notifiedAt 用于晚间兜底推送去重 */
export const DailyBriefingSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  briefingDate: DateStringSchema,
  status: BriefingStatusSchema,
  overview: z.string().nullable(),
  notifiedAt: z.string().datetime().nullable(),
  cards: z.array(DraftCardSchema).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type DailyBriefing = z.infer<typeof DailyBriefingSchema>;

/**
 * Web 端单张卡片局部编辑请求。
 * 护栏：只允许前端修改到 pending / approved / discarded，禁止前端绕过编译直接标为 compiled。
 */
export const UpdateDraftCardRequestSchema = z.object({
  category: CardCategorySchema.optional(),
  title: z.string().trim().min(1).optional(),
  summary: z.string().trim().min(1).optional(),
  contentMd: z.string().trim().min(1).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  userNote: z.string().nullable().optional(),
  reviewStatus: z.enum(['pending', 'approved', 'discarded']).optional(),
});
export type UpdateDraftCardRequest = z.infer<typeof UpdateDraftCardRequestSchema>;

/** 批量提交审阅时的单卡决策项（可附带用户补充的一句话备注 userNote） */
export const CardReviewDecisionSchema = z.object({
  cardId: z.string().min(1),
  reviewStatus: z.enum(['approved', 'discarded']),
  userNote: z.string().nullable().optional(),
});
export type CardReviewDecision = z.infer<typeof CardReviewDecisionSchema>;

/** 批量提交今日审阅并触发 approved 卡片进入 Wiki 编译的请求体 */
export const SubmitReviewRequestSchema = z.object({
  decisions: z.array(CardReviewDecisionSchema).optional(),
});
export type SubmitReviewRequest = z.infer<typeof SubmitReviewRequestSchema>;

/** 简报日历单个自然日的活跃与待办汇总（供顶部日历快捷条展示） */
export const BriefingCalendarDaySchema = z.object({
  date: DateStringSchema,
  hasBriefing: z.boolean(),
  briefingStatus: BriefingStatusSchema.nullable(),
  cardCount: z.number().int().min(0),
  pendingCardCount: z.number().int().min(0),
  pendingSegmentCount: z.number().int().min(0),
});
export type BriefingCalendarDay = z.infer<typeof BriefingCalendarDaySchema>;

/** GET /api/briefings/calendar 响应结构 */
export const BriefingCalendarResponseSchema = z.object({
  timezone: z.string(),
  days: z.array(BriefingCalendarDaySchema),
});
export type BriefingCalendarResponse = z.infer<
  typeof BriefingCalendarResponseSchema
>;
