/**
 * Phase 9：可审计、可回滚的偏好自进化分析器（Preference Evolution Agent）。
 * 从用户历史审阅的正负反馈（discarded 丢弃 vs compiled/approved 采纳）中归纳高置信度偏好规律：
 * 1. 正负对比防误杀（Contrastive Guardrail）：同时喂入丢弃样本与已入库正样本，严禁排除用户仍高频采纳的主题；
 * 2. 强证据锚定（Evidence Grounding）：每条候选规则必须绑定真实存在的历史卡片 ID，代码层剔除模型幻觉 ID 与零证据规则；
 * 3. 与手动规则严格去重分离：所有产出规则带 origin='auto_learned'，经用户确认采纳后写入版本化学习账本。
 */
import { z } from 'zod';
import {
  LearnedRuleConfidenceSchema,
  LearnedRuleKindSchema,
  type BriefingStyleConfig,
  type DraftCard,
  type EvolutionCandidateRule,
  type LearnedPreferenceRule,
  type LearnedRuleEvidence,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import {
  summarizeText,
  type TokenUsage,
  type TraceRecorder,
} from '../trace.js';

/** 用于反馈统计的轻量卡片摘要 */
export type FeedbackCardInput = Pick<
  DraftCard,
  'id' | 'category' | 'title' | 'summary' | 'tags' | 'reviewStatus' | 'userNote' | 'createdAt'
>;

/** 确定性反馈统计摘要（供反思模型与前端展示） */
export interface ReviewFeedbackSummary {
  totalReviewed: number;
  discardedCount: number;
  compiledCount: number;
  approvedCount: number;
  topDiscardedTags: Array<{ tag: string; discarded: number; kept: number }>;
  topKeptTags: Array<{ tag: string; kept: number; discarded: number }>;
  sampledDiscarded: FeedbackCardInput[];
  sampledKept: FeedbackCardInput[];
}

export interface RunPreferenceEvolutionOutput {
  summary: string;
  feedbackStats: ReviewFeedbackSummary;
  candidates: EvolutionCandidateRule[];
  usage: TokenUsage;
  modelId: string | null;
}

const EvolutionLlmOutputSchema = z.object({
  summary: z.string().default('已完成历史审阅反馈分析。'),
  candidates: z
    .array(
      z.object({
        kind: LearnedRuleKindSchema,
        value: z.string().trim().min(1).max(200),
        confidence: LearnedRuleConfidenceSchema.default('medium'),
        rationale: z.string().min(1),
        evidenceCardIds: z.array(z.string().min(1)).default([]),
        evidenceReasons: z.record(z.string(), z.string()).default({}),
      }),
    )
    .default([]),
});

/**
 * 确定性聚合历史草稿卡片的审阅正负反馈分布。
 */
export function summarizeReviewFeedback(
  cards: FeedbackCardInput[],
  maxSamplePerSide = 25,
): ReviewFeedbackSummary {
  const discarded: FeedbackCardInput[] = [];
  const kept: FeedbackCardInput[] = [];
  let compiledCount = 0;
  let approvedCount = 0;

  const tagCounts = new Map<string, { discarded: number; kept: number }>();
  const bumpTag = (rawTag: string, bucket: 'discarded' | 'kept') => {
    const tag = rawTag.trim().replace(/^#+/, '').toLowerCase();
    if (!tag) return;
    const entry = tagCounts.get(tag) ?? { discarded: 0, kept: 0 };
    entry[bucket] += 1;
    tagCounts.set(tag, entry);
  };

  const sorted = [...cards].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );

  for (const card of sorted) {
    if (card.reviewStatus === 'discarded') {
      discarded.push(card);
      for (const t of card.tags) bumpTag(t, 'discarded');
    } else if (
      card.reviewStatus === 'compiled' ||
      card.reviewStatus === 'approved'
    ) {
      kept.push(card);
      if (card.reviewStatus === 'compiled') compiledCount += 1;
      if (card.reviewStatus === 'approved') approvedCount += 1;
      for (const t of card.tags) bumpTag(t, 'kept');
    }
  }

  const allTagStats = [...tagCounts.entries()].map(([tag, c]) => ({
    tag,
    discarded: c.discarded,
    kept: c.kept,
  }));

  const topDiscardedTags = allTagStats
    .filter((t) => t.discarded > 0)
    .sort((a, b) => b.discarded - a.discarded || a.kept - b.kept)
    .slice(0, 10);

  const topKeptTags = allTagStats
    .filter((t) => t.kept > 0)
    .sort((a, b) => b.kept - a.kept || a.discarded - b.discarded)
    .slice(0, 10);

  return {
    totalReviewed: discarded.length + kept.length,
    discardedCount: discarded.length,
    compiledCount,
    approvedCount,
    topDiscardedTags,
    topKeptTags,
    sampledDiscarded: discarded.slice(0, maxSamplePerSide),
    sampledKept: kept.slice(0, maxSamplePerSide),
  };
}

/**
 * 执行一次审阅反馈反思，产出带强卡片证据且已去重的候选自进化规则。
 */
export async function runPreferenceEvolutionAnalysis(params: {
  cards: FeedbackCardInput[];
  briefingStyle: BriefingStyleConfig;
  existingLearnedRules: LearnedPreferenceRule[];
  gateway: LlmGateway;
  trace: TraceRecorder;
}): Promise<RunPreferenceEvolutionOutput> {
  const { cards, briefingStyle, existingLearnedRules, gateway, trace } = params;
  const startedAt = Date.now();
  const stats = summarizeReviewFeedback(cards);

  // 防过拟合护栏：至少需要 2 条被丢弃的审阅记录，避免凭单次偶然丢弃归纳出宽泛排除规则导致误杀
  if (stats.discardedCount < 2) {
    await trace.recordStep({
      stepName: 'preference_evolution.skip_insufficient_samples',
      toolName: 'summarizeReviewFeedback',
      inputSummary: summarizeText(
        `已审阅 ${stats.totalReviewed} 张（丢弃 ${stats.discardedCount} / 保留 ${stats.compiledCount + stats.approvedCount}）`,
      ),
      outputSummary: '丢弃样本少于 2 张，暂不归纳自进化规则以防误杀。',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });
    return {
      summary:
        '当前已丢弃的历史卡片不足 2 张，为防止过度拟合与误杀，请积累更多审阅反馈后再分析。',
      feedbackStats: stats,
      candidates: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      modelId: null,
    };
  }

  const cardById = new Map<string, FeedbackCardInput>();
  for (const c of [...stats.sampledDiscarded, ...stats.sampledKept]) {
    cardById.set(c.id, c);
  }

  const existingExcludedSet = new Set(
    [
      ...briefingStyle.excludedTopics,
      ...existingLearnedRules
        .filter((r) => r.kind === 'excluded_topic')
        .map((r) => r.value),
    ].map((s) => s.trim().toLowerCase()),
  );
  const existingCustomSet = new Set(
    [
      ...briefingStyle.customRules,
      ...existingLearnedRules
        .filter((r) => r.kind === 'custom_rule')
        .map((r) => r.value),
    ].map((s) => s.trim().toLowerCase()),
  );

  const systemPrompt = `你是 DevBrain 的个人偏好自进化分析 Agent。
你的任务是对比用户历史「反复丢弃（discarded）」与「确认保留（compiled/approved）」的卡片样本，极其克制地提炼 0~4 条高置信度候选规则。

【防误杀铁律（最高优先级）】
1. **绝不排除用户仍在积极入库的领域**：如果某个主题在「保留样本」里高频出现，说明用户只丢弃了其中写得差/太基础的个别卡片，此时应优先提出 kind="custom_rule"（写作/筛选标准优化），绝不要提出宽泛的 kind="excluded_topic"。
2. **窄而准的排除主题**：只有当某类主题在丢弃样本中重复出现（≥2 张）且几乎未在保留样本中出现时，才建议 kind="excluded_topic"，且表述必须具体明确（如「纯命令行参数速查」而非宽泛的「后端开发」）。
3. **强证据绑定**：每条候选规则的 evidenceCardIds 必须全部从下方提供的真实 cardId 中选取，严禁编造 ID。
4. **避免重复**：不要重复提出已经存在的手动规则或已学规则。
5. 宁缺毋滥：若没有清晰一致的模式，直接返回 candidates: []。`;

  const prompt = buildEvolutionPrompt(
    stats,
    briefingStyle,
    existingLearnedRules,
  );

  try {
    const { object, usage, modelId } = await gateway.generateStructured({
      role: 'smart',
      system: systemPrompt,
      prompt,
      schema: EvolutionLlmOutputSchema,
      schemaName: 'PreferenceEvolutionCandidates',
    });

    const verified: EvolutionCandidateRule[] = [];
    const seenValues = new Set<string>();

    for (const raw of object.candidates) {
      const value = raw.value.trim();
      const normKey = `${raw.kind}::${value.toLowerCase()}`;
      if (!value || seenValues.has(normKey)) continue;

      if (
        raw.kind === 'excluded_topic' &&
        existingExcludedSet.has(value.toLowerCase())
      ) {
        continue;
      }
      if (
        raw.kind === 'custom_rule' &&
        existingCustomSet.has(value.toLowerCase())
      ) {
        continue;
      }

      // 强证据锚定护栏（Evidence Grounding）：
      // 1) 用真实卡片映射表 cardById 过滤掉大模型可能编造的 cardId；
      // 2) 若过滤后剩余 0 张真实证据卡片，直接丢弃该候选规则，确保每一条自进化规则都可溯源。
      const evidence: LearnedRuleEvidence[] = [];
      const seenCardIds = new Set<string>();
      for (const cid of raw.evidenceCardIds) {
        if (seenCardIds.has(cid)) continue;
        const card = cardById.get(cid);
        if (!card) continue;
        seenCardIds.add(cid);
        evidence.push({
          cardId: card.id,
          cardTitle: card.title,
          category: card.category,
          reviewStatus: card.reviewStatus,
          reason:
            raw.evidenceReasons[cid]?.trim() ||
            (card.reviewStatus === 'discarded'
              ? '用户审阅时丢弃了该类卡片'
              : '作为对照参考样本'),
        });
      }

      if (evidence.length === 0) continue;

      seenValues.add(normKey);
      verified.push({
        kind: raw.kind,
        value,
        confidence: raw.confidence,
        rationale: raw.rationale.trim(),
        evidence,
      });
    }

    await trace.recordStep({
      stepName: 'preference_evolution.analyze',
      toolName: modelId,
      inputSummary: summarizeText(
        `分析 ${stats.sampledDiscarded.length} 张丢弃样本 + ${stats.sampledKept.length} 张保留样本`,
      ),
      outputSummary: summarizeText(
        `产出 ${verified.length} 条带证据候选规则: ${verified.map((c) => `[${c.kind}] ${c.value}`).join(' / ') || '无'}`,
      ),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });

    return {
      summary:
        object.summary.trim() ||
        `已分析 ${stats.totalReviewed} 条历史审阅反馈，提炼出 ${verified.length} 条候选偏好规则。`,
      feedbackStats: stats,
      candidates: verified,
      usage,
      modelId,
    };
  } catch (error) {
    await trace.recordStep({
      stepName: 'preference_evolution.analyze',
      toolName: null,
      inputSummary: summarizeText(`分析 ${stats.totalReviewed} 条审阅反馈`),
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

function buildEvolutionPrompt(
  stats: ReviewFeedbackSummary,
  style: BriefingStyleConfig,
  existingLearnedRules: LearnedPreferenceRule[],
): string {
  const formatCardLine = (c: FeedbackCardInput) =>
    `- [cardId=${c.id}] (${c.category} | ${c.reviewStatus} | tags: ${c.tags.join(', ') || '无'}) ${c.title} — ${c.summary}${c.userNote ? `（备注：${c.userNote}）` : ''}`;

  const existingExcluded = [
    ...style.excludedTopics.map((t) => `[手动] ${t}`),
    ...existingLearnedRules
      .filter((r) => r.kind === 'excluded_topic')
      .map((r) => `[自进化${r.enabled ? '' : '·已停用'}] ${r.value}`),
  ];
  const existingCustom = [
    ...style.customRules.map((t) => `[手动] ${t}`),
    ...existingLearnedRules
      .filter((r) => r.kind === 'custom_rule')
      .map((r) => `[自进化${r.enabled ? '' : '·已停用'}] ${r.value}`),
  ];

  return [
    `统计概览：共已审阅 ${stats.totalReviewed} 张（丢弃 ${stats.discardedCount} 张，已入库 ${stats.compiledCount} 张，待编译 ${stats.approvedCount} 张）。`,
    `高频被丢弃标签：${stats.topDiscardedTags.map((t) => `${t.tag}(丢${t.discarded}/留${t.kept})`).join('、') || '无'}`,
    `高频保留标签（防误杀保护）：${stats.topKeptTags.map((t) => `${t.tag}(留${t.kept}/丢${t.discarded})`).join('、') || '无'}`,
    '',
    '### 已有排除主题（请勿重复提出）',
    existingExcluded.length > 0 ? existingExcluded.join('\n') : '（无）',
    '',
    '### 已有写作偏好规则（请勿重复提出）',
    existingCustom.length > 0 ? existingCustom.join('\n') : '（无）',
    '',
    `### 负样本：近期被丢弃卡片（共 ${stats.sampledDiscarded.length} 条）`,
    stats.sampledDiscarded.map(formatCardLine).join('\n'),
    '',
    `### 正样本：近期保留/已入库卡片（共 ${stats.sampledKept.length} 条，严禁误杀这些方向）`,
    stats.sampledKept.length > 0
      ? stats.sampledKept.map(formatCardLine).join('\n')
      : '（暂无保留样本）',
  ].join('\n');
}
