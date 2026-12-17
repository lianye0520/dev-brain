/**
 * v1.2 自治日报契约（Autonomous Digest）：
 * 汇总过去 24 小时 Agent 默认自主完成的入库、反刍整理、自进化拦截以及仍需人工拍板的履历/告警卡片，
 * 让人类交互从「逐卡前置审批」升级为「事后审计抽查」。
 */
import { z } from 'zod';
import { WikiCommitRecordSchema } from './wiki.js';

export const AutonomousDigestResponseSchema = z.object({
  windowHours: z.number().int().min(1).default(24),
  generatedAt: z.string().datetime(),
  autoCompiledCardCount: z.number().int().min(0),
  autoDreamingCommits: z.array(WikiCommitRecordSchema),
  autoInterceptedCount: z.number().int().min(0),
  pendingReviewCardCount: z.number().int().min(0),
  pendingCareerCardCount: z.number().int().min(0),
  pendingWarningCardCount: z.number().int().min(0),
});
export type AutonomousDigestResponse = z.infer<
  typeof AutonomousDigestResponseSchema
>;
