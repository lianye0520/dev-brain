/**
 * 单卡指令重写与轻量「调教小助手」引擎（Proposal 模式）。
 * 核心职责：
 * 1. 根据用户对某张待审卡片的即时指令，用 SMART_MODEL 生成重写预览与调教说明；
 * 2. 若用户反馈体现了可长期复用的风格偏好或目录边界调整，同步提炼出 1~3 条规则变更提案（StyleTuningProposal）；
 * 3. 结构化输出刻意采用扁平对象 Schema，规避部分 OpenAI-Compatible 模型对 anyOf / discriminatedUnion 的兼容陷阱，
 *    并在本地做严格清洗、目录校验与无变动过滤后返回给用户逐条确认。
 */
import { z } from 'zod';
import {
  BriefingDetailLevelSchema,
  BriefingToneSchema,
  CardCategorySchema,
  DEFAULT_BRIEFING_STYLE,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  StyleTuningProposalSchema,
  type BriefingStyleConfig,
  type CardRewriteResponse,
  type DraftCard,
  type KnowledgeCategoryConfig,
  type StyleTuningProposal,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { formatBriefingStylePrompt } from './abstractor.js';

const PROPOSAL_KIND_VALUES = [
  'add_custom_rule',
  'set_detail_level',
  'set_tone',
  'update_category_description',
  'update_category_template',
] as const;

/** 扁平化的单条提案结构，便于各类 OpenAI-Compatible 网关稳定产出 JSON */
const FlatProposalSchema = z.object({
  kind: z.enum(PROPOSAL_KIND_VALUES),
  reason: z.string().default(''),
  rule: z.string().nullish(),
  detailLevel: BriefingDetailLevelSchema.nullish(),
  tone: BriefingToneSchema.nullish(),
  categorySlug: z.string().nullish(),
  newDescription: z.string().nullish(),
  newTemplateHint: z.string().nullish(),
});

function createAllowedCategorySchema(allowedSlugs: string[]) {
  if (allowedSlugs.length === 0) {
    return CardCategorySchema;
  }
  return z.enum(allowedSlugs as [string, ...string[]]);
}

function createCardTunerOutputSchema(allowedSlugs: string[]) {
  const categoryEnum = createAllowedCategorySchema(allowedSlugs);
  return z.object({
    rewritten: z.object({
      category: categoryEnum.describe(
        `重写后的目标目录 slug，只能从 [${allowedSlugs.join(', ')}] 中选择`,
      ),
      title: z.string().min(1).describe('重写后的中文卡片标题'),
      summary: z.string().min(1).describe('1~2 句话讲清核心结论'),
      contentMd: z.string().min(1).describe('重写后的 Markdown 正文'),
      tags: z.array(z.string()).default([]).describe('技术标签列表'),
      redactionWarnings: z
        .array(z.string())
        .default([])
        .describe('若仍存在可疑内部标识则给出提醒，无则空数组'),
    }),
    assistantNote: z
      .string()
      .default('已按你的要求完成卡片重写。')
      .describe('面向用户的简短说明，概括本次改写思路与规则建议'),
    proposals: z
      .array(FlatProposalSchema)
      .default([])
      .describe('最多 3 条可长期采纳的配置改进提案，纯一次性改写则返回空数组'),
  });
}

function buildCardTunerSystemPrompt(params: {
  categories: KnowledgeCategoryConfig[];
  briefingStyle: BriefingStyleConfig;
  includeStyleProposals: boolean;
}): string {
  const { categories, briefingStyle, includeStyleProposals } = params;
  const categorySpecs = categories
    .map((cat) => {
      const tmpl = cat.templateHint?.trim() || '（未设置专属模板）';
      const statusTag = cat.archived ? ' [已归档，仅原卡所在目录可保留]' : '';
      return `- slug="${cat.slug}"（${cat.name}${statusTag}）：${cat.description}\n  模板参考：${tmpl.replace(/\n+/g, ' / ')}`;
    })
    .join('\n');

  const proposalGuide = includeStyleProposals
    ? `【何时生成长期规则提案（proposals）】
- 仅当用户的指令流露出“希望以后简报都这样写”或“某个目录以后怎么分类/排版”的跨天复用诉求时，提炼 1~3 条最精准的提案；
- 如果只是针对这一张卡片的一次性增删（如“把这句删掉”、“补一个刚才命令的例子”），proposals 必须返回空数组 []；
- 提案类型与必填字段说明：
  1. kind="add_custom_rule"：填写 rule（简洁明确的长期写作规则，200 字内）与 reason；
  2. kind="set_detail_level"：填写 detailLevel（concise | balanced | detailed）与 reason；
  3. kind="set_tone"：填写 tone（pragmatic | resume | study）与 reason；
  4. kind="update_category_description"：填写 categorySlug（必须是现有目录 slug）、newDescription（更新后的完整分类说明，400 字内）与 reason；
  5. kind="update_category_template"：填写 categorySlug（必须是现有目录 slug）、newTemplateHint（Markdown 二级标题骨架）与 reason。`
    : '【规则提案开关】本次仅需重写当前卡片，proposals 必须返回空数组 []。';

  return `你是 DevBrain 的简报精修与写作偏好调教助手。
你需要根据用户的自然语言反馈，重写当前草稿卡片，并在确有必要时提出透明、可由用户决定是否采纳的规则改进提案。

【脱敏与事实铁律（最高优先级）】
1. 绝不允许在重写结果中添加真实业务源码、内部表名/字段名、内网地址或公司内部代号；如输入中疑似残留敏感词，须保留或补充到 redactionWarnings。
2. 不可捏造输入卡片与 userNote 中不存在的性能数字或事实结论；若用户要求补充某类视角但原文无该数据，请保留通用表达或在 assistantNote 中如实提醒。

【当前知识目录列表】
${categorySpecs}

【当前简报写作偏好】
${formatBriefingStylePrompt(briefingStyle)}

${proposalGuide}

全部输出使用清晰自然的中文。`;
}

/**
 * 执行单卡指令重写并生成规则变更提案预览（不落库、不改动原卡或系统设置）。
 */
export async function rewriteCardAndProposeRules(params: {
  card: Pick<
    DraftCard,
    | 'id'
    | 'category'
    | 'title'
    | 'summary'
    | 'contentMd'
    | 'tags'
    | 'userNote'
    | 'redactionWarnings'
  >;
  instruction: string;
  categories?: KnowledgeCategoryConfig[];
  briefingStyle?: BriefingStyleConfig;
  includeStyleProposals?: boolean;
  gateway: LlmGateway;
}): Promise<CardRewriteResponse> {
  const { card, instruction, gateway } = params;
  const includeStyleProposals = params.includeStyleProposals ?? true;
  const allCategories =
    params.categories && params.categories.length > 0
      ? params.categories
      : DEFAULT_KNOWLEDGE_CATEGORIES;
  const effectiveStyle = params.briefingStyle ?? DEFAULT_BRIEFING_STYLE;

  const activeCategories = allCategories.filter((c) => !c.archived);
  const availableCategories =
    activeCategories.length > 0 ? activeCategories : allCategories;

  // 允许模型选择所有活跃目录；若当前卡片位于已归档目录，也放行自身 slug 以防重写触发枚举校验失败
  const allowedSlugSet = new Set(availableCategories.map((c) => c.slug));
  const currentCategoryConfig = allCategories.find(
    (c) => c.slug === card.category,
  );
  if (currentCategoryConfig) {
    allowedSlugSet.add(currentCategoryConfig.slug);
  }
  const allowedSlugs = [...allowedSlugSet];

  const promptCategories = allCategories.filter((c) =>
    allowedSlugSet.has(c.slug),
  );

  const prompt = [
    `【当前待改写卡片】`,
    `- 当前目录: ${card.category}`,
    `- 标题: ${card.title}`,
    `- 一句话摘要: ${card.summary}`,
    `- 标签: ${card.tags.length > 0 ? card.tags.join(', ') : '无'}`,
    `- 用户补充备注(userNote): ${card.userNote ?? '无'}`,
    `- 已有敏感词提醒: ${card.redactionWarnings.length > 0 ? card.redactionWarnings.join('、') : '无'}`,
    `- Markdown 正文:\n${card.contentMd}`,
    '',
    `【用户本次指令 / 反馈】`,
    instruction.trim(),
  ].join('\n');

  const { object, usage } = await gateway.generateStructured({
    role: 'smart',
    system: buildCardTunerSystemPrompt({
      categories: promptCategories,
      briefingStyle: effectiveStyle,
      includeStyleProposals,
    }),
    prompt,
    schema: createCardTunerOutputSchema(allowedSlugs),
    schemaName: 'CardRewriteAndTuning',
  });

  const normalizedProposals = includeStyleProposals
    ? normalizeProposals(object.proposals, allCategories, effectiveStyle)
    : [];

  return {
    cardId: card.id,
    rewritten: {
      category: object.rewritten.category,
      title: object.rewritten.title.trim() || card.title,
      summary: object.rewritten.summary.trim() || card.summary,
      contentMd: object.rewritten.contentMd.trim() || card.contentMd,
      tags: object.rewritten.tags.map((t) => t.trim()).filter(Boolean),
      redactionWarnings: object.rewritten.redactionWarnings
        .map((w) => w.trim())
        .filter(Boolean),
    },
    assistantNote:
      object.assistantNote.trim() || '已按你的指令生成卡片重写预览。',
    proposals: normalizedProposals,
    usage,
  };
}

/**
 * 将模型返回的扁平提案清洗校验为严格 StyleTuningProposal[]：
 * - 过滤掉缺少必要字段、指向未知目录或与当前配置无差异的无效提案；
 * - 最多保留 3 条，避免一次弹出过多变更决策干扰用户。
 */
function normalizeProposals(
  rawProposals: z.infer<typeof FlatProposalSchema>[],
  categories: KnowledgeCategoryConfig[],
  currentStyle: BriefingStyleConfig,
): StyleTuningProposal[] {
  const categoryMap = new Map(categories.map((c) => [c.slug, c]));
  const result: StyleTuningProposal[] = [];

  for (const item of rawProposals) {
    if (result.length >= 3) break;
    const reason = item.reason.trim() || '根据你的反馈提炼的风格优化建议';

    let candidate: StyleTuningProposal | null = null;

    if (item.kind === 'add_custom_rule') {
      const rule = item.rule?.trim();
      if (rule && !currentStyle.customRules.includes(rule)) {
        candidate = { kind: 'add_custom_rule', rule, reason };
      }
    } else if (item.kind === 'set_detail_level') {
      if (
        item.detailLevel &&
        item.detailLevel !== currentStyle.detailLevel
      ) {
        candidate = {
          kind: 'set_detail_level',
          detailLevel: item.detailLevel,
          reason,
        };
      }
    } else if (item.kind === 'set_tone') {
      if (item.tone && item.tone !== currentStyle.tone) {
        candidate = { kind: 'set_tone', tone: item.tone, reason };
      }
    } else if (item.kind === 'update_category_description') {
      const slug = item.categorySlug?.trim();
      const desc = item.newDescription?.trim();
      const target = slug ? categoryMap.get(slug) : undefined;
      if (slug && target && desc && desc !== target.description) {
        candidate = {
          kind: 'update_category_description',
          categorySlug: slug,
          newDescription: desc,
          reason,
        };
      }
    } else if (item.kind === 'update_category_template') {
      const slug = item.categorySlug?.trim();
      const tmpl = item.newTemplateHint?.trim();
      const target = slug ? categoryMap.get(slug) : undefined;
      if (slug && target && tmpl && tmpl !== target.templateHint) {
        candidate = {
          kind: 'update_category_template',
          categorySlug: slug,
          newTemplateHint: tmpl,
          reason,
        };
      }
    }

    if (candidate) {
      const checked = StyleTuningProposalSchema.safeParse(candidate);
      if (checked.success) {
        result.push(checked.data);
      }
    }
  }

  return result;
}
