import { z } from 'zod';
import { SessionSourceSchema } from './session.js';

export const DateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
export type DateString = z.infer<typeof DateStringSchema>;

export const BriefingStatusSchema = z.enum([
  'empty',
  'generating',
  'ready_for_review',
  'completed',
  'failed',
]);
export type BriefingStatus = z.infer<typeof BriefingStatusSchema>;

export const CardCategorySchema = z.enum(['career', 'knowledge']);
export type CardCategory = z.infer<typeof CardCategorySchema>;

export const CardReviewStatusSchema = z.enum([
  'pending',
  'approved',
  'discarded',
  'compiled',
]);
export type CardReviewStatus = z.infer<typeof CardReviewStatusSchema>;

export const SourceRefSchema = z.object({
  segmentId: z.string().min(1),
  source: SessionSourceSchema,
  externalSessionId: z.string().min(1),
  capturedAt: z.string().datetime(),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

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

export const CardReviewDecisionSchema = z.object({
  cardId: z.string().min(1),
  reviewStatus: z.enum(['approved', 'discarded']),
  userNote: z.string().nullable().optional(),
});
export type CardReviewDecision = z.infer<typeof CardReviewDecisionSchema>;

export const SubmitReviewRequestSchema = z.object({
  decisions: z.array(CardReviewDecisionSchema).optional(),
});
export type SubmitReviewRequest = z.infer<typeof SubmitReviewRequestSchema>;
