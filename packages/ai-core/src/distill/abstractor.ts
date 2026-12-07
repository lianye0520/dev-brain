/**
 * 语义脱敏与待审卡片提炼阶段（Distillation Step 3，使用强推理 SMART_MODEL）。
 * 负责把降噪后留下的高价值亮点去重合并，剥离具体公司源码、内部表名与业务细节，
 * 抽象为结构清晰的 DraftCard 候选卡片（career 履历模板 / knowledge 知识模板），
 * 并附带模型自检的可疑敏感词提醒（redactionWarnings）供人工把关。
 */
import { z } from 'zod';
import {
  CardCategorySchema,
  type CardCategory,
  type SourceRef,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import type { ValuableHighlight } from './triage.js';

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
        category: CardCategorySchema.describe('卡片分类：career 或 knowledge'),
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

const ABSTRACT_SYSTEM_PROMPT = `你是 DevBrain 的个人工程资产提炼专家。
请将以下经过初步降噪的技术亮点合并去重，提炼为结构化、安全、可长期复用或写入简历的草稿卡片。

【脱敏与抽象铁律（必须严格遵守）】
1. 绝不允许输出任何具体业务源码片段、内部数据库表名/字段名、内网域名或公司内部项目代号；必须抽象成通用的技术模块名与工程场景（例如用“订单履约模块”“核心状态表”替代真实名字）。
2. 如发现输入中仍疑似残留公司内部代号、客户名或敏感标识，除了在正文中替换抽象外，务必把可疑词条填入该卡片的 redactionWarnings 数组提醒用户人工复核。

【卡片结构规范】
- category = "career"（实战难题/架构拆解/履历素材）：contentMd 必须包含二级标题：
  ## 背景与难题
  ## 方案与技术权衡
  ## 结果与收获
- category = "knowledge"（通用方案/踩坑复盘/学习知识点）：contentMd 必须包含二级标题：
  ## 核心概念
  ## 关键细节与坑点
  ## 应用场景

【其他要求】
- summary 用 1~2 句话讲清核心结论，适合手机端快速扫读；
- sourceSegmentIds 请填写支撑该卡片的来源 segmentId（从输入中选取）；
- overview 用简短几句话总结今日工程实践与学习全貌；
- 全部使用自然专业的中文输出。`;

/**
 * 调用 SMART_MODEL 将高价值亮点提炼为待审卡片与今日概览。
 */
export async function runAbstractor(params: {
  briefingDate: string;
  highlights: HighlightWithProvenance[];
  segmentLookup: Map<string, SourceRef>;
  gateway: LlmGateway;
  trace: TraceRecorder;
}): Promise<{
  overview: string;
  cards: DraftCardCandidate[];
  usage: TokenUsage;
  modelId: string;
}> {
  const { briefingDate, highlights, segmentLookup, gateway, trace } = params;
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
      system: ABSTRACT_SYSTEM_PROMPT,
      prompt,
      schema: AbstractResultSchema,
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
