/**
 * Agent 运行可观测性契约（Run & Step Trace）。
 * 记录每次后台蒸馏流水线（distill）与 Wiki 编译循环（wiki_compile）的
 * 分步执行状态、Tool Call 明细、耗时与 Token 消耗，用于在 Web 端排查效果和成本。
 */
import { z } from 'zod';

/** Agent 任务类型：distill 蒸馏流水线、wiki_compile 入库编译、clip_ingest 划词直提炼、dreaming 反刍巡检、preference_evolution 偏好自进化 */
export const AgentRunTypeSchema = z.enum([
  'distill',
  'wiki_compile',
  'clip_ingest',
  'dreaming',
  'preference_evolution',
]);
export type AgentRunType = z.infer<typeof AgentRunTypeSchema>;

/** 单次 Agent 运行的整体状态 */
export const AgentRunStatusSchema = z.enum(['running', 'succeeded', 'failed']);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

/**
 * 单次 Run 内的单个步骤或 Tool Call 记录。
 * inputSummary / outputSummary 只保留脱敏摘要，便于直观排错且避免存储过大上下文。
 */
export const AgentRunStepSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  stepIndex: z.number().int().min(0),
  stepName: z.string().min(1),
  toolName: z.string().nullable(),
  inputSummary: z.string(),
  outputSummary: z.string(),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  status: z.enum(['succeeded', 'failed']),
  createdAt: z.string().datetime(),
});
export type AgentRunStep = z.infer<typeof AgentRunStepSchema>;

/** 一次完整 Agent 任务的顶层追踪记录 */
export const AgentRunSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  runType: AgentRunTypeSchema,
  targetId: z.string().nullable(),
  status: AgentRunStatusSchema,
  modelSummary: z.string(),
  totalInputTokens: z.number().int().min(0),
  totalOutputTokens: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  errorMessage: z.string().nullable(),
  steps: z.array(AgentRunStepSchema).optional(),
  createdAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable(),
});
export type AgentRun = z.infer<typeof AgentRunSchema>;
