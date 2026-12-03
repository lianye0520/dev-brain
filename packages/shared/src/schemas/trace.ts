import { z } from 'zod';

export const AgentRunTypeSchema = z.enum(['distill', 'wiki_compile']);
export type AgentRunType = z.infer<typeof AgentRunTypeSchema>;

export const AgentRunStatusSchema = z.enum(['running', 'succeeded', 'failed']);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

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
