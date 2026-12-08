/**
 * 服务端 AI 编排器（AgentOrchestrator）。
 * 负责把底层存储（ServerRepository + WikiStore）与核心 AI 引擎（DistillationPipeline + WikiCompilerAgent）
 * 串联成安全可控的业务用例：
 * 1. 每日简报蒸馏（滚动水位线拉取 -> 分块降噪脱敏 -> 追加草稿卡片 -> 清空 raw_payload）；
 * 2. 审阅提交入库（应用人机决策 -> 检查干净工作区 -> Wiki Tool-Use 编译 -> 原子 Git 提交 -> 失败自动清场）；
 * 3. 内存互斥锁防止定时任务与前端手动触发同时并发重入。
 */
import {
  DistillationPipeline,
  rewriteCardAndProposeRules,
  WikiCompilerAgent,
  type LlmGateway,
  type TraceRecorder,
  type TraceStepInput,
} from '@devbrain/ai-core';
import type {
  AgentRun,
  CardRewriteRequest,
  CardRewriteResponse,
  DailyBriefing,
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

/**
 * 负责协调蒸馏、Wiki 编译与运行追踪记录的核心编排服务。
 */
export class AgentOrchestrator {
  private distillInFlight = false;
  private compileInFlight = false;
  private readonly pipeline: DistillationPipeline;
  private readonly compilerAgent: WikiCompilerAgent;
  private readonly leaseTtlMs: number;
  private readonly getNow: () => Date;

  constructor(
    private readonly repo: ServerRepository,
    private readonly wikiStore: WikiStore,
    private readonly llmGateway: LlmGateway,
    options: OrchestratorOptions = {},
  ) {
    this.pipeline = new DistillationPipeline(llmGateway);
    this.compilerAgent = new WikiCompilerAgent(llmGateway);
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

        const result = await this.pipeline.run({
          briefingDate: targetDate,
          segments: distillInput,
          existingSummaries,
          categories: settings.categories,
          briefingStyle: settings.briefingStyle,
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
        if (result.cards.length > 0) {
          updatedBriefing = this.repo.appendCardsToBriefing(
            userId,
            existingBriefing.id,
            result.cards.map((card) => ({
              briefingId: existingBriefing.id,
              userId,
              category: card.category,
              title: card.title,
              summary: card.summary,
              contentMd: card.contentMd,
              tags: card.tags,
              sourceRefs: card.sourceRefs,
              redactionWarnings: card.redactionWarnings,
            })),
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

        const compileRes = await this.compilerAgent.compile({
          cards: approvedCards.map((card) => ({
            id: card.id,
            category: card.category,
            title: card.title,
            summary: card.summary,
            contentMd: card.contentMd,
            tags: card.tags,
            userNote: card.userNote,
            briefingDate: existingBriefing.briefingDate,
          })),
          backend: this.wikiStore,
          categories: settings.categories,
          trace,
        });

        totalInputTokens = compileRes.totalUsage.inputTokens;
        totalOutputTokens = compileRes.totalUsage.outputTokens;

        const existingCommits = this.repo.listWikiCommits(userId);
        const gitCommit = await this.wikiStore.commitChanges({
          summary: compileRes.commitSummary,
          existingCommits,
        });

        const compiledCardIds = approvedCards.map((c) => c.id);
        this.repo.recordWikiCommit({
          userId,
          briefingId,
          commitHash: gitCommit.commitHash,
          summary: compileRes.commitSummary,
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
