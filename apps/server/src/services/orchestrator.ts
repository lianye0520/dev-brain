/**
 * 服务端 AI 编排器（AgentOrchestrator）。
 * 负责把底层存储（ServerRepository + WikiStore）与核心 AI 引擎（DistillationPipeline + WikiCompilerAgent）
 * 串联成安全可控的业务用例：
 * 1. 每日简报蒸馏（滚动水位线拉取 -> 分块降噪脱敏 -> 追加草稿卡片 -> 清空 raw_payload）；
 * 2. 审阅提交入库（应用人机决策 -> 检查干净工作区 -> Wiki Tool-Use 编译 -> 原子 Git 提交 -> 失败自动清场）；
 * 3. 内存互斥锁防止定时任务与前端手动触发同时并发重入。
 */
import crypto from 'node:crypto';
import {
  buildDreamingMaintenanceCards,
  clusterCardsForCompilation,
  computeCompilerBudget,
  DistillationPipeline,
  DreamingInspectorAgent,
  extractClipCards,
  rewriteCardAndProposeRules,
  runPreferenceEvolutionAnalysis,
  summarizeText,
  WikiCompilerAgent,
  type LlmGateway,
  type ReviewFeedbackSummary,
  type TraceRecorder,
  type TraceStepInput,
  type WikiGraphDigest,
} from '@devbrain/ai-core';
import type {
  AgentRun,
  CardRewriteRequest,
  CardRewriteResponse,
  ClipIngestRequest,
  ClipIngestResponse,
  ClipJobRecord,
  DailyBriefing,
  DreamingProposal,
  EvolutionCandidateRule,
  SessionSource,
  SubmitReviewRequest,
} from '@devbrain/shared';
import {
  DEFAULT_SEGMENT_LEASE_TTL_MS,
  type ServerRepository,
} from '../db/repositories.js';
import { ConflictError, NotFoundError } from '../errors.js';
import {
  formatDateInTimezone,
  getDayBoundsInTimezone,
} from '../scheduler/scheduler.js';
import type { WikiStore } from '../wiki/wiki-store.js';

/** 蒸馏触发返回结构 */
export interface GenerateBriefingResult {
  briefing: DailyBriefing;
  generatedCardCount: number;
  processedSegmentCount: number;
  run: AgentRun | null;
}

/** 审阅提交触发返回结构 */
export interface SubmitReviewResult {
  compiled: boolean;
  compiledCardIds: string[];
  commitHash: string | null;
  changedFiles: string[];
  run: AgentRun | null;
  briefing: DailyBriefing;
}

export interface OrchestratorOptions {
  leaseTtlMs?: number;
  now?: () => Date;
}

/** 近期划词任务在内存中的最大保留条数 */
const MAX_CLIP_JOB_HISTORY = 100;

interface InternalClipJob {
  userId: string;
  contentHash: string;
  record: ClipJobRecord;
}

export interface DreamingRunApiResult {
  summary: string;
  graphDigest: WikiGraphDigest;
  proposals: DreamingProposal[];
  autoApplied: ApplyDreamingProposalsResult | null;
  run: AgentRun;
}

export interface ApplyDreamingProposalsResult {
  appliedProposals: DreamingProposal[];
  commitHash: string | null;
  changedFiles: string[];
  createdCardIds: string[];
  run: AgentRun | null;
}

export interface PreferenceEvolutionRunResult {
  summary: string;
  feedbackStats: ReviewFeedbackSummary;
  candidates: EvolutionCandidateRule[];
  run: AgentRun;
}

/**
 * 负责协调蒸馏、划词快车道、Wiki 分簇编译、Phase 8 反刍巡检与 Phase 9 偏好自进化的核心编排服务。
 */
export class AgentOrchestrator {
  private distillInFlight = false;
  private compileInFlight = false;
  private dreamingInFlight = false;
  private readonly pipeline: DistillationPipeline;
  private readonly compilerAgent: WikiCompilerAgent;
  private readonly dreamingAgent: DreamingInspectorAgent;
  private readonly leaseTtlMs: number;
  private readonly getNow: () => Date;
  private readonly clipJobs: InternalClipJob[] = [];
  private readonly pendingClipPromises = new Set<Promise<void>>();

  constructor(
    private readonly repo: ServerRepository,
    private readonly wikiStore: WikiStore,
    private readonly llmGateway: LlmGateway,
    options: OrchestratorOptions = {},
  ) {
    this.pipeline = new DistillationPipeline(llmGateway);
    this.compilerAgent = new WikiCompilerAgent(llmGateway);
    this.dreamingAgent = new DreamingInspectorAgent(llmGateway);
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_SEGMENT_LEASE_TTL_MS;
    this.getNow = options.now ?? (() => new Date());
  }

  /**
   * 触发一次每日简报蒸馏：
   * - 按滚动水位线以持久化租约状态机（pending -> leased）原子领单，防止与定时调度或另一 Worker 并发重入；
   * - 成功后以 lease_token 校验完结（leased -> done），写回会话摘要、追加草稿卡片并清空 raw_payload；
   * - 失败时立即释放租约（leased -> pending）并保留 raw_payload，方便修复后直接重试。
   */
  async generateDailyBriefing(
    userId: string,
    briefingDate?: string,
    options: { sources?: SessionSource[] } = {},
  ): Promise<GenerateBriefingResult> {
    if (this.distillInFlight) {
      throw new ConflictError('A distillation run is already in progress');
    }

    this.distillInFlight = true;
    try {
      const now = this.getNow();
      const settings = this.repo.getSettings(userId);
      const timezone = settings.schedule.timezone;
      const targetDate = briefingDate ?? formatDateInTimezone(now, timezone);
      const { fromIso, toExclusiveIso } = getDayBoundsInTimezone(
        targetDate,
        timezone,
      );
      const runStartedAt = now.toISOString();
      const startedMs = Date.now();

      const leased = this.repo.leaseUndistilledSegments(userId, {
        fromIso,
        toExclusiveIso,
        upToIso: runStartedAt,
        nowIso: runStartedAt,
        leaseTtlMs: this.leaseTtlMs,
        sources: options.sources,
      });

      if (leased.segments.length === 0) {
        if (leased.activeLeasedCount > 0) {
          throw new ConflictError(
            'Pending segments are currently leased by another distillation run',
          );
        }
        const existingBriefing = this.repo.createOrGetBriefing(
          userId,
          targetDate,
          'empty',
        );
        return {
          briefing: this.repo.getBriefingById(userId, existingBriefing.id)!,
          generatedCardCount: 0,
          processedSegmentCount: 0,
          run: null,
        };
      }

      const segments = leased.segments;
      const claimedSegmentIds = segments.map((s) => s.id);
      const existingBriefing = this.repo.createOrGetBriefing(
        userId,
        targetDate,
        'empty',
      );

      const run = this.repo.createAgentRun({
        userId,
        runType: 'distill',
        targetId: targetDate,
        modelSummary: this.llmGateway.getModelSummary(),
      });

      const trace = this.createDbTraceRecorder(run.id);

      try {
        const existingSummaries = this.repo.getSessionContextsMap(
          userId,
          segments.map((s) => ({
            source: s.source,
            externalSessionId: s.externalSessionId,
          })),
        );

        const distillInput = segments
          .filter((s) => s.messages && s.messages.length > 0)
          .map((s) => ({
            id: s.id,
            source: s.source,
            externalSessionId: s.externalSessionId,
            seq: s.seq,
            projectName: s.projectName,
            capturedAt: s.capturedAt,
            messages: s.messages!,
          }));

        // 加载已启用的 Phase 9 AI 自进化规则，以显式标签透传给蒸馏流水线，命中跳过时会记录透明审计日志
        const activeLearnedRules = this.repo.listLearnedPreferenceRules(
          userId,
          { enabledOnly: true },
        );
        const autoLearnedExcludedTopics = activeLearnedRules
          .filter((r) => r.kind === 'excluded_topic')
          .map((r) => r.value);
        const autoLearnedCustomRules = activeLearnedRules
          .filter((r) => r.kind === 'custom_rule')
          .map((r) => r.value);

        const result = await this.pipeline.run({
          briefingDate: targetDate,
          segments: distillInput,
          existingSummaries,
          categories: settings.categories,
          briefingStyle: settings.briefingStyle,
          autoLearnedExcludedTopics,
          autoLearnedCustomRules,
          trace,
        });

        for (const ctx of result.updatedSessionSummaries) {
          this.repo.upsertSessionContext({
            userId,
            source: ctx.source,
            externalSessionId: ctx.externalSessionId,
            rollingSummary: ctx.rollingSummary,
            lastSeq: ctx.lastSeq,
          });
        }

        let updatedBriefing: DailyBriefing;
        let hasAutoCompileCandidates = false;
        if (result.cards.length > 0) {
          const preparedCards = result.cards.map((card) => {
            const eligible = isCardEligibleForAutoCompile(card);
            if (eligible) hasAutoCompileCandidates = true;
            return {
              id: crypto.randomUUID(),
              briefingId: existingBriefing.id,
              userId,
              category: card.category,
              title: card.title,
              summary: card.summary,
              contentMd: card.contentMd,
              tags: card.tags,
              sourceRefs: card.sourceRefs,
              redactionWarnings: card.redactionWarnings,
              reviewStatus: (eligible ? 'approved' : 'pending') as
                | 'approved'
                | 'pending',
            };
          });
          updatedBriefing = this.repo.appendCardsToBriefing(
            userId,
            existingBriefing.id,
            preparedCards,
            result.overview,
          );
        } else {
          updatedBriefing = this.repo.updateBriefingStatus(
            userId,
            existingBriefing.id,
            {
              overview:
                existingBriefing.overview ?? result.overview,
            },
          );
        }

        // 蒸馏入卡成功后，凭借 Fencing Token 完结租约（leased -> done）并清空 raw_payload
        this.repo.completeLeasedSegments(
          userId,
          leased.leaseToken,
          claimedSegmentIds,
          this.getNow().toISOString(),
        );

        const finishedRun = this.repo.finishAgentRun(run.id, {
          status: 'succeeded',
          totalInputTokens: result.totalUsage.inputTokens,
          totalOutputTokens: result.totalUsage.outputTokens,
          durationMs: Date.now() - startedMs,
        });

        // Phase 10B：无敏感告警的非 career 通用知识卡片默认自动编译入库（失败不影响已完成蒸馏）
        if (hasAutoCompileCandidates) {
          const compiledBriefing = await this.tryAutoCompileBriefing(
            userId,
            updatedBriefing.id,
          );
          if (compiledBriefing) {
            updatedBriefing = compiledBriefing;
          }
        }

        return {
          briefing: updatedBriefing,
          generatedCardCount: result.cards.length,
          processedSegmentCount: result.processedSegmentIds.length,
          run: finishedRun,
        };
      } catch (error) {
        // 蒸馏失败时立即释放本轮所持租约（leased -> pending），完整保留 raw_payload 以便重试
        this.repo.releaseLeasedSegments(userId, leased.leaseToken);
        this.repo.finishAgentRun(run.id, {
          status: 'failed',
          totalInputTokens: 0,
          totalOutputTokens: 0,
          durationMs: Date.now() - startedMs,
          errorMessage:
            error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    } finally {
      this.distillInFlight = false;
    }
  }

  /**
   * 提交每日审阅结果并将 approved 卡片编译入库：
   * - 编译前强制要求 Git 工作区干净；
   * - 编译过程若超出步数/预算或发生异常，立即执行 resetWorkspace() 清理半成品并保留卡片为 approved 方便重试；
   * - 编译成功后原子提交 Git、更新卡片为 compiled、刷新简报状态并可选异步推送私有远端。
   */
  async submitBriefingReview(
    userId: string,
    briefingId: string,
    request: SubmitReviewRequest,
  ): Promise<SubmitReviewResult> {
    const existingBriefing = this.repo.getBriefingById(userId, briefingId);
    if (!existingBriefing) {
      throw new NotFoundError(`Briefing not found: ${briefingId}`);
    }

    if (request.decisions && request.decisions.length > 0) {
      this.repo.applyReviewDecisions(userId, briefingId, request.decisions);
    }

    const cards = this.repo.listDraftCardsByBriefing(userId, briefingId);
    const approvedCards = cards.filter((c) => c.reviewStatus === 'approved');

    if (approvedCards.length === 0) {
      const refreshed = this.repo.refreshBriefingCompletionStatus(
        userId,
        briefingId,
      );
      return {
        compiled: false,
        compiledCardIds: [],
        commitHash: null,
        changedFiles: [],
        run: null,
        briefing: refreshed,
      };
    }

    if (this.compileInFlight) {
      throw new ConflictError('A Wiki compilation run is already in progress');
    }

    this.compileInFlight = true;
    try {
      await this.wikiStore.ensureCleanWorkspace();

      const startedMs = Date.now();
      const run = this.repo.createAgentRun({
        userId,
        runType: 'wiki_compile',
        targetId: briefingId,
        modelSummary: this.llmGateway.getModelSummary(),
      });
      const trace = this.createDbTraceRecorder(run.id);

      let totalInputTokens = 0;
      let totalOutputTokens = 0;

      try {
        // 编译前同步最新的用户自定义大目录配置到 WikiStore 与 CompilerAgent
        const settings = this.repo.getSettings(userId);
        this.wikiStore.setCategories(settings.categories);
        await this.wikiStore.ensureCategoryDirs();

        const compileInputs = approvedCards.map((card) => ({
          id: card.id,
          category: card.category,
          title: card.title,
          summary: card.summary,
          contentMd: card.contentMd,
          tags: card.tags,
          userNote: card.userNote,
          briefingDate: existingBriefing.briefingDate,
        }));

        // 分簇编译设计要点（上下文隔离 Isolate + 动态预算）：
        // 1) 当用户晚上一次性批准 10+ 张多主题卡片时，先按目录与共享标签聚成多个主题簇，防止不同主题混在一个上下文互相稀释注意力；
        // 2) 簇间显式刷新 index.md，使后续簇的 read_index 立刻感知前面簇刚创建的专题文档；
        // 3) 所有簇共享同一次 Git 工作区事务，全部成功后统一生成 1 条原子 Git Commit；任一簇失败则整批 resetWorkspace() 回滚。
        const clusters = clusterCardsForCompilation(compileInputs);
        const existingCommits = this.repo.listWikiCommits(userId);

        if (clusters.length > 1) {
          await trace.recordStep({
            stepName: 'wiki_compile.cluster_plan',
            toolName: 'clusterCardsForCompilation',
            inputSummary: summarizeText(
              `共 ${compileInputs.length} 张已批准卡片`,
            ),
            outputSummary: summarizeText(
              `划分为 ${clusters.length} 个主题簇: ${clusters.map((cl) => `[${cl.category}] ${cl.topicLabel}(${cl.cards.length}张)`).join(' | ')}`,
            ),
            inputTokens: 0,
            outputTokens: 0,
            durationMs: 0,
            status: 'succeeded',
          });
        }

        const commitSummaries: string[] = [];
        const allMutatedPaths = new Set<string>();

        for (let idx = 0; idx < clusters.length; idx += 1) {
          const cluster = clusters[idx]!;
          // 多簇连续编译时，在后续簇开始前刷新 index.md，确保 read_index 能立即感知前面簇新建的专题文档
          if (idx > 0) {
            await this.wikiStore.rebuildIndexAndLog(existingCommits);
          }

          const budget = computeCompilerBudget(cluster.cards.length);
          const compileRes = await this.compilerAgent.compile({
            cards: cluster.cards,
            backend: this.wikiStore,
            categories: settings.categories,
            trace,
            maxSteps: budget.maxSteps,
            maxTotalTokens: budget.maxTotalTokens,
            clusterContext:
              clusters.length > 1 || cluster.cards.length >= 2
                ? {
                    clusterIndex: cluster.index,
                    totalClusters: clusters.length,
                    topicLabel: cluster.topicLabel,
                    sharedTags: cluster.sharedTags,
                  }
                : undefined,
          });

          totalInputTokens += compileRes.totalUsage.inputTokens;
          totalOutputTokens += compileRes.totalUsage.outputTokens;
          commitSummaries.push(compileRes.commitSummary);
          for (const p of compileRes.mutatedPaths) {
            allMutatedPaths.add(p);
          }
        }

        const mergedSummary =
          commitSummaries.length === 1
            ? commitSummaries[0]!
            : commitSummaries.join('；');

        const gitCommit = await this.wikiStore.commitChanges({
          summary: mergedSummary,
          existingCommits,
        });

        const compiledCardIds = approvedCards.map((c) => c.id);
        this.repo.recordWikiCommit({
          userId,
          briefingId,
          commitHash: gitCommit.commitHash,
          summary: mergedSummary,
          changedFiles: gitCommit.changedFiles,
          cardIds: compiledCardIds,
        });

        this.repo.markCardsCompiled(userId, compiledCardIds);
        const updatedBriefing = this.repo.refreshBriefingCompletionStatus(
          userId,
          briefingId,
        );

        const finishedRun = this.repo.finishAgentRun(run.id, {
          status: 'succeeded',
          totalInputTokens,
          totalOutputTokens,
          durationMs: Date.now() - startedMs,
        });

        if (settings.gitRemote.enabled && settings.gitRemote.autoPush) {
          void this.wikiStore.pushToRemote(settings.gitRemote);
        }

        return {
          compiled: true,
          compiledCardIds,
          commitHash: gitCommit.commitHash,
          changedFiles: gitCommit.changedFiles,
          run: finishedRun,
          briefing: updatedBriefing,
        };
      } catch (error) {
        // 任何编译错误都必须回滚工作区，避免 Wiki 目录残留未完成写入的脏文件
        await this.wikiStore.resetWorkspace();
        this.repo.finishAgentRun(run.id, {
          status: 'failed',
          totalInputTokens,
          totalOutputTokens,
          durationMs: Date.now() - startedMs,
          errorMessage:
            error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    } finally {
      this.compileInFlight = false;
    }
  }

  /**
   * 卡片指令重写与风格规则提案预览（Proposal 模式）：
   * 绝不直接覆盖原卡片或修改系统配置，只返回重写预览与待确认的提案，由用户在前端决定是否应用/采纳。
   */
  async rewriteDraftCard(
    userId: string,
    cardId: string,
    request: CardRewriteRequest,
  ): Promise<CardRewriteResponse> {
    const card = this.repo.getDraftCardById(userId, cardId);
    if (!card) {
      throw new NotFoundError(`Draft card not found: ${cardId}`);
    }
    if (card.reviewStatus === 'compiled') {
      throw new ConflictError(
        'Cannot rewrite a card that has already been compiled into the Wiki; revert the commit first.',
      );
    }

    const settings = this.repo.getSettings(userId);
    return rewriteCardAndProposeRules({
      card,
      instruction: request.instruction,
      categories: settings.categories,
      briefingStyle: settings.briefingStyle,
      includeStyleProposals: request.includeStyleProposals,
      gateway: this.llmGateway,
    });
  }

  /**
   * 浏览器划词快车道（Phase 6G）：
   * - 跳过聊天降噪（Triage），在后台直接将划词内容结构化为 1 张草稿卡片并按活跃目录自动归类；
   * - 默认立即返回 queued 任务状态（不阻塞浏览器阅读），当 request.wait=true 时同步等待成卡完成；
   * - 同一自然日内重复划选相同内容自动幂等去重。
   */
  async submitWebClip(
    userId: string,
    request: ClipIngestRequest,
  ): Promise<ClipIngestResponse> {
    const now = this.getNow();
    const settings = this.repo.getSettings(userId);
    const targetDate =
      request.date ?? formatDateInTimezone(now, settings.schedule.timezone);
    const normalizedText = request.text.trim();
    const contentHash = crypto
      .createHash('sha256')
      .update(`${normalizedText}\n${request.url ?? ''}`)
      .digest('hex');

    // 同日相同内容幂等去重（正在处理中或已成功直接返回既有任务）
    const existing = this.clipJobs.find(
      (entry) =>
        entry.userId === userId &&
        entry.record.briefingDate === targetDate &&
        entry.contentHash === contentHash &&
        entry.record.status !== 'failed',
    );
    if (existing) {
      return {
        jobId: existing.record.jobId,
        status: existing.record.status,
        deduplicated: true,
        briefingDate: existing.record.briefingDate,
        cardId: existing.record.cardId,
        cardIds: existing.record.cardIds,
        cardCount: existing.record.cardCount,
        cardTitle: existing.record.cardTitle,
        category: existing.record.category,
        errorMessage: existing.record.errorMessage,
      };
    }

    const jobId = crypto.randomUUID();
    const snippet =
      normalizedText.length > 120
        ? `${normalizedText.slice(0, 119)}…`
        : normalizedText;
    const entry: InternalClipJob = {
      userId,
      contentHash,
      record: {
        jobId,
        status: 'queued',
        briefingDate: targetDate,
        pageTitle: request.pageTitle?.trim() || null,
        url: request.url?.trim() || null,
        snippet,
        autoApprove: request.autoApprove,
        cardId: null,
        cardIds: [],
        cardCount: 0,
        cardTitle: null,
        category: null,
        errorMessage: null,
        createdAt: now.toISOString(),
        finishedAt: null,
      },
    };
    this.clipJobs.unshift(entry);
    if (this.clipJobs.length > MAX_CLIP_JOB_HISTORY) {
      this.clipJobs.length = MAX_CLIP_JOB_HISTORY;
    }

    const jobPromise = this.runClipExtractionJob(
      userId,
      entry,
      request,
      now.toISOString(),
    ).finally(() => {
      this.pendingClipPromises.delete(jobPromise);
    });
    this.pendingClipPromises.add(jobPromise);

    if (request.wait) {
      await jobPromise;
    }

    return {
      jobId: entry.record.jobId,
      status: entry.record.status,
      deduplicated: false,
      briefingDate: entry.record.briefingDate,
      cardId: entry.record.cardId,
      cardIds: entry.record.cardIds,
      cardCount: entry.record.cardCount,
      cardTitle: entry.record.cardTitle,
      category: entry.record.category,
      errorMessage: entry.record.errorMessage,
    };
  }

  /** 列出近期浏览器划词快车道任务状态（供插件 Popup 与 Web 页轮询） */
  listClipJobs(userId: string, limit = 20): ClipJobRecord[] {
    return this.clipJobs
      .filter((entry) => entry.userId === userId)
      .slice(0, Math.min(100, Math.max(1, limit)))
      .map((entry) => ({ ...entry.record }));
  }

  /** 查询单个划词快车道任务状态 */
  getClipJob(userId: string, jobId: string): ClipJobRecord | null {
    const found = this.clipJobs.find(
      (entry) => entry.userId === userId && entry.record.jobId === jobId,
    );
    return found ? { ...found.record } : null;
  }

  /** 等待所有正在后台执行的划词任务收尾（供集成测试与优雅停机使用） */
  async waitForPendingClips(): Promise<void> {
    if (this.pendingClipPromises.size === 0) return;
    await Promise.allSettled([...this.pendingClipPromises]);
  }

  private async runClipExtractionJob(
    userId: string,
    entry: InternalClipJob,
    request: ClipIngestRequest,
    capturedAtIso: string,
  ): Promise<void> {
    entry.record.status = 'processing';
    const startedMs = Date.now();
    const targetDate = entry.record.briefingDate;
    const run = this.repo.createAgentRun({
      userId,
      runType: 'clip_ingest',
      targetId: targetDate,
      modelSummary: this.llmGateway.getModelSummary(),
    });
    const trace = this.createDbTraceRecorder(run.id);

    try {
      const settings = this.repo.getSettings(userId);
      const externalSessionId = `clip-${targetDate}-${entry.contentHash.slice(0, 12)}`;
      const provisionalSegId = crypto.randomUUID();

      const extracted = await extractClipCards({
        text: request.text.trim(),
        url: request.url,
        pageTitle: request.pageTitle,
        hintTags: request.hintTags,
        categoryHint: request.categoryHint,
        briefingDate: targetDate,
        sourceRef: {
          segmentId: provisionalSegId,
          source: 'web_clip',
          externalSessionId,
          capturedAt: capturedAtIso,
          ...(request.url ? { url: request.url } : {}),
          ...(request.pageTitle ? { pageTitle: request.pageTitle } : {}),
        },
        categories: settings.categories,
        briefingStyle: settings.briefingStyle,
        gateway: this.llmGateway,
        trace,
      });

      // 成卡成功后写入一条已脱敏清空原文的 web_clip 审计分段，既可溯源又不会被晚间蒸馏重复消费
      const ingestRes = this.repo.ingestSegments(userId, [
        {
          source: 'web_clip',
          externalSessionId,
          seq: 0,
          contentHash: entry.contentHash,
          projectName: request.pageTitle?.trim() || undefined,
          capturedAt: capturedAtIso,
          messages: [
            {
              role: 'user',
              content: request.text.trim(),
              timestamp: capturedAtIso,
            },
          ],
          redactionMeta: { totalHits: 0, ruleCounts: {} },
        },
      ]);
      const realSegmentId = ingestRes.segmentIds[0] ?? provisionalSegId;
      if (ingestRes.segmentIds.length > 0) {
        this.repo.markSegmentsDistilledAndPurgePayload(
          userId,
          ingestRes.segmentIds,
          this.getNow().toISOString(),
        );
      }

      const briefing = this.repo.createOrGetBriefing(
        userId,
        targetDate,
        'empty',
      );
      const sourceRef = {
        segmentId: realSegmentId,
        source: 'web_clip' as const,
        externalSessionId,
        capturedAt: capturedAtIso,
        ...(request.url ? { url: request.url } : {}),
        ...(request.pageTitle ? { pageTitle: request.pageTitle } : {}),
      };

      const cardInputs = extracted.cards.map((card) => {
        const autoCompileEligible = isCardEligibleForAutoCompile(card);
        const shouldApprove = request.autoApprove || autoCompileEligible;
        return {
          id: crypto.randomUUID(),
          briefingId: briefing.id,
          userId,
          category: card.category,
          title: card.title,
          summary: card.summary,
          contentMd: card.contentMd,
          tags: card.tags,
          sourceRefs: [sourceRef],
          redactionWarnings: card.redactionWarnings,
          reviewStatus: shouldApprove
            ? ('approved' as const)
            : ('pending' as const),
          autoCompileEligible,
        };
      });

      this.repo.appendCardsToBriefing(
        userId,
        briefing.id,
        cardInputs.map(({ autoCompileEligible: _eligible, ...rest }) => rest),
        briefing.overview ?? '今日已通过浏览器划词收录结构化学习卡片。',
      );

      this.repo.finishAgentRun(run.id, {
        status: 'succeeded',
        totalInputTokens: extracted.usage.inputTokens,
        totalOutputTokens: extracted.usage.outputTokens,
        durationMs: Date.now() - startedMs,
      });

      // Phase 10B：无敏感告警的非 career 划词卡片默认自动编译进 Wiki（多张独立主题自动分簇编译）
      if (cardInputs.some((c) => c.autoCompileEligible)) {
        await this.tryAutoCompileBriefing(userId, briefing.id);
      }

      const firstCard = cardInputs[0];
      const cardIds = cardInputs.map((c) => c.id);
      entry.record.status = 'succeeded';
      entry.record.cardId = firstCard?.id ?? null;
      entry.record.cardIds = cardIds;
      entry.record.cardCount = cardIds.length;
      entry.record.cardTitle =
        cardInputs.length > 1 && firstCard
          ? `${firstCard.title} 等 ${cardInputs.length} 张`
          : (firstCard?.title ?? null);
      entry.record.category = firstCard?.category ?? null;
      entry.record.finishedAt = this.getNow().toISOString();
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.repo.finishAgentRun(run.id, {
        status: 'failed',
        totalInputTokens: 0,
        totalOutputTokens: 0,
        durationMs: Date.now() - startedMs,
        errorMessage: errMsg,
      });
      entry.record.status = 'failed';
      entry.record.errorMessage = errMsg;
      entry.record.finishedAt = this.getNow().toISOString();
    }
  }

  /**
   * Phase 8：触发一次只读 Wiki 反刍巡检（Dreaming Inspector）。
   * 仅生成待确认提案（merge_pages / add_cross_links / career_milestone），绝不修改任何 Wiki 文件。
   */
  async runDreaming(userId: string): Promise<DreamingRunApiResult> {
    if (this.dreamingInFlight) {
      throw new ConflictError('A Wiki dreaming inspection is already in progress');
    }

    this.dreamingInFlight = true;
    const startedMs = Date.now();
    const now = this.getNow();
    const settings = this.repo.getSettings(userId);
    const todayDate = formatDateInTimezone(now, settings.schedule.timezone);

    const run = this.repo.createAgentRun({
      userId,
      runType: 'dreaming',
      targetId: todayDate,
      modelSummary: this.llmGateway.getModelSummary(),
    });
    const trace = this.createDbTraceRecorder(run.id);

    try {
      this.wikiStore.setCategories(settings.categories);
      const pages = await this.wikiStore.listPages();

      // 摘录近期已入库实战卡片摘要，帮助巡检判断是否值得提炼阶段性履历亮点
      const recentCompiled = this.repo
        .listRecentDraftCards(userId, 60)
        .filter((c) => c.reviewStatus === 'compiled')
        .slice(0, 12);
      const recentHighlightsText =
        recentCompiled.length > 0
          ? recentCompiled
              .map(
                (c) =>
                  `- [${c.category}] ${c.title}：${c.summary} (tags: ${c.tags.join(', ') || '无'})`,
              )
              .join('\n')
          : undefined;

      const outcome = await this.dreamingAgent.inspect({
        pages,
        backend: this.wikiStore,
        categories: settings.categories,
        briefingDate: todayDate,
        recentHighlightsText,
        trace,
      });

      const persisted = this.repo.createDreamingProposals(
        userId,
        run.id,
        outcome.proposals,
      );

      const finishedRun = this.repo.finishAgentRun(run.id, {
        status: 'succeeded',
        totalInputTokens: outcome.totalUsage.inputTokens,
        totalOutputTokens: outcome.totalUsage.outputTokens,
        durationMs: Date.now() - startedMs,
      });

      // Phase 10A（默认自治）：巡检完成后自动执行提案（merge_pages/add_cross_links 直接编译打 Git Commit，
      // career_milestone 自动落入当日待审草稿卡），无需人工前置审批
      let autoApplied: ApplyDreamingProposalsResult | null = null;
      let finalProposals = persisted;
      if (persisted.length > 0) {
        try {
          autoApplied = await this.applyDreamingProposals(
            userId,
            persisted.map((p) => p.id),
          );
          finalProposals = this.repo.getDreamingProposalsByIds(
            userId,
            persisted.map((p) => p.id),
          );
        } catch {
          // 若编译锁被占用或执行失败，提案保留 pending 状态，不影响巡检记录落库
        }
      }

      return {
        summary: outcome.summary,
        graphDigest: outcome.graphDigest,
        proposals: finalProposals,
        autoApplied,
        run: finishedRun,
      };
    } catch (error) {
      this.repo.finishAgentRun(run.id, {
        status: 'failed',
        totalInputTokens: 0,
        totalOutputTokens: 0,
        durationMs: Date.now() - startedMs,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.dreamingInFlight = false;
    }
  }

  /**
   * Phase 8：执行用户勾选确认的反刍提案。
   * - career_milestone：向当日简报追加一张待审草稿卡片；
   * - merge_pages / add_cross_links：复用 WikiCompilerAgent + WikiStore 护栏完成合并/补链，
   *   产生 1 条独立可看 Diff、可一键 git revert 的 Git Commit；中途报错自动 resetWorkspace()。
   */
  async applyDreamingProposals(
    userId: string,
    proposalIds: string[],
  ): Promise<ApplyDreamingProposalsResult> {
    const proposals = this.repo.getDreamingProposalsByIds(userId, proposalIds);
    if (proposals.length === 0) {
      throw new NotFoundError('No matching dreaming proposals found');
    }

    const pendingProposals = proposals.filter((p) => p.status === 'pending');
    if (pendingProposals.length === 0) {
      throw new ConflictError('Selected dreaming proposals are no longer pending');
    }

    const now = this.getNow();
    const settings = this.repo.getSettings(userId);
    const todayDate = formatDateInTimezone(now, settings.schedule.timezone);

    const milestoneProposals = pendingProposals.filter(
      (p) => p.kind === 'career_milestone' && p.draftCardPayload,
    );
    const wikiProposals = pendingProposals.filter(
      (p) => p.kind === 'merge_pages' || p.kind === 'add_cross_links',
    );

    const appliedProposals: DreamingProposal[] = [];
    const createdCardIds: string[] = [];

    // 1. 先处理阶段性履历亮点提案 -> 追加进当日简报供用户审阅入库
    if (milestoneProposals.length > 0) {
      const briefing = this.repo.createOrGetBriefing(userId, todayDate, 'empty');
      for (const prop of milestoneProposals) {
        const draft = prop.draftCardPayload!;
        const cardId = crypto.randomUUID();
        this.repo.appendCardsToBriefing(
          userId,
          briefing.id,
          [
            {
              id: cardId,
              briefingId: briefing.id,
              userId,
              category: draft.category,
              title: draft.title,
              summary: draft.summary,
              contentMd: draft.contentMd,
              tags: draft.tags,
              sourceRefs: [],
              redactionWarnings: [],
              userNote: `由周期性反刍整理（Dreaming）综合近期实战提炼：${prop.rationale}`,
              reviewStatus: 'pending',
            },
          ],
          briefing.overview ?? '已通过 Wiki 反刍整理提炼阶段性履历亮点草稿。',
        );
        createdCardIds.push(cardId);
        appliedProposals.push(
          this.repo.markDreamingProposalApplied(userId, prop.id, {
            createdCardId: cardId,
          }),
        );
      }
    }

    // 2. 处理 Wiki 合并与双向互链提案 -> 交由 WikiCompilerAgent 原子编译提交
    if (wikiProposals.length === 0) {
      return {
        appliedProposals,
        commitHash: null,
        changedFiles: [],
        createdCardIds,
        run: null,
      };
    }

    if (this.compileInFlight) {
      throw new ConflictError('A Wiki compilation run is already in progress');
    }

    this.compileInFlight = true;
    try {
      await this.wikiStore.ensureCleanWorkspace();
      const startedMs = Date.now();
      const run = this.repo.createAgentRun({
        userId,
        runType: 'wiki_compile',
        targetId: `dreaming-${todayDate}`,
        modelSummary: this.llmGateway.getModelSummary(),
      });
      const trace = this.createDbTraceRecorder(run.id);

      let totalInputTokens = 0;
      let totalOutputTokens = 0;

      try {
        this.wikiStore.setCategories(settings.categories);
        await this.wikiStore.ensureCategoryDirs();

        const maintenanceCards = buildDreamingMaintenanceCards(
          wikiProposals,
          todayDate,
        );
        const budget = computeCompilerBudget(maintenanceCards.length + 1);
        const compileRes = await this.compilerAgent.compile({
          cards: maintenanceCards,
          backend: this.wikiStore,
          categories: settings.categories,
          trace,
          maxSteps: budget.maxSteps,
          maxTotalTokens: budget.maxTotalTokens,
        });

        totalInputTokens = compileRes.totalUsage.inputTokens;
        totalOutputTokens = compileRes.totalUsage.outputTokens;

        const existingCommits = this.repo.listWikiCommits(userId);
        const gitCommit = await this.wikiStore.commitChanges({
          summary: `[自动反刍] ${compileRes.commitSummary}`,
          existingCommits,
        });

        this.repo.recordWikiCommit({
          userId,
          briefingId: null,
          commitHash: gitCommit.commitHash,
          summary: `[自动反刍] ${compileRes.commitSummary}`,
          changedFiles: gitCommit.changedFiles,
          cardIds: [],
        });

        for (const prop of wikiProposals) {
          appliedProposals.push(
            this.repo.markDreamingProposalApplied(userId, prop.id, {
              appliedCommitHash: gitCommit.commitHash,
            }),
          );
        }

        const finishedRun = this.repo.finishAgentRun(run.id, {
          status: 'succeeded',
          totalInputTokens,
          totalOutputTokens,
          durationMs: Date.now() - startedMs,
        });

        if (settings.gitRemote.enabled && settings.gitRemote.autoPush) {
          void this.wikiStore.pushToRemote(settings.gitRemote);
        }

        return {
          appliedProposals,
          commitHash: gitCommit.commitHash,
          changedFiles: gitCommit.changedFiles,
          createdCardIds,
          run: finishedRun,
        };
      } catch (error) {
        await this.wikiStore.resetWorkspace();
        this.repo.finishAgentRun(run.id, {
          status: 'failed',
          totalInputTokens,
          totalOutputTokens,
          durationMs: Date.now() - startedMs,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    } finally {
      this.compileInFlight = false;
    }
  }

  /**
   * Phase 9：分析历史审阅正负反馈，产出带卡片证据的候选自进化规则（不自动生效，交由用户确认写入版本账本）。
   */
  async runPreferenceEvolution(
    userId: string,
  ): Promise<PreferenceEvolutionRunResult> {
    const startedMs = Date.now();
    const settings = this.repo.getSettings(userId);
    const todayDate = formatDateInTimezone(
      this.getNow(),
      settings.schedule.timezone,
    );

    const run = this.repo.createAgentRun({
      userId,
      runType: 'preference_evolution',
      targetId: todayDate,
      modelSummary: this.llmGateway.getModelSummary(),
    });
    const trace = this.createDbTraceRecorder(run.id);

    try {
      const recentCards = this.repo.listRecentDraftCards(userId, 200);
      const existingLearnedRules = this.repo.listLearnedPreferenceRules(userId);

      const outcome = await runPreferenceEvolutionAnalysis({
        cards: recentCards,
        briefingStyle: settings.briefingStyle,
        existingLearnedRules,
        gateway: this.llmGateway,
        trace,
      });

      const finishedRun = this.repo.finishAgentRun(run.id, {
        status: 'succeeded',
        totalInputTokens: outcome.usage.inputTokens,
        totalOutputTokens: outcome.usage.outputTokens,
        durationMs: Date.now() - startedMs,
      });

      return {
        summary: outcome.summary,
        feedbackStats: outcome.feedbackStats,
        candidates: outcome.candidates,
        run: finishedRun,
      };
    } catch (error) {
      this.repo.finishAgentRun(run.id, {
        status: 'failed',
        totalInputTokens: 0,
        totalOutputTokens: 0,
        durationMs: Date.now() - startedMs,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /** 安全尝试自动编译简报中已批准入库的卡片（失败时保留 approved 状态供后续编译，绝不阻断上游蒸馏/划词） */
  private async tryAutoCompileBriefing(
    userId: string,
    briefingId: string,
  ): Promise<DailyBriefing | null> {
    try {
      const res = await this.submitBriefingReview(userId, briefingId, {});
      return res.briefing;
    } catch {
      return null;
    }
  }

  /** 创建把步骤实时落库到 agent_run_steps 的追踪记录器 */
  private createDbTraceRecorder(runId: string): TraceRecorder {
    let stepIndex = 0;
    return {
      recordStep: (step: TraceStepInput) => {
        this.repo.appendAgentRunStep(runId, stepIndex, step);
        stepIndex += 1;
      },
    };
  }
}

/** Phase 10B：非 career 履历目录且无敏感词告警的卡片默认自动编译入库 */
function isCardEligibleForAutoCompile(card: {
  category: string;
  redactionWarnings: string[];
}): boolean {
  return card.category !== 'career' && card.redactionWarnings.length === 0;
}
