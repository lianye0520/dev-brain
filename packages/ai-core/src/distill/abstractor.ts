/**
 * 语义脱敏与待审卡片提炼阶段（Distillation Step 3，使用强推理 SMART_MODEL）。
 * 负责把降噪后留下的高价值亮点去重合并，剥离具体公司源码、内部表名与业务细节，
 * 抽象为结构清晰的 DraftCard 候选卡片（career 履历模板 / knowledge 知识模板），
 * 并附带模型自检的可疑敏感词提醒（redactionWarnings）供人工把关。
 */
import { z } from 'zod';
import {
  CardCategorySchema,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type CardCategory,
  type KnowledgeCategoryConfig,
  type SourceRef,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import type { ValuableHighlight } from './triage.js';

const FALLBACK_TEMPLATE_HINT =
  '## 核心背景与问题\n\n## 关键方案与细节\n\n## 总结与适用场景';

function resolveActiveCategories(
  categories?: KnowledgeCategoryConfig[],
): KnowledgeCategoryConfig[] {
  const active = (categories ?? DEFAULT_KNOWLEDGE_CATEGORIES).filter(
    (c) => !c.archived,
  );
  return active.length > 0
    ? active
    : DEFAULT_KNOWLEDGE_CATEGORIES.filter((c) => !c.archived);
}

function createAllowedSlugSchema(allowedSlugs: string[]) {
  if (allowedSlugs.length === 0) {
    return CardCategorySchema;
  }
  return z.enum(allowedSlugs as [string, ...string[]]);
}

/** 带溯源信息的亮点输入 */
export interface HighlightWithProvenance {
  highlight: ValuableHighlight;
  sourceSegmentIds: string[];
  sourceRefs: SourceRef[];
}

/** 提炼完成后交给服务端入库的草稿卡片结构 */
export interface DraftCardCandidate {
  category: CardCategory;
  title: string;
  summary: string;
  contentMd: string;
  tags: string[];
  sourceRefs: SourceRef[];
  redactionWarnings: string[];
}

/**
 * 抽象阶段大模型结构化输出契约。
 * 工程护栏：tags、sourceSegmentIds、redactionWarnings 及 overview/cards 均设默认值，
 * 防止非 strict JSON 模式下大模型省略空数组或概览字段时整批蒸馏回滚失败。
 */
export const AbstractResultSchema = z.object({
  overview: z.string().default('').describe('今日工程实践与学习全貌概览'),
  cards: z
    .array(
      z.object({
        category: CardCategorySchema.describe('卡片所属目录 slug'),
        title: z.string().min(1).describe('简明有辨识度的中文卡片标题'),
        summary: z.string().min(1).describe('1~2 句话讲清核心结论，便于手机扫读'),
        contentMd: z.string().min(1).describe('符合对应分类二级标题规范的 Markdown 正文'),
        tags: z.array(z.string()).default([]).describe('技术标签列表'),
        sourceSegmentIds: z
          .array(z.string())
          .default([])
          .describe('支撑该卡片的来源 segmentId 列表'),
        redactionWarnings: z
          .array(z.string())
          .default([])
          .describe('模型自检出的疑似敏感词提醒，无则留空数组'),
      }),
    )
    .default([]),
});
export type AbstractResult = z.infer<typeof AbstractResultSchema>;

/**
 * 按当前有效大目录构造动态抽象契约，强制模型从活跃目录 slug 列表里选值。
 */
export function createAbstractResultSchema(allowedSlugs: string[]) {
  const slugEnum = createAllowedSlugSchema(allowedSlugs);
  return z.object({
    overview: z.string().default('').describe('今日工程实践与学习全貌概览'),
    cards: z
      .array(
        z.object({
          category: slugEnum.describe(
            `卡片所属目录 slug，只能从 [${allowedSlugs.join(', ')}] 中选择`,
          ),
          title: z.string().min(1).describe('简明有辨识度的中文卡片标题'),
          summary: z
            .string()
            .min(1)
            .describe('1~2 句话讲清核心结论，便于手机扫读'),
          contentMd: z
            .string()
            .min(1)
            .describe('符合对应目录结构模板规范的 Markdown 正文'),
          tags: z.array(z.string()).default([]).describe('技术标签列表'),
          sourceSegmentIds: z
            .array(z.string())
            .default([])
            .describe('支撑该卡片的来源 segmentId 列表'),
          redactionWarnings: z
            .array(z.string())
            .default([])
            .describe('模型自检出的疑似敏感词提醒，无则留空数组'),
        }),
      )
      .default([]),
  });
}

/**
 * 基于用户自定义知识大目录与结构模板动态构建抽象阶段系统提示词。
 */
export function buildAbstractSystemPrompt(
  categories: KnowledgeCategoryConfig[],
): string {
  const active = resolveActiveCategories(categories);
  const categorySpecs = active
    .map((cat) => {
      const tmpl = cat.templateHint?.trim() || FALLBACK_TEMPLATE_HINT;
      const indentedTmpl = tmpl
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n');
      return `- category = "${cat.slug}"（${cat.name}）：${cat.description}\n  正文推荐结构：\n${indentedTmpl}`;
    })
    .join('\n\n');

  return `你是 DevBrain 的个人工程资产提炼专家。
请将以下经过初步降噪的技术亮点合并去重，提炼为结构化、安全、可长期复用或写入简历的草稿卡片。

【脱敏与抽象铁律（必须严格遵守）】
1. 绝不允许输出任何具体业务源码片段、内部数据库表名/字段名、内网域名或公司内部项目代号；必须抽象成通用的技术模块名与工程场景（例如用“订单履约模块”“核心状态表”替代真实名字）。
2. 如发现输入中仍疑似残留公司内部代号、客户名或敏感标识，除了在正文中替换抽象外，务必把可疑词条填入该卡片的 redactionWarnings 数组提醒用户人工复核。

【目录分类与正文结构规范】
请严格从以下活跃大目录中选择最匹配的 category，并按照对应目录下的推荐结构组织 contentMd：

${categorySpecs}

【其他要求】
- summary 用 1~2 句话讲清核心结论，适合手机端快速扫读；
- sourceSegmentIds 请填写支撑该卡片的来源 segmentId（从输入中选取）；
- overview 用简短几句话总结今日工程实践与学习全貌；
- 全部使用自然专业的中文输出。`;
}

/**
 * 调用 SMART_MODEL 将高价值亮点提炼为待审卡片与今日概览。
 */
export async function runAbstractor(params: {
  briefingDate: string;
  highlights: HighlightWithProvenance[];
  segmentLookup: Map<string, SourceRef>;
  categories?: KnowledgeCategoryConfig[];
  gateway: LlmGateway;
  trace: TraceRecorder;
}): Promise<{
  overview: string;
  cards: DraftCardCandidate[];
  usage: TokenUsage;
  modelId: string;
}> {
  const { briefingDate, highlights, segmentLookup, gateway, trace } = params;
  const activeCategories = resolveActiveCategories(params.categories);
  const allowedSlugs = activeCategories.map((c) => c.slug);
  const startedAt = Date.now();

  const serializedHighlights = highlights
    .map((item, idx) => {
      return [
        `### 亮点 ${idx + 1}: ${item.highlight.topic}`,
        `- 建议分类: ${item.highlight.categoryHint}`,
        `- 来源 segmentIds: ${item.sourceSegmentIds.join(', ')}`,
        `- 关键要点: ${item.highlight.keyPoints.join('；')}`,
        `- 事实依据: ${item.highlight.evidenceSummary}`,
      ].join('\n');
    })
    .join('\n\n');

  const prompt = `简报日期: ${briefingDate}\n\n待合并提炼的高价值亮点共 ${highlights.length} 条：\n\n${serializedHighlights}`;

  const allFallbackRefs = deduplicateRefs(
    highlights.flatMap((h) => h.sourceRefs),
  );

  try {
    const { object, usage, modelId } = await gateway.generateStructured({
      role: 'smart',
      system: buildAbstractSystemPrompt(activeCategories),
      prompt,
      schema: createAbstractResultSchema(allowedSlugs),
      schemaName: 'DailyBriefingDrafts',
    });

    const cards: DraftCardCandidate[] = object.cards.map((rawCard) => {
      // 把模型返回的 segmentId 映射回真实的 SourceRef；若模型漏填则安全降级为本批引用集合
      const matchedRefs = deduplicateRefs(
        rawCard.sourceSegmentIds
          .map((id) => segmentLookup.get(id))
          .filter((ref): ref is SourceRef => Boolean(ref)),
      );

      return {
        category: rawCard.category,
        title: rawCard.title.trim(),
        summary: rawCard.summary.trim(),
        contentMd: rawCard.contentMd.trim(),
        tags: rawCard.tags.map((t) => t.trim()).filter(Boolean),
        sourceRefs: matchedRefs.length > 0 ? matchedRefs : allFallbackRefs,
        redactionWarnings: rawCard.redactionWarnings
          .map((w) => w.trim())
          .filter(Boolean),
      };
    });

    await trace.recordStep({
      stepName: 'distill.abstract',
      toolName: modelId,
      inputSummary: summarizeText(
        `${highlights.length} highlights for ${briefingDate}`,
      ),
      outputSummary: summarizeText(
        `生成 ${cards.length} 张草稿卡片: ${cards.map((c) => c.title).join(' / ')}`,
      ),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });

    const resolvedOverview =
      object.overview.trim() || '今日已完成会话整理与工程资产提炼。';

    return {
      overview: resolvedOverview,
      cards,
      usage,
      modelId,
    };
  } catch (error) {
    await trace.recordStep({
      stepName: 'distill.abstract',
      toolName: null,
      inputSummary: summarizeText(`${highlights.length} highlights`),
      outputSummary: summarizeText(
        error instanceof Error ? error.message : String(error),
      ),
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - startedAt,
      status: 'failed',
    });
    throw error;
  }
}

function deduplicateRefs(refs: SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const ref of refs) {
    if (!seen.has(ref.segmentId)) {
      seen.add(ref.segmentId);
      out.push(ref);
    }
  }
  return out;
}
