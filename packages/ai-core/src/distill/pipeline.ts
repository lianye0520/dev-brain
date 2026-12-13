/**
 * 后台确定性四阶段蒸馏流水线（DistillationPipeline）。
 * 显式编排：切片（Chunk）-> 降噪与滚动摘要（Triage）-> 脱敏卡片提炼（Abstract）-> 返回待入库结果。
 * 全程采用显式步骤状态机而非黑盒框架，确保每一步均可独立观测、失败安全重试且不会跳过脱敏逻辑。
 */
import {
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type BriefingStyleConfig,
  type KnowledgeCategoryConfig,
  type SessionSource,
  type SourceRef,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import {
  runAbstractor,
  type DraftCardCandidate,
  type HighlightWithProvenance,
} from './abstractor.js';
import { chunkSessionSegments, type DistillSegmentInput } from './chunker.js';
import { runChunkTriage } from './triage.js';

/** 跨批次会话的滚动摘要状态 */
export interface SessionSummaryUpdate {
  source: SessionSource;
  externalSessionId: string;
  rollingSummary: string;
  lastSeq: number;
}

/** 蒸馏流水线输出给服务端编排器的完整结果 */
export interface DistillationRunResult {
  overview: string;
  cards: DraftCardCandidate[];
  updatedSessionSummaries: SessionSummaryUpdate[];
  processedSegmentIds: string[];
  totalUsage: TokenUsage;
}

/**
 * 显式四阶段蒸馏流水线。
 */
export class DistillationPipeline {
  constructor(
    private readonly gateway: LlmGateway,
    private readonly maxChunkTokens = 6000,
  ) {}

  /**
   * 对一批未蒸馏的增量段执行端到端蒸馏。
   * - 若全部切片均被降噪判定为无价值噪音，会主动跳过昂贵的 SMART_MODEL 抽象调用以节省成本；
   * - 返回 updatedSessionSummaries 供服务端回写 session_contexts 表。
   */
  async run(params: {
    briefingDate: string;
    segments: DistillSegmentInput[];
    existingSummaries?: Map<string, string>;
    categories?: KnowledgeCategoryConfig[];
    briefingStyle?: BriefingStyleConfig;
    autoLearnedExcludedTopics?: string[];
    autoLearnedCustomRules?: string[];
    trace: TraceRecorder;
  }): Promise<DistillationRunResult> {
    const { briefingDate, segments, trace } = params;
    const configuredCategories =
      params.categories && params.categories.some((c) => !c.archived)
        ? params.categories
        : DEFAULT_KNOWLEDGE_CATEGORIES;
    const processedSegmentIds = segments.map((s) => s.id);

    if (segments.length === 0) {
      return {
        overview: '今日暂无新增采集记录。',
        cards: [],
        updatedSessionSummaries: [],
        processedSegmentIds: [],
        totalUsage: { inputTokens: 0, outputTokens: 0 },
      };
    }

    // 建立 segmentId -> SourceRef 反查表，以及各会话最新 seq 记录
    const segmentLookup = new Map<string, SourceRef>();
    const maxSeqBySession = new Map<
      string,
      { source: SessionSource; externalSessionId: string; lastSeq: number }
    >();

    for (const seg of segments) {
      segmentLookup.set(seg.id, {
        segmentId: seg.id,
        source: seg.source,
        externalSessionId: seg.externalSessionId,
        capturedAt: seg.capturedAt,
      });

      const sessionKey = `${seg.source}::${seg.externalSessionId}`;
      const prev = maxSeqBySession.get(sessionKey);
      if (!prev || seg.seq > prev.lastSeq) {
        maxSeqBySession.set(sessionKey, {
          source: seg.source,
          externalSessionId: seg.externalSessionId,
          lastSeq: seg.seq,
        });
      }
    }

    // Step 1: 消息边界切片
    const chunkStart = Date.now();
    const chunks = chunkSessionSegments(segments, this.maxChunkTokens);
    await trace.recordStep({
      stepName: 'distill.chunk',
      toolName: null,
      inputSummary: summarizeText(`${segments.length} segments`),
      outputSummary: summarizeText(`切分为 ${chunks.length} 个上下文块`),
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - chunkStart,
      status: 'succeeded',
    });

    // Step 2: 逐块降噪与更新滚动摘要
    const rollingSummaryMap = new Map<string, string>(params.existingSummaries);
    const highlights: HighlightWithProvenance[] = [];
    const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

    for (const chunk of chunks) {
      const sessionKey = `${chunk.source}::${chunk.externalSessionId}`;
      const priorSummary = rollingSummaryMap.get(sessionKey);

      const triageRes = await runChunkTriage({
        chunk,
        priorRollingSummary: priorSummary,
        categories: configuredCategories,
        excludedTopics: params.briefingStyle?.excludedTopics,
        autoLearnedExcludedTopics: params.autoLearnedExcludedTopics,
        gateway: this.gateway,
        trace,
      });

      totalUsage.inputTokens += triageRes.usage.inputTokens;
      totalUsage.outputTokens += triageRes.usage.outputTokens;

      if (triageRes.result.updatedRollingSummary.trim()) {
        rollingSummaryMap.set(
          sessionKey,
          triageRes.result.updatedRollingSummary.trim(),
        );
      }

      if (triageRes.result.hasValue) {
        const chunkRefs = chunk.segmentIds
          .map((id) => segmentLookup.get(id))
          .filter((r): r is SourceRef => Boolean(r));

        for (const hl of triageRes.result.valuableHighlights) {
          highlights.push({
            highlight: hl,
            sourceSegmentIds: chunk.segmentIds,
            sourceRefs: chunkRefs,
          });
        }
      }
    }

    const updatedSessionSummaries: SessionSummaryUpdate[] = [];
    for (const [sessionKey, meta] of maxSeqBySession.entries()) {
      const summary = rollingSummaryMap.get(sessionKey);
      if (summary) {
        updatedSessionSummaries.push({
          source: meta.source,
          externalSessionId: meta.externalSessionId,
          rollingSummary: summary,
          lastSeq: meta.lastSeq,
        });
      }
    }

    // Step 3: 若全部为噪音，直接跳过高价 SMART_MODEL
    if (highlights.length === 0) {
      return {
        overview: '今日采集会话经降噪后无需要沉淀的新条目。',
        cards: [],
        updatedSessionSummaries,
        processedSegmentIds,
        totalUsage,
      };
    }

    // 合并手动偏好与已启用的 AI 自进化规则，传递给 Abstractor（脱敏铁律仍保持最高优先级）
    const mergedBriefingStyle: BriefingStyleConfig | undefined =
      params.briefingStyle ||
      (params.autoLearnedExcludedTopics?.length ?? 0) > 0 ||
      (params.autoLearnedCustomRules?.length ?? 0) > 0
        ? {
            detailLevel: params.briefingStyle?.detailLevel ?? 'balanced',
            tone: params.briefingStyle?.tone ?? 'pragmatic',
            customRules: [
              ...(params.briefingStyle?.customRules ?? []),
              ...(params.autoLearnedCustomRules ?? []),
            ],
            excludedTopics: [
              ...(params.briefingStyle?.excludedTopics ?? []),
              ...(params.autoLearnedExcludedTopics ?? []),
            ],
          }
        : undefined;

    const abstractRes = await runAbstractor({
      briefingDate,
      highlights,
      segmentLookup,
      categories: configuredCategories,
      briefingStyle: mergedBriefingStyle,
      gateway: this.gateway,
      trace,
    });

    totalUsage.inputTokens += abstractRes.usage.inputTokens;
    totalUsage.outputTokens += abstractRes.usage.outputTokens;

    return {
      overview: abstractRes.overview,
      cards: abstractRes.cards,
      updatedSessionSummaries,
      processedSegmentIds,
      totalUsage,
    };
  }
}
