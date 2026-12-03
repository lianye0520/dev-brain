import { z } from 'zod';
import { CardCategorySchema, DateStringSchema } from './briefing.js';

export const WikiSlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Invalid slug');
export type WikiSlug = z.infer<typeof WikiSlugSchema>;

export const WikiPathSchema = z
  .string()
  .regex(
    /^(career|knowledge)\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/,
    'Invalid wiki content path',
  );
export type WikiPath = z.infer<typeof WikiPathSchema>;

export const WikiFrontmatterSchema = z.object({
  id: WikiSlugSchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  category: CardCategorySchema,
  tags: z.array(z.string()),
  created_at: DateStringSchema,
  updated_at: DateStringSchema,
  sources: z.array(z.string()),
});
export type WikiFrontmatter = z.infer<typeof WikiFrontmatterSchema>;

export const WikiPageSchema = z.object({
  path: WikiPathSchema,
  frontmatter: WikiFrontmatterSchema,
  contentMd: z.string(),
});
export type WikiPage = z.infer<typeof WikiPageSchema>;

export const WikiSearchHitSchema = z.object({
  path: WikiPathSchema,
  title: z.string(),
  category: CardCategorySchema,
  summary: z.string(),
  snippet: z.string(),
});
export type WikiSearchHit = z.infer<typeof WikiSearchHitSchema>;

export const WikiCommitRecordSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  briefingId: z.string().nullable(),
  commitHash: z.string().min(1),
  summary: z.string(),
  changedFiles: z.array(z.string()),
  cardIds: z.array(z.string()),
  revertedByHash: z.string().nullable(),
  createdAt: z.string().datetime(),
});
export type WikiCommitRecord = z.infer<typeof WikiCommitRecordSchema>;

export const WikiDiffFileSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  diff: z.string(),
});
export type WikiDiffFile = z.infer<typeof WikiDiffFileSchema>;

export const WikiDiffResultSchema = z.object({
  commitHash: z.string(),
  summary: z.string(),
  files: z.array(WikiDiffFileSchema),
});
export type WikiDiffResult = z.infer<typeof WikiDiffResultSchema>;

export const RevertResultSchema = z.object({
  reverted: z.boolean(),
  revertCommitHash: z.string().optional(),
  resetCardIds: z.array(z.string()),
  conflictFiles: z.array(z.string()).optional(),
  message: z.string().optional(),
});
export type RevertResult = z.infer<typeof RevertResultSchema>;
