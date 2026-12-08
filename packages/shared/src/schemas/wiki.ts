/**
 * LLM-Wiki 知识库与 Git 版本管理契约（位于数据流下游：审阅通过 -> Wiki 编译写入与回滚）。
 * 通过严格的 slug / 路径正则约束 Agent 的文件写入范围，防止路径穿越或误改确定性生成的索引文件，
 * 同时定义前端浏览词条、查看 Git Diff 及一键 Revert 回滚的数据结构。
 */
import { z } from 'zod';
import { CardCategorySchema, DateStringSchema } from './briefing.js';

/** 词条唯一短标识（仅允许小写字母、数字和连字符，例如 redis-lock） */
export const WikiSlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Invalid slug');
export type WikiSlug = z.infer<typeof WikiSlugSchema>;

/**
 * Wiki 内容页相对路径白名单校验。
 * 护栏：只允许读写 `<categorySlug>/<wikiSlug>.md` 两段式相对路径，
 * 其中首段 `<categorySlug>` 必须满足 CardCategorySchema（非保留字且为合法 kebab-case），
 * 自动拦截 ../ 路径穿越、多级嵌套目录以及由程序确定性生成的 index.md / log.md。
 */
export const WikiPathSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/,
    'Invalid wiki content path',
  )
  .refine((relPath) => {
    const categorySegment = relPath.split('/')[0] ?? '';
    return CardCategorySchema.safeParse(categorySegment).success;
  }, 'Invalid wiki category path segment');
export type WikiPath = z.infer<typeof WikiPathSchema>;

/**
 * 构建带当前已配置大目录白名单约束的动态路径校验器。
 * 供 WikiStore 与 WikiCompilerAgent 在运行时把允许读写的目录精确收敛到系统配置列表内。
 */
export function createWikiPathSchema(allowedSlugs: string[]) {
  const allowedSet = new Set(allowedSlugs);
  return WikiPathSchema.refine((relPath) => {
    const categorySegment = relPath.split('/')[0] ?? '';
    return allowedSet.has(categorySegment);
  }, 'Wiki path category is not configured');
}

/** 每篇 Wiki Markdown 顶部必须携带的标准 YAML Frontmatter（summary 用于确定性重建 index.md） */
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

/** 完整 Wiki 内容页结构（路径 + 解析后的 Frontmatter + Markdown 正文） */
export const WikiPageSchema = z.object({
  path: WikiPathSchema,
  frontmatter: WikiFrontmatterSchema,
  contentMd: z.string(),
});
export type WikiPage = z.infer<typeof WikiPageSchema>;

/** Wiki 全文检索命中结果（供 Compiler Agent 检索旧页和 Web 端搜索使用） */
export const WikiSearchHitSchema = z.object({
  path: WikiPathSchema,
  title: z.string(),
  category: CardCategorySchema,
  summary: z.string(),
  snippet: z.string(),
});
export type WikiSearchHit = z.infer<typeof WikiSearchHitSchema>;

/** 数据库记录的每次 Wiki 编译 Git 提交（与每日简报呈多对一关系，支持记录被哪次 revert 撤销） */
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

/** 单次提交中单个文件的 Git Diff 详情 */
export const WikiDiffFileSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  diff: z.string(),
});
export type WikiDiffFile = z.infer<typeof WikiDiffFileSchema>;

/** 前端查看某次 Wiki 编译改动时返回的完整 Diff 视图 */
export const WikiDiffResultSchema = z.object({
  commitHash: z.string(),
  summary: z.string(),
  files: z.array(WikiDiffFileSchema),
});
export type WikiDiffResult = z.infer<typeof WikiDiffResultSchema>;

/**
 * 一键 git revert 结果。
 * 若回滚成功，关联卡片会被重置回 pending（resetCardIds）以便重新修改编译；
 * 若因后续提交改过同一段落导致 Git 冲突，安全中止并返回 conflictFiles 列表。
 */
export const RevertResultSchema = z.object({
  reverted: z.boolean(),
  revertCommitHash: z.string().optional(),
  resetCardIds: z.array(z.string()),
  conflictFiles: z.array(z.string()).optional(),
  message: z.string().optional(),
});
export type RevertResult = z.infer<typeof RevertResultSchema>;
