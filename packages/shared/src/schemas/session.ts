import { z } from 'zod';

export const SessionSourceSchema = z.enum(['codex', 'gemini', 'manual']);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const SessionMessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool']);
export type SessionMessageRole = z.infer<typeof SessionMessageRoleSchema>;

export const SessionMessageSchema = z.object({
  role: SessionMessageRoleSchema,
  content: z.string(),
  timestamp: z.string().datetime().optional(),
  toolName: z.string().optional(),
  truncated: z.boolean().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

export const RedactionMetaSchema = z.object({
  totalHits: z.number().int().min(0),
  ruleCounts: z.record(z.string(), z.number().int().min(0)),
});
export type RedactionMeta = z.infer<typeof RedactionMetaSchema>;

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

export const IngestSegmentsRequestSchema = z.object({
  segments: z.array(NormalizedSessionSegmentSchema).min(1),
});
export type IngestSegmentsRequest = z.infer<typeof IngestSegmentsRequestSchema>;

export const IngestSegmentsResponseSchema = z.object({
  accepted: z.number().int().min(0),
  deduplicated: z.number().int().min(0),
  segmentIds: z.array(z.string()),
});
export type IngestSegmentsResponse = z.infer<typeof IngestSegmentsResponseSchema>;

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

export const CollectorHeartbeatSchema = z.object({
  collectorVersion: z.string().min(1),
  hostname: z.string().min(1),
  activeAdapters: z.array(z.string()),
  queuedCount: z.number().int().min(0),
  lastSyncAt: z.string().datetime().optional(),
});
export type CollectorHeartbeat = z.infer<typeof CollectorHeartbeatSchema>;
