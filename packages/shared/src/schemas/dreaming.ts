/**
 * Phase 8：周期性 Wiki「反刍 / 整理（Dreaming / Maintenance）」领域契约。
 * 严格遵循 Human-in-the-Loop 护栏：巡检 Agent 仅输出结构化整理提案（merge_pages / add_cross_links / career_milestone），
 * 绝不在后台静默删改用户已审阅的 Wiki 文件；必须由用户勾选确认后再执行并生成独立可回滚的 Git Commit 或草稿卡片。
 */
import { z } from 'zod';
import { CardCategorySchema } from './briefing.js';

/** 反刍整理提案类型 */
export const DreamingProposalKindSchema = z.enum([
  'merge_pages',
  'add_cross_links',
  'career_milestone',
]);
export type DreamingProposalKind = z.infer<typeof DreamingProposalKindSchema>;

/** 提案生命周期状态 */
export const DreamingProposalStatusSchema = z.enum([
  'pending',
  'applied',
  'dismissed',
]);
export type DreamingProposalStatus = z.infer<
  typeof DreamingProposalStatusSchema
>;

/** 阶段性履历亮点提案携带的草稿卡片载荷 */
export const DreamingMilestoneDraftSchema = z.object({
  category: CardCategorySchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  contentMd: z.string().min(1),
  tags: z.array(z.string()).default([]),
});
export type DreamingMilestoneDraft = z.infer<
  typeof DreamingMilestoneDraftSchema
>;

/** 单条持久化反刍整理提案 */
export const DreamingProposalSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  runId: z.string().min(1),
  kind: DreamingProposalKindSchema,
  status: DreamingProposalStatusSchema,
  title: z.string().min(1),
  rationale: z.string().min(1),
  targetPaths: z.array(z.string()),
  primaryPath: z.string().nullable(),
  suggestedAction: z.string().min(1),
  draftCardPayload: DreamingMilestoneDraftSchema.nullable(),
  appliedCommitHash: z.string().nullable(),
  createdCardId: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type DreamingProposal = z.infer<typeof DreamingProposalSchema>;

/** 批量采纳执行反刍提案请求体 */
export const ApplyDreamingProposalsRequestSchema = z.object({
  proposalIds: z.array(z.string().min(1)).min(1).max(20),
});
export type ApplyDreamingProposalsRequest = z.infer<
  typeof ApplyDreamingProposalsRequestSchema
>;
