/**
 * 单卡指令重写与轻量「调教小助手」契约（Phase 6B Proposal 模式）。
 * 护栏：
 * - 独立于 settings.ts / briefing.ts，避免 Schema 模块间循环引用；
 * - 调教助手绝不静默修改系统配置或原卡片，只产出重写预览与规则变更提案列表（StyleTuningProposal[]）；
 * - 规则合并逻辑 applyStyleTuningProposals 保持纯函数与幂等去重，同时校验目标目录是否存在。
 */
import { z } from 'zod';
import { CardCategorySchema } from './briefing.js';
import {
  BriefingDetailLevelSchema,
  BriefingToneSchema,
  type AppSettings,
} from './settings.js';

/** POST /api/cards/:id/rewrite 请求体 */
export const CardRewriteRequestSchema = z.object({
  instruction: z.string().trim().min(1).max(600),
  includeStyleProposals: z.boolean().default(true),
});
export type CardRewriteRequest = z.infer<typeof CardRewriteRequestSchema>;

/** AI 重写后的单卡草稿预览（应用前不会覆盖数据库原卡片） */
export const RewrittenCardDraftSchema = z.object({
  category: CardCategorySchema,
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  contentMd: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).default([]),
  redactionWarnings: z.array(z.string().trim().min(1)).default([]),
});
export type RewrittenCardDraft = z.infer<typeof RewrittenCardDraftSchema>;

/** 面向用户的可读规则变更提案（必须经人工勾选确认才写入 AppSettings） */
export const StyleTuningProposalSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('add_custom_rule'),
    rule: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(300),
  }),
  z.object({
    kind: z.literal('set_detail_level'),
    detailLevel: BriefingDetailLevelSchema,
    reason: z.string().trim().min(1).max(300),
  }),
  z.object({
    kind: z.literal('set_tone'),
    tone: BriefingToneSchema,
    reason: z.string().trim().min(1).max(300),
  }),
  z.object({
    kind: z.literal('update_category_description'),
    categorySlug: CardCategorySchema,
    newDescription: z.string().trim().min(1).max(400),
    reason: z.string().trim().min(1).max(300),
  }),
  z.object({
    kind: z.literal('update_category_template'),
    categorySlug: CardCategorySchema,
    newTemplateHint: z.string().trim().min(1).max(600),
    reason: z.string().trim().min(1).max(300),
  }),
]);
export type StyleTuningProposal = z.infer<typeof StyleTuningProposalSchema>;

/** POST /api/cards/:id/rewrite 响应体 */
export const CardRewriteResponseSchema = z.object({
  cardId: z.string().min(1),
  rewritten: RewrittenCardDraftSchema,
  assistantNote: z.string().trim().min(1),
  proposals: z.array(StyleTuningProposalSchema).max(3).default([]),
  usage: z.object({
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
  }),
});
export type CardRewriteResponse = z.infer<typeof CardRewriteResponseSchema>;

/**
 * 纯函数：将用户勾选采纳的调教提案不可变地合并到系统设置对象中。
 * - add_custom_rule 会做空白归一化与去重，超过 20 条上限时不越界追加；
 * - update_category_description / update_category_template 仅对已存在的目录生效，忽略未知 slug。
 */
export function applyStyleTuningProposals(
  settings: AppSettings,
  proposals: StyleTuningProposal[],
): AppSettings {
  let categories = settings.categories.map((cat) => ({ ...cat }));
  let detailLevel = settings.briefingStyle.detailLevel;
  let tone = settings.briefingStyle.tone;
  const customRules = [...settings.briefingStyle.customRules];

  for (const proposal of proposals) {
    switch (proposal.kind) {
      case 'add_custom_rule': {
        const normalized = proposal.rule.trim();
        if (
          normalized &&
          !customRules.includes(normalized) &&
          customRules.length < 20
        ) {
          customRules.push(normalized);
        }
        break;
      }
      case 'set_detail_level': {
        detailLevel = proposal.detailLevel;
        break;
      }
      case 'set_tone': {
        tone = proposal.tone;
        break;
      }
      case 'update_category_description': {
        categories = categories.map((cat) =>
          cat.slug === proposal.categorySlug
            ? { ...cat, description: proposal.newDescription.trim() }
            : cat,
        );
        break;
      }
      case 'update_category_template': {
        categories = categories.map((cat) =>
          cat.slug === proposal.categorySlug
            ? { ...cat, templateHint: proposal.newTemplateHint.trim() }
            : cat,
        );
        break;
      }
    }
  }

  return {
    ...settings,
    categories,
    briefingStyle: {
      detailLevel,
      tone,
      customRules,
      excludedTopics: [...(settings.briefingStyle.excludedTopics ?? [])],
    },
  };
}
