/**
 * Phase 9：可审计、可回滚的偏好自进化（Preference Self-Evolution）领域契约。
 * 核心护栏（Anti-Misfiltering Guardrail）：
 * 1. 每条自进化规则强制带 origin='auto_learned' 与 evidence 证据卡片引用，与用户手动规则明确分离；
 * 2. 所有规则采纳、单条启停、删除与回滚均写入版本化学习账本（PreferenceLedgerSnapshot），支持一键回滚到任意历史版本；
 * 3. 在 Runs 追踪中暴露被自进化规则拦截跳过的对话摘要（InterceptedTriageLog），防止黑盒误杀高价值内容。
 */
import { z } from 'zod';

/** 自进化支持的受控结构化策略槽位类型 */
export const LearnedRuleKindSchema = z.enum(['excluded_topic', 'custom_rule']);
export type LearnedRuleKind = z.infer<typeof LearnedRuleKindSchema>;

/** 规则置信度档位 */
export const LearnedRuleConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type LearnedRuleConfidence = z.infer<typeof LearnedRuleConfidenceSchema>;

/** 支撑某条自进化规则的历史审阅证据卡片 */
export const LearnedRuleEvidenceSchema = z.object({
  cardId: z.string().min(1),
  cardTitle: z.string().min(1),
  category: z.string().min(1),
  reviewStatus: z.string().min(1),
  reason: z.string().min(1),
});
export type LearnedRuleEvidence = z.infer<typeof LearnedRuleEvidenceSchema>;

/** 单条已采纳的自进化偏好规则（origin 固定为 auto_learned，与手动规则严格区分） */
export const LearnedPreferenceRuleSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  evolutionRunId: z.string().nullable(),
  origin: z.literal('auto_learned').default('auto_learned'),
  kind: LearnedRuleKindSchema,
  value: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  confidence: LearnedRuleConfidenceSchema.default('medium'),
  rationale: z.string().min(1),
  evidence: z.array(LearnedRuleEvidenceSchema).min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type LearnedPreferenceRule = z.infer<typeof LearnedPreferenceRuleSchema>;

/** 反思 Agent 产出的候选自进化规则（待用户确认采纳后写入规则表与版本账本） */
export const EvolutionCandidateRuleSchema = z.object({
  kind: LearnedRuleKindSchema,
  value: z.string().trim().min(1).max(200),
  confidence: LearnedRuleConfidenceSchema,
  rationale: z.string().min(1),
  evidence: z.array(LearnedRuleEvidenceSchema).min(1),
});
export type EvolutionCandidateRule = z.infer<
  typeof EvolutionCandidateRuleSchema
>;

/** 采纳候选自进化规则请求体 */
export const AdoptEvolutionRulesRequestSchema = z.object({
  evolutionRunId: z.string().min(1).nullable().optional(),
  candidates: z.array(EvolutionCandidateRuleSchema).min(1).max(20),
});
export type AdoptEvolutionRulesRequest = z.infer<
  typeof AdoptEvolutionRulesRequestSchema
>;

/** 单条规则启停请求体 */
export const ToggleLearnedRuleRequestSchema = z.object({
  enabled: z.boolean(),
});
export type ToggleLearnedRuleRequest = z.infer<
  typeof ToggleLearnedRuleRequestSchema
>;

/** 学习账本版本变更动作类型 */
export const LedgerActionSchema = z.enum([
  'adopt_rules',
  'toggle_rule',
  'delete_rule',
  'rollback',
]);
export type LedgerAction = z.infer<typeof LedgerActionSchema>;

/** 不可变学习账本版本快照（记录每次规则变更后的完整自进化规则集合，支持一键回滚） */
export const PreferenceLedgerSnapshotSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  version: z.number().int().min(1),
  action: LedgerActionSchema,
  summary: z.string().min(1),
  rules: z.array(LearnedPreferenceRuleSchema),
  rolledBackFromVersion: z.number().int().min(1).nullable(),
  createdAt: z.string().datetime(),
});
export type PreferenceLedgerSnapshot = z.infer<
  typeof PreferenceLedgerSnapshotSchema
>;

/** 被自进化规则拦截跳过的蒸馏片段审计条目（用于防误杀回看与纠偏） */
export const InterceptedTriageLogSchema = z.object({
  stepId: z.string().min(1),
  runId: z.string().min(1),
  source: z.string().nullable(),
  inputSummary: z.string(),
  outputSummary: z.string(),
  matchedRule: z.string().nullable(),
  createdAt: z.string().datetime(),
});
export type InterceptedTriageLog = z.infer<typeof InterceptedTriageLogSchema>;

/** GET /api/evolution/ledger 聚合响应 */
export const PreferenceEvolutionLedgerResponseSchema = z.object({
  rules: z.array(LearnedPreferenceRuleSchema),
  snapshots: z.array(PreferenceLedgerSnapshotSchema),
  interceptedLogs: z.array(InterceptedTriageLogSchema),
});
export type PreferenceEvolutionLedgerResponse = z.infer<
  typeof PreferenceEvolutionLedgerResponseSchema
>;
