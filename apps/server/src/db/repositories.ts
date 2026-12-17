/**
 * 服务端数据仓储层（ServerRepository）。
 * 封装所有对 SQLite 的读写事务，向路由层与后续 Agent 编排层提供语义清晰的数据操作接口：
 * 1. 会话增量段幂等写入、滚动水位线查询、蒸馏后清空 raw_payload；
 * 2. 每日简报与草稿卡片状态流转；
 * 3. Wiki Git 提交记录与一键回滚后的卡片状态恢复；
 * 4. 系统配置与采集器在线心跳持久化。
 */
import crypto from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
} from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  AgentSourceSchema,
  AppSettingsSchema,
  CollectorStatusSchema,
  type AgentRun,
  type AgentRunStatus,
  type AgentRunStep,
  type AgentRunType,
  type AgentSource,
  type AppSettings,
  type AutonomousDigestResponse,
  type BriefingCalendarDay,
  type BriefingStatus,
  type CardCategory,
  type CardReviewDecision,
  type CardReviewStatus,
  type CollectorHeartbeat,
  type CollectorStatus,
  type DailyBriefing,
  type DraftCard,
  type DreamingMilestoneDraft,
  type DreamingProposal,
  type DreamingProposalKind,
  type DreamingProposalStatus,
  type EvolutionCandidateRule,
  type IngestSegmentsResponse,
  type InterceptedTriageLog,
  type LearnedPreferenceRule,
  type LearnedRuleConfidence,
  type LearnedRuleEvidence,
  type LearnedRuleKind,
  type LedgerAction,
  type NormalizedSessionSegment,
  type PreferenceLedgerSnapshot,
  type RedactionMeta,
  type SessionMessage,
  type SessionSource,
  type SourceRef,
  type UpdateDraftCardRequest,
  type WikiCommitRecord,
} from '@devbrain/shared';
import type { TraceStepInput } from '@devbrain/ai-core';
import { ConflictError, NotFoundError } from '../errors.js';
import * as schema from './schema.js';
import {
  agentRuns,
  agentRunSteps,
  appSettings,
  dailyBriefings,
  draftCards,
  dreamingProposals,
  learnedPreferenceRules,
  preferenceLedgerSnapshots,
  rawSessionSegments,
  sessionContexts,
  wikiCommits,
} from './schema.js';

const SETTINGS_KEY_APP = 'app_settings';
const SETTINGS_KEY_COLLECTOR_STATUS = 'collector_status';

/** 会话增量段的 Inbox 持久化租约状态 */
export type SegmentInboxStatus = 'pending' | 'leased' | 'done';

/** 默认租约有效期（15 分钟）：兼顾多切片慢模型蒸馏耗时与异常宕机后的自动回收 */
export const DEFAULT_SEGMENT_LEASE_TTL_MS = 15 * 60_000;

/** 未蒸馏增量段的内部读取结构 */
export interface StoredSessionSegment {
  id: string;
  userId: string;
  source: SessionSource;
  externalSessionId: string;
  seq: number;
  contentHash: string;
  projectName: string | null;
  capturedAt: string;
  messages: SessionMessage[] | null;
  redactionMeta: RedactionMeta;
  inboxStatus: SegmentInboxStatus;
  leaseToken: string | null;
  leasedUntil: string | null;
  distilledAt: string | null;
  createdAt: string;
}

/** 原子领单结果 */
export interface LeaseSegmentsResult {
  leaseToken: string;
  leasedUntil: string | null;
  segments: StoredSessionSegment[];
  activeLeasedCount: number;
}

/** 创建草稿卡片的入参 */
export interface CreateDraftCardInput {
  id?: string;
  briefingId: string;
  userId: string;
  category: CardCategory;
  title: string;
  summary: string;
  contentMd: string;
  tags: string[];
  sourceRefs: SourceRef[];
  redactionWarnings?: string[];
  userNote?: string | null;
  reviewStatus?: CardReviewStatus;
}

/** 记录 Wiki Git 提交的入参 */
export interface RecordWikiCommitInput {
  id?: string;
  userId: string;
  briefingId: string | null;
  commitHash: string;
  summary: string;
  changedFiles: string[];
  cardIds: string[];
  revertedByHash?: string | null;
}

/**
 * 统一数据仓储类：所有写入多表或统计变更的方法均通过 better-sqlite3 同步事务保证原子性。
 */
export class ServerRepository {
  constructor(private readonly db: BetterSQLite3Database<typeof schema>) {}

  /**
   * 幂等写入一批会话增量段。
   * 利用 (user_id, source, external_session_id, content_hash) 唯一索引 + onConflictDoNothing()，
   * 即使采集器重复扫描或断点重传，也不会插入重复数据。
   */
  ingestSegments(
    userId: string,
    segments: NormalizedSessionSegment[],
  ): IngestSegmentsResponse {
    const now = new Date().toISOString();

    return this.db.transaction((tx) => {
      let accepted = 0;
      let deduplicated = 0;
      const segmentIds: string[] = [];

      for (const seg of segments) {
        const id = crypto.randomUUID();
        const inserted = tx
          .insert(rawSessionSegments)
          .values({
            id,
            userId,
            source: seg.source,
            externalSessionId: seg.externalSessionId,
            seq: seg.seq,
            contentHash: seg.contentHash,
            projectName: seg.projectName ?? null,
            capturedAt: seg.capturedAt,
            rawPayload: JSON.stringify(seg.messages),
            redactionMetaJson: JSON.stringify(seg.redactionMeta),
            inboxStatus: 'pending',
            leaseToken: null,
            leasedUntil: null,
            distilledAt: null,
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: rawSessionSegments.id })
          .all();

        if (inserted.length > 0 && inserted[0]) {
          accepted += 1;
          segmentIds.push(inserted[0].id);
        } else {
          deduplicated += 1;
        }
      }

      return { accepted, deduplicated, segmentIds };
    });
  }

  /**
   * 按滚动水位线查询所有尚未蒸馏的会话增量段（不死卡自然日），
   * 保证晚间 18:30 之后产生的对话或跨天续聊都会在下一次简报中被正常处理。
   */
  listUndistilledSegments(
    userId: string,
    upToIso?: string,
  ): StoredSessionSegment[] {
    const conditions = [
      eq(rawSessionSegments.userId, userId),
      isNull(rawSessionSegments.distilledAt),
    ];
    if (upToIso) {
      conditions.push(lte(rawSessionSegments.capturedAt, upToIso));
    }

    const rows = this.db
      .select()
      .from(rawSessionSegments)
      .where(and(...conditions))
      .orderBy(asc(rawSessionSegments.capturedAt), asc(rawSessionSegments.seq))
      .all();

    return rows.map((row) => this.mapSessionSegmentRow(row));
  }

  /**
   * 原子领单（Inbox 状态机 `pending -> leased`）：
   * 在单个 SQLite 事务中领取所有未蒸馏的待处理段（包含 `pending` 及租约已过期的 `leased`），
   * 写入唯一 Fencing Token（lease_token）与过期时间（leased_until）。
   * 若当前无可领单记录，还会统计尚未过期的活跃租约数 activeLeasedCount，供上层区分“无新增量”与“并发占用”。
   */
  leaseUndistilledSegments(
    userId: string,
    options: {
      fromIso?: string;
      toExclusiveIso?: string;
      upToIso?: string;
      nowIso?: string;
      leaseTtlMs?: number;
      sources?: SessionSource[];
    } = {},
  ): LeaseSegmentsResult {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const ttlMs = options.leaseTtlMs ?? DEFAULT_SEGMENT_LEASE_TTL_MS;
    const nowMs = Date.parse(nowIso);
    const leasedUntil = new Date(
      (Number.isNaN(nowMs) ? Date.now() : nowMs) + ttlMs,
    ).toISOString();
    const leaseToken = crypto.randomUUID();
    const sourceFilter =
      options.sources && options.sources.length > 0 ? options.sources : undefined;

    return this.db.transaction((tx) => {
      const claimConditions = [
        eq(rawSessionSegments.userId, userId),
        isNull(rawSessionSegments.distilledAt),
        or(
          eq(rawSessionSegments.inboxStatus, 'pending'),
          and(
            eq(rawSessionSegments.inboxStatus, 'leased'),
            or(
              isNull(rawSessionSegments.leasedUntil),
              lte(rawSessionSegments.leasedUntil, nowIso),
            ),
          ),
        ),
      ];
      // 按自然日严格框定捕获时间窗口，防止历史漏扫会话被混入当天简报
      if (options.fromIso) {
        claimConditions.push(gte(rawSessionSegments.capturedAt, options.fromIso));
      }
      if (options.toExclusiveIso) {
        claimConditions.push(
          lt(rawSessionSegments.capturedAt, options.toExclusiveIso),
        );
      }
      if (options.upToIso) {
        claimConditions.push(lte(rawSessionSegments.capturedAt, options.upToIso));
      }
      if (sourceFilter) {
        claimConditions.push(inArray(rawSessionSegments.source, sourceFilter));
      }

      const candidates = tx
        .select()
        .from(rawSessionSegments)
        .where(and(...claimConditions))
        .orderBy(asc(rawSessionSegments.capturedAt), asc(rawSessionSegments.seq))
        .all();

      if (candidates.length === 0) {
        const activeConditions = [
          eq(rawSessionSegments.userId, userId),
          isNull(rawSessionSegments.distilledAt),
          eq(rawSessionSegments.inboxStatus, 'leased'),
          gt(rawSessionSegments.leasedUntil, nowIso),
        ];
        if (options.fromIso) {
          activeConditions.push(
            gte(rawSessionSegments.capturedAt, options.fromIso),
          );
        }
        if (options.toExclusiveIso) {
          activeConditions.push(
            lt(rawSessionSegments.capturedAt, options.toExclusiveIso),
          );
        }
        if (options.upToIso) {
          activeConditions.push(
            lte(rawSessionSegments.capturedAt, options.upToIso),
          );
        }
        if (sourceFilter) {
          activeConditions.push(inArray(rawSessionSegments.source, sourceFilter));
        }

        const activeRows = tx
          .select({ id: rawSessionSegments.id })
          .from(rawSessionSegments)
          .where(and(...activeConditions))
          .all();

        return {
          leaseToken,
          leasedUntil: null,
          segments: [],
          activeLeasedCount: activeRows.length,
        };
      }

      const candidateIds = candidates.map((row) => row.id);
      const leasedRows = tx
        .update(rawSessionSegments)
        .set({
          inboxStatus: 'leased',
          leaseToken,
          leasedUntil,
        })
        .where(
          and(
            eq(rawSessionSegments.userId, userId),
            inArray(rawSessionSegments.id, candidateIds),
          ),
        )
        .returning()
        .all();

      const rankById = new Map(candidateIds.map((id, idx) => [id, idx]));
      leasedRows.sort(
        (a, b) => (rankById.get(a.id) ?? 0) - (rankById.get(b.id) ?? 0),
      );

      return {
        leaseToken,
        leasedUntil,
        segments: leasedRows.map((row) => this.mapSessionSegmentRow(row)),
        activeLeasedCount: 0,
      };
    });
  }

  /**
   * 完结已领取租约（`leased -> done`）：
   * 强制校验 Fencing Token（lease_token = leaseToken），防止超时卡死的旧 Worker 在续任 Worker 接手后误写或误删原文。
   * 成功后同步写回 distilled_at 并清空 raw_payload。
   */
  completeLeasedSegments(
    userId: string,
    leaseToken: string,
    segmentIds: string[],
    distilledAtIso: string = new Date().toISOString(),
  ): number {
    if (segmentIds.length === 0) {
      return 0;
    }

    const updated = this.db
      .update(rawSessionSegments)
      .set({
        inboxStatus: 'done',
        leaseToken: null,
        leasedUntil: null,
        distilledAt: distilledAtIso,
        rawPayload: null,
      })
      .where(
        and(
          eq(rawSessionSegments.userId, userId),
          eq(rawSessionSegments.inboxStatus, 'leased'),
          eq(rawSessionSegments.leaseToken, leaseToken),
          inArray(rawSessionSegments.id, segmentIds),
        ),
      )
      .returning({ id: rawSessionSegments.id })
      .all();

    return updated.length;
  }

  /**
   * 失败即时释放租约（`leased -> pending`）：
   * 仅释放持有匹配 leaseToken 的记录，完整保留 raw_payload 以便立即重试或下个调度周期重领。
   */
  releaseLeasedSegments(
    userId: string,
    leaseToken: string,
    segmentIds?: string[],
  ): number {
    if (segmentIds && segmentIds.length === 0) {
      return 0;
    }

    const conditions = [
      eq(rawSessionSegments.userId, userId),
      eq(rawSessionSegments.inboxStatus, 'leased'),
      eq(rawSessionSegments.leaseToken, leaseToken),
    ];
    if (segmentIds) {
      conditions.push(inArray(rawSessionSegments.id, segmentIds));
    }

    const updated = this.db
      .update(rawSessionSegments)
      .set({
        inboxStatus: 'pending',
        leaseToken: null,
        leasedUntil: null,
      })
      .where(and(...conditions))
      .returning({ id: rawSessionSegments.id })
      .all();

    return updated.length;
  }

  /**
   * 服务重启自愈：将上次进程异常中断遗留在 leased 状态且尚未蒸馏完成的记录立即重置回 pending。
   */
  releaseOrphanedLeasedSegments(userId: string): number {
    const updated = this.db
      .update(rawSessionSegments)
      .set({
        inboxStatus: 'pending',
        leaseToken: null,
        leasedUntil: null,
      })
      .where(
        and(
          eq(rawSessionSegments.userId, userId),
          isNull(rawSessionSegments.distilledAt),
          eq(rawSessionSegments.inboxStatus, 'leased'),
        ),
      )
      .returning({ id: rawSessionSegments.id })
      .all();

    return updated.length;
  }

  /**
   * 蒸馏完成后标记增量段已处理，并立即将 raw_payload 置空清理。
   * 这是隐私保护的关键护栏：原始编码对话不长期滞留在服务端数据库中。
   */
  markSegmentsDistilledAndPurgePayload(
    userId: string,
    segmentIds: string[],
    distilledAtIso: string = new Date().toISOString(),
  ): number {
    if (segmentIds.length === 0) {
      return 0;
    }

    const updated = this.db
      .update(rawSessionSegments)
      .set({
        inboxStatus: 'done',
        leaseToken: null,
        leasedUntil: null,
        distilledAt: distilledAtIso,
        rawPayload: null,
      })
      .where(
        and(
          eq(rawSessionSegments.userId, userId),
          inArray(rawSessionSegments.id, segmentIds),
        ),
      )
      .returning({ id: rawSessionSegments.id })
      .all();

    return updated.length;
  }

  /**
   * 获取或创建指定自然日的每日简报记录。
   */
  createOrGetBriefing(
    userId: string,
    briefingDate: string,
    initialStatus: BriefingStatus = 'empty',
  ) {
    const existing = this.db
      .select()
      .from(dailyBriefings)
      .where(
        and(
          eq(dailyBriefings.userId, userId),
          eq(dailyBriefings.briefingDate, briefingDate),
        ),
      )
      .get();

    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .insert(dailyBriefings)
      .values({
        id,
        userId,
        briefingDate,
        status: initialStatus,
        overview: null,
        notifiedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();

    return this.db
      .select()
      .from(dailyBriefings)
      .where(
        and(
          eq(dailyBriefings.userId, userId),
          eq(dailyBriefings.briefingDate, briefingDate),
        ),
      )
      .get()!;
  }

  /** 创建一张待审草稿卡片 */
  createDraftCard(input: CreateDraftCardInput): DraftCard {
    const now = new Date().toISOString();
    const id = input.id ?? crypto.randomUUID();
    const row = {
      id,
      briefingId: input.briefingId,
      userId: input.userId,
      category: input.category,
      title: input.title,
      summary: input.summary,
      contentMd: input.contentMd,
      tagsJson: JSON.stringify(input.tags),
      sourceRefsJson: JSON.stringify(input.sourceRefs),
      redactionWarningsJson: JSON.stringify(input.redactionWarnings ?? []),
      userNote: input.userNote ?? null,
      reviewStatus: input.reviewStatus ?? 'pending',
      createdAt: now,
      updatedAt: now,
    };

    this.db.insert(draftCards).values(row).run();
    return this.mapDraftCardRow(row);
  }

  /** 统计属于指定大目录的草稿卡片数量（供设置页删除目录前检查是否仍被引用） */
  countDraftCardsByCategory(userId: string, category: CardCategory): number {
    const rows = this.db
      .select({ id: draftCards.id })
      .from(draftCards)
      .where(
        and(eq(draftCards.userId, userId), eq(draftCards.category, category)),
      )
      .all();
    return rows.length;
  }

  /** 按简报 ID 列出其下全部草稿卡片 */
  listDraftCardsByBriefing(userId: string, briefingId: string): DraftCard[] {
    const rows = this.db
      .select()
      .from(draftCards)
      .where(
        and(
          eq(draftCards.userId, userId),
          eq(draftCards.briefingId, briefingId),
        ),
      )
      .orderBy(asc(draftCards.createdAt))
      .all();

    return rows.map((row) => this.mapDraftCardRow(row));
  }

  /** 查询单张草稿卡片 */
  getDraftCardById(userId: string, cardId: string): DraftCard | null {
    const row = this.db
      .select()
      .from(draftCards)
      .where(and(eq(draftCards.userId, userId), eq(draftCards.id, cardId)))
      .get();

    return row ? this.mapDraftCardRow(row) : null;
  }

  /** 更新单张草稿卡片的审阅状态 */
  updateDraftCardStatus(
    userId: string,
    cardId: string,
    reviewStatus: CardReviewStatus,
  ): DraftCard | null {
    const now = new Date().toISOString();
    const updated = this.db
      .update(draftCards)
      .set({ reviewStatus, updatedAt: now })
      .where(and(eq(draftCards.userId, userId), eq(draftCards.id, cardId)))
      .returning()
      .get();

    return updated ? this.mapDraftCardRow(updated) : null;
  }

  /** 写入一条 Wiki Git 编译提交记录 */
  recordWikiCommit(input: RecordWikiCommitInput): WikiCommitRecord {
    const now = new Date().toISOString();
    const row = {
      id: input.id ?? crypto.randomUUID(),
      userId: input.userId,
      briefingId: input.briefingId,
      commitHash: input.commitHash,
      summary: input.summary,
      changedFilesJson: JSON.stringify(input.changedFiles),
      cardIdsJson: JSON.stringify(input.cardIds),
      revertedByHash: input.revertedByHash ?? null,
      createdAt: now,
    };

    this.db.insert(wikiCommits).values(row).run();
    return this.mapWikiCommitRow(row);
  }

  /** 按时间倒序列出所有 Wiki 编译提交历史（支持可选 limit/offset 分页） */
  listWikiCommits(
    userId: string,
    options: { limit?: number; offset?: number } = {},
  ): WikiCommitRecord[] {
    const baseQuery = this.db
      .select()
      .from(wikiCommits)
      .where(eq(wikiCommits.userId, userId))
      .orderBy(desc(wikiCommits.createdAt));

    const rows =
      options.limit !== undefined
        ? baseQuery
            .limit(options.limit)
            .offset(options.offset ?? 0)
            .all()
        : baseQuery.all();

    return rows.map((row) => this.mapWikiCommitRow(row));
  }

  /** 根据 Commit Hash 查询单条提交记录 */
  getWikiCommitByHash(
    userId: string,
    commitHash: string,
  ): WikiCommitRecord | null {
    const row = this.db
      .select()
      .from(wikiCommits)
      .where(
        and(
          eq(wikiCommits.userId, userId),
          eq(wikiCommits.commitHash, commitHash),
        ),
      )
      .get();

    return row ? this.mapWikiCommitRow(row) : null;
  }

  /**
   * Git 一键回滚成功后的数据库事务：
   * 1. 在 wiki_commits 中记录 reverted_by_hash；
   * 2. 把该次提交关联的、处于 compiled 状态的卡片全部重置回 pending，
   *    同时完整保留用户之前填写的 user_note 和标题正文修改，方便调整后重新编译入库。
   */
  markWikiCommitRevertedAndResetCards(
    userId: string,
    commitHash: string,
    revertCommitHash: string,
  ): string[] {
    return this.db.transaction((tx) => {
      const commitRow = tx
        .select()
        .from(wikiCommits)
        .where(
          and(
            eq(wikiCommits.userId, userId),
            eq(wikiCommits.commitHash, commitHash),
          ),
        )
        .get();

      if (!commitRow) {
        return [];
      }

      tx.update(wikiCommits)
        .set({ revertedByHash: revertCommitHash })
        .where(eq(wikiCommits.id, commitRow.id))
        .run();

      const cardIds = JSON.parse(commitRow.cardIdsJson) as string[];
      if (cardIds.length === 0) {
        return [];
      }

      const now = new Date().toISOString();
      const resetRows = tx
        .update(draftCards)
        .set({ reviewStatus: 'pending', updatedAt: now })
        .where(
          and(
            eq(draftCards.userId, userId),
            inArray(draftCards.id, cardIds),
            eq(draftCards.reviewStatus, 'compiled'),
          ),
        )
        .returning({ id: draftCards.id })
        .all();

      return resetRows.map((r) => r.id);
    });
  }

  /**
   * 汇总各自然日的简报状态、待审/总卡片数与尚未蒸馏的会话分段数，按日期倒序返回。
   */
  listBriefingCalendarDays(
    userId: string,
    formatDate: (date: Date) => string,
    limit = 30,
  ): BriefingCalendarDay[] {
    const dayMap = new Map<string, BriefingCalendarDay>();
    const ensureDay = (dateStr: string): BriefingCalendarDay => {
      let existing = dayMap.get(dateStr);
      if (!existing) {
        existing = {
          date: dateStr,
          hasBriefing: false,
          briefingStatus: null,
          cardCount: 0,
          pendingCardCount: 0,
          pendingSegmentCount: 0,
        };
        dayMap.set(dateStr, existing);
      }
      return existing;
    };

    const cardRows = this.db
      .select({
        briefingId: draftCards.briefingId,
        reviewStatus: draftCards.reviewStatus,
      })
      .from(draftCards)
      .where(eq(draftCards.userId, userId))
      .all();

    const countsByBriefingId = new Map<
      string,
      { total: number; pending: number }
    >();
    for (const card of cardRows) {
      const counts = countsByBriefingId.get(card.briefingId) ?? {
        total: 0,
        pending: 0,
      };
      counts.total += 1;
      if (card.reviewStatus === 'pending') {
        counts.pending += 1;
      }
      countsByBriefingId.set(card.briefingId, counts);
    }

    const briefingRows = this.db
      .select({
        id: dailyBriefings.id,
        briefingDate: dailyBriefings.briefingDate,
        status: dailyBriefings.status,
      })
      .from(dailyBriefings)
      .where(eq(dailyBriefings.userId, userId))
      .all();

    for (const row of briefingRows) {
      const entry = ensureDay(row.briefingDate);
      const counts = countsByBriefingId.get(row.id);
      entry.hasBriefing = true;
      entry.briefingStatus = row.status as BriefingStatus;
      entry.cardCount = counts?.total ?? 0;
      entry.pendingCardCount = counts?.pending ?? 0;
    }

    const pendingSegmentRows = this.db
      .select({ capturedAt: rawSessionSegments.capturedAt })
      .from(rawSessionSegments)
      .where(
        and(
          eq(rawSessionSegments.userId, userId),
          isNull(rawSessionSegments.distilledAt),
        ),
      )
      .all();

    for (const seg of pendingSegmentRows) {
      const parsedDate = new Date(seg.capturedAt);
      if (Number.isNaN(parsedDate.getTime())) continue;
      const entry = ensureDay(formatDate(parsedDate));
      entry.pendingSegmentCount += 1;
    }

    return [...dayMap.values()]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit);
  }

  /** 读取系统配置（若尚未保存则返回带默认值的完整结构，并附带采集器最近心跳状态） */
  getSettings(userId: string): AppSettings {
    const settingsRow = this.db
      .select()
      .from(appSettings)
      .where(
        and(eq(appSettings.userId, userId), eq(appSettings.key, SETTINGS_KEY_APP)),
      )
      .get();

    const collectorRow = this.db
      .select()
      .from(appSettings)
      .where(
        and(
          eq(appSettings.userId, userId),
          eq(appSettings.key, SETTINGS_KEY_COLLECTOR_STATUS),
        ),
      )
      .get();

    const base = settingsRow
      ? (JSON.parse(settingsRow.valueJson) as Record<string, unknown>)
      : { schedule: {}, notifier: {}, gitRemote: {} };

    const collectorStatus = collectorRow
      ? CollectorStatusSchema.parse(JSON.parse(collectorRow.valueJson))
      : this.defaultCollectorStatus();

    return AppSettingsSchema.parse({
      ...base,
      collectorStatus,
    });
  }

  /** 更新并持久化系统配置（保存 schedule/notifier/gitRemote/categories/briefingStyle，collectorStatus 为只读心跳聚合） */
  updateSettings(userId: string, next: AppSettings): AppSettings {
    const validated = AppSettingsSchema.parse(next);
    const persistable = {
      schedule: validated.schedule,
      notifier: validated.notifier,
      gitRemote: validated.gitRemote,
      categories: validated.categories,
      briefingStyle: validated.briefingStyle,
    };
    const now = new Date().toISOString();

    this.db
      .insert(appSettings)
      .values({
        userId,
        key: SETTINGS_KEY_APP,
        valueJson: JSON.stringify(persistable),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [appSettings.userId, appSettings.key],
        set: {
          valueJson: JSON.stringify(persistable),
          updatedAt: now,
        },
      })
      .run();

    return this.getSettings(userId);
  }

  /** 读取一批会话对应的历史滚动压缩摘要（供跨批次/跨天续聊衔接上下文） */
  getSessionContextsMap(
    userId: string,
    sessions: Array<{ source: SessionSource; externalSessionId: string }>,
  ): Map<string, string> {
    const result = new Map<string, string>();
    if (sessions.length === 0) {
      return result;
    }

    const rows = this.db
      .select()
      .from(sessionContexts)
      .where(eq(sessionContexts.userId, userId))
      .all();

    const wantedKeys = new Set(
      sessions.map((s) => `${s.source}::${s.externalSessionId}`),
    );
    for (const row of rows) {
      const key = `${row.source}::${row.externalSessionId}`;
      if (wantedKeys.has(key)) {
        result.set(key, row.rollingSummary);
      }
    }
    return result;
  }

  /** 新增或更新会话滚动压缩摘要 */
  upsertSessionContext(input: {
    userId: string;
    source: SessionSource;
    externalSessionId: string;
    rollingSummary: string;
    lastSeq: number;
  }): void {
    const now = new Date().toISOString();
    this.db
      .insert(sessionContexts)
      .values({
        id: crypto.randomUUID(),
        userId: input.userId,
        source: input.source,
        externalSessionId: input.externalSessionId,
        rollingSummary: input.rollingSummary,
        lastSeq: input.lastSeq,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          sessionContexts.userId,
          sessionContexts.source,
          sessionContexts.externalSessionId,
        ],
        set: {
          rollingSummary: input.rollingSummary,
          lastSeq: input.lastSeq,
          updatedAt: now,
        },
      })
      .run();
  }

  /** 按自然日查询简报并挂载其全部卡片 */
  getBriefingByDate(
    userId: string,
    briefingDate: string,
  ): DailyBriefing | null {
    const row = this.db
      .select()
      .from(dailyBriefings)
      .where(
        and(
          eq(dailyBriefings.userId, userId),
          eq(dailyBriefings.briefingDate, briefingDate),
        ),
      )
      .get();

    if (!row) return null;
    return this.hydrateBriefing(row);
  }

  /** 按 ID 查询简报并挂载其全部卡片 */
  getBriefingById(userId: string, briefingId: string): DailyBriefing | null {
    const row = this.db
      .select()
      .from(dailyBriefings)
      .where(
        and(
          eq(dailyBriefings.userId, userId),
          eq(dailyBriefings.id, briefingId),
        ),
      )
      .get();

    if (!row) return null;
    return this.hydrateBriefing(row);
  }

  /** 获取最新日期的一份每日简报 */
  getLatestBriefing(userId: string): DailyBriefing | null {
    const row = this.db
      .select()
      .from(dailyBriefings)
      .where(eq(dailyBriefings.userId, userId))
      .orderBy(desc(dailyBriefings.briefingDate))
      .limit(1)
      .get();

    if (!row) return null;
    return this.hydrateBriefing(row);
  }

  /**
   * 同日重跑蒸馏时向简报追加新卡片（绝不覆盖用户已审阅过的旧卡片）。
   * 若简报原本已处于 completed 状态，有新卡片进来时自动重开为 ready_for_review 并清空 notified_at，
   * 确保晚上兜底推送还能提醒用户处理新增条目。
   */
  appendCardsToBriefing(
    userId: string,
    briefingId: string,
    cards: CreateDraftCardInput[],
    overview: string,
  ): DailyBriefing {
    return this.db.transaction((tx) => {
      const briefing = tx
        .select()
        .from(dailyBriefings)
        .where(
          and(
            eq(dailyBriefings.userId, userId),
            eq(dailyBriefings.id, briefingId),
          ),
        )
        .get();

      if (!briefing) {
        throw new NotFoundError(`Briefing not found: ${briefingId}`);
      }

      const now = new Date().toISOString();
      for (const card of cards) {
        tx.insert(draftCards)
          .values({
            id: card.id ?? crypto.randomUUID(),
            briefingId,
            userId,
            category: card.category,
            title: card.title,
            summary: card.summary,
            contentMd: card.contentMd,
            tagsJson: JSON.stringify(card.tags),
            sourceRefsJson: JSON.stringify(card.sourceRefs),
            redactionWarningsJson: JSON.stringify(
              card.redactionWarnings ?? [],
            ),
            userNote: card.userNote ?? null,
            reviewStatus: card.reviewStatus ?? 'pending',
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      tx.update(dailyBriefings)
        .set({
          status: 'ready_for_review',
          overview,
          notifiedAt: null,
          updatedAt: now,
        })
        .where(eq(dailyBriefings.id, briefingId))
        .run();

      const updatedRow = tx
        .select()
        .from(dailyBriefings)
        .where(eq(dailyBriefings.id, briefingId))
        .get()!;

      const cardRows = tx
        .select()
        .from(draftCards)
        .where(
          and(
            eq(draftCards.userId, userId),
            eq(draftCards.briefingId, briefingId),
          ),
        )
        .orderBy(asc(draftCards.createdAt))
        .all();

      return this.mapBriefingRow(
        updatedRow,
        cardRows.map((r) => this.mapDraftCardRow(r)),
      );
    });
  }

  /** 更新简报状态/概览/通知时间 */
  updateBriefingStatus(
    userId: string,
    briefingId: string,
    patch: {
      status?: BriefingStatus;
      overview?: string | null;
      notifiedAt?: string | null;
    },
  ): DailyBriefing {
    const now = new Date().toISOString();
    const updated = this.db
      .update(dailyBriefings)
      .set({
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.overview !== undefined ? { overview: patch.overview } : {}),
        ...(patch.notifiedAt !== undefined
          ? { notifiedAt: patch.notifiedAt }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(dailyBriefings.userId, userId),
          eq(dailyBriefings.id, briefingId),
        ),
      )
      .returning()
      .get();

    if (!updated) {
      throw new NotFoundError(`Briefing not found: ${briefingId}`);
    }
    return this.hydrateBriefing(updated);
  }

  /**
   * 局部更新单张草稿卡片（标题、正文、分类、用户备注或待审状态）。
   * 护栏：已经编译入库（compiled）的卡片禁止直接修改，需先回滚对应的 Wiki 提交后再编辑。
   */
  updateDraftCard(
    userId: string,
    cardId: string,
    patch: UpdateDraftCardRequest,
  ): DraftCard {
    const existing = this.db
      .select()
      .from(draftCards)
      .where(and(eq(draftCards.userId, userId), eq(draftCards.id, cardId)))
      .get();

    if (!existing) {
      throw new NotFoundError(`Draft card not found: ${cardId}`);
    }
    if (existing.reviewStatus === 'compiled') {
      throw new ConflictError(
        'Cannot edit a card that has already been compiled into the Wiki; revert the commit first.',
      );
    }

    const now = new Date().toISOString();
    const updated = this.db
      .update(draftCards)
      .set({
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.contentMd !== undefined
          ? { contentMd: patch.contentMd }
          : {}),
        ...(patch.tags !== undefined
          ? { tagsJson: JSON.stringify(patch.tags) }
          : {}),
        ...(patch.userNote !== undefined ? { userNote: patch.userNote } : {}),
        ...(patch.reviewStatus !== undefined
          ? { reviewStatus: patch.reviewStatus }
          : {}),
        updatedAt: now,
      })
      .where(and(eq(draftCards.userId, userId), eq(draftCards.id, cardId)))
      .returning()
      .get()!;

    return this.mapDraftCardRow(updated);
  }

  /** 批量应用审阅提交时附带的单卡决策与备注 */
  applyReviewDecisions(
    userId: string,
    briefingId: string,
    decisions: CardReviewDecision[],
  ): void {
    if (decisions.length === 0) return;

    this.db.transaction((tx) => {
      const now = new Date().toISOString();
      for (const decision of decisions) {
        const card = tx
          .select()
          .from(draftCards)
          .where(
            and(
              eq(draftCards.userId, userId),
              eq(draftCards.briefingId, briefingId),
              eq(draftCards.id, decision.cardId),
            ),
          )
          .get();

        if (!card) {
          throw new NotFoundError(
            `Draft card ${decision.cardId} not found in briefing ${briefingId}`,
          );
        }
        if (card.reviewStatus === 'compiled') {
          throw new ConflictError(
            `Draft card ${decision.cardId} is already compiled`,
          );
        }

        tx.update(draftCards)
          .set({
            reviewStatus: decision.reviewStatus,
            ...(decision.userNote !== undefined
              ? { userNote: decision.userNote }
              : {}),
            updatedAt: now,
          })
          .where(eq(draftCards.id, decision.cardId))
          .run();
      }
    });
  }

  /** 将已成功写入 Wiki 并完成 Git Commit 的卡片流转为 compiled */
  markCardsCompiled(userId: string, cardIds: string[]): void {
    if (cardIds.length === 0) return;
    const now = new Date().toISOString();
    this.db
      .update(draftCards)
      .set({ reviewStatus: 'compiled', updatedAt: now })
      .where(
        and(eq(draftCards.userId, userId), inArray(draftCards.id, cardIds)),
      )
      .run();
  }

  /** 根据旗下卡片状态自动刷新简报是否已全部审阅完成 */
  refreshBriefingCompletionStatus(
    userId: string,
    briefingId: string,
  ): DailyBriefing {
    const cards = this.listDraftCardsByBriefing(userId, briefingId);
    const hasUnfinished = cards.some(
      (c) => c.reviewStatus === 'pending' || c.reviewStatus === 'approved',
    );
    const nextStatus: BriefingStatus =
      cards.length === 0
        ? 'empty'
        : hasUnfinished
          ? 'ready_for_review'
          : 'completed';

    return this.updateBriefingStatus(userId, briefingId, { status: nextStatus });
  }

  /** 创建一条 Agent 运行追踪主记录 */
  createAgentRun(input: {
    userId: string;
    runType: AgentRunType;
    targetId: string | null;
    modelSummary: string;
  }): AgentRun {
    const now = new Date().toISOString();
    const row = {
      id: crypto.randomUUID(),
      userId: input.userId,
      runType: input.runType,
      targetId: input.targetId,
      status: 'running',
      modelSummary: input.modelSummary,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      durationMs: 0,
      errorMessage: null,
      createdAt: now,
      finishedAt: null,
    };

    this.db.insert(agentRuns).values(row).run();
    return this.mapAgentRunRow(row, []);
  }

  /** 追加一条 Agent 单步执行明细 */
  appendAgentRunStep(
    runId: string,
    stepIndex: number,
    step: TraceStepInput,
  ): AgentRunStep {
    const now = new Date().toISOString();
    const row = {
      id: crypto.randomUUID(),
      runId,
      stepIndex,
      stepName: step.stepName,
      toolName: step.toolName ?? null,
      inputSummary: step.inputSummary,
      outputSummary: step.outputSummary,
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      durationMs: step.durationMs,
      status: step.status,
      createdAt: now,
    };

    this.db.insert(agentRunSteps).values(row).run();
    return this.mapAgentRunStepRow(row);
  }

  /** 结束 Agent 运行并回写状态、Token 总耗与耗时 */
  finishAgentRun(
    runId: string,
    input: {
      status: Exclude<AgentRunStatus, 'running'>;
      totalInputTokens: number;
      totalOutputTokens: number;
      durationMs: number;
      errorMessage?: string | null;
    },
  ): AgentRun {
    const now = new Date().toISOString();
    const updated = this.db
      .update(agentRuns)
      .set({
        status: input.status,
        totalInputTokens: input.totalInputTokens,
        totalOutputTokens: input.totalOutputTokens,
        durationMs: input.durationMs,
        errorMessage: input.errorMessage ?? null,
        finishedAt: now,
      })
      .where(eq(agentRuns.id, runId))
      .returning()
      .get();

    if (!updated) {
      throw new NotFoundError(`Agent run not found: ${runId}`);
    }

    const steps = this.db
      .select()
      .from(agentRunSteps)
      .where(eq(agentRunSteps.runId, runId))
      .orderBy(asc(agentRunSteps.stepIndex))
      .all()
      .map((s) => this.mapAgentRunStepRow(s));

    return this.mapAgentRunRow(updated, steps);
  }

  /**
   * 服务端重启自愈清理：
   * 若上一次运行期间进程意外中断，可能会把某条 agent_runs 永远遗留在 running 状态。
   * 启动时统一将其标记为 failed，避免前端追踪列表长期显示假运行态。
   */
  failOrphanedRunningRuns(
    userId: string,
    reason = 'Server restarted while agent run was in progress',
  ): number {
    const now = new Date().toISOString();
    const updated = this.db
      .update(agentRuns)
      .set({
        status: 'failed',
        errorMessage: reason,
        finishedAt: now,
      })
      .where(and(eq(agentRuns.userId, userId), eq(agentRuns.status, 'running')))
      .returning({ id: agentRuns.id })
      .all();

    return updated.length;
  }

  /** 列出近期 Agent 运行记录（按时间倒序，支持 runType / status 过滤与分页） */
  listAgentRuns(
    userId: string,
    options: {
      limit?: number;
      offset?: number;
      runType?: AgentRunType;
      status?: AgentRunStatus;
    } = {},
  ): AgentRun[] {
    const conditions = [eq(agentRuns.userId, userId)];
    if (options.runType) {
      conditions.push(eq(agentRuns.runType, options.runType));
    }
    if (options.status) {
      conditions.push(eq(agentRuns.status, options.status));
    }

    const rows = this.db
      .select()
      .from(agentRuns)
      .where(and(...conditions))
      .orderBy(desc(agentRuns.createdAt))
      .limit(options.limit ?? 30)
      .offset(options.offset ?? 0)
      .all();

    return rows.map((row) => this.mapAgentRunRow(row));
  }

  /** 获取单次 Agent 运行详情（含全部有序步骤明细） */
  getAgentRunById(userId: string, runId: string): AgentRun | null {
    const row = this.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.userId, userId), eq(agentRuns.id, runId)))
      .get();

    if (!row) return null;

    const steps = this.db
      .select()
      .from(agentRunSteps)
      .where(eq(agentRunSteps.runId, runId))
      .orderBy(asc(agentRunSteps.stepIndex))
      .all()
      .map((s) => this.mapAgentRunStepRow(s));

    return this.mapAgentRunRow(row, steps);
  }

  /** 保存采集器心跳状态 */
  saveCollectorHeartbeat(
    userId: string,
    heartbeat: CollectorHeartbeat,
  ): CollectorStatus {
    const current = this.getCollectorStatus(userId);
    const now = new Date().toISOString();
    const nextStatus: CollectorStatus = {
      lastHeartbeatAt: now,
      lastSyncAt: heartbeat.lastSyncAt ?? current.lastSyncAt,
      hostname: heartbeat.hostname,
      collectorVersion: heartbeat.collectorVersion,
      activeAdapters: heartbeat.activeAdapters,
      queuedCount: heartbeat.queuedCount,
      // 仅当本次心跳主动携带 adapterProbes 时保存，避免旧版采集器继续沿用陈旧探测快照
      ...(heartbeat.adapterProbes
        ? { adapterProbes: heartbeat.adapterProbes }
        : {}),
    };

    this.upsertCollectorStatus(userId, nextStatus, now);
    return nextStatus;
  }

  /** 在收到采集器新增量段上报时刷新最近同步时间戳 */
  touchCollectorSync(userId: string, syncedAtIso: string): void {
    const current = this.getCollectorStatus(userId);
    const nextStatus: CollectorStatus = {
      ...current,
      lastSyncAt: syncedAtIso,
    };
    this.upsertCollectorStatus(userId, nextStatus, syncedAtIso);
  }

  /** 按本地 Agent 来源汇总当前库内的待蒸馏、已蒸馏片段数量与最近入库时间 */
  getSegmentStatsBySource(
    userId: string,
  ): Record<
    AgentSource,
    {
      pendingSegments: number;
      doneSegments: number;
      lastIngestedAt: string | null;
    }
  > {
    const stats: Record<
      AgentSource,
      {
        pendingSegments: number;
        doneSegments: number;
        lastIngestedAt: string | null;
      }
    > = {
      codex: { pendingSegments: 0, doneSegments: 0, lastIngestedAt: null },
      gemini: { pendingSegments: 0, doneSegments: 0, lastIngestedAt: null },
      trae: { pendingSegments: 0, doneSegments: 0, lastIngestedAt: null },
      workbuddy: { pendingSegments: 0, doneSegments: 0, lastIngestedAt: null },
    };

    const rows = this.db
      .select({
        source: rawSessionSegments.source,
        distilledAt: rawSessionSegments.distilledAt,
        createdAt: rawSessionSegments.createdAt,
      })
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.userId, userId))
      .all();

    for (const row of rows) {
      const parsed = AgentSourceSchema.safeParse(row.source);
      if (!parsed.success) continue;
      const bucket = stats[parsed.data];
      if (row.distilledAt === null) {
        bucket.pendingSegments += 1;
      } else {
        bucket.doneSegments += 1;
      }
      if (!bucket.lastIngestedAt || row.createdAt > bucket.lastIngestedAt) {
        bucket.lastIngestedAt = row.createdAt;
      }
    }

    return stats;
  }

  getCollectorStatus(userId: string): CollectorStatus {
    const row = this.db
      .select()
      .from(appSettings)
      .where(
        and(
          eq(appSettings.userId, userId),
          eq(appSettings.key, SETTINGS_KEY_COLLECTOR_STATUS),
        ),
      )
      .get();

    if (!row) {
      return this.defaultCollectorStatus();
    }
    return CollectorStatusSchema.parse(JSON.parse(row.valueJson));
  }

  private upsertCollectorStatus(
    userId: string,
    status: CollectorStatus,
    updatedAt: string,
  ): void {
    this.db
      .insert(appSettings)
      .values({
        userId,
        key: SETTINGS_KEY_COLLECTOR_STATUS,
        valueJson: JSON.stringify(status),
        updatedAt,
      })
      .onConflictDoUpdate({
        target: [appSettings.userId, appSettings.key],
        set: {
          valueJson: JSON.stringify(status),
          updatedAt,
        },
      })
      .run();
  }

  private defaultCollectorStatus(): CollectorStatus {
    return {
      lastHeartbeatAt: null,
      lastSyncAt: null,
      hostname: null,
      collectorVersion: null,
      activeAdapters: [],
      queuedCount: 0,
    };
  }

  private mapSessionSegmentRow(
    row: typeof rawSessionSegments.$inferSelect,
  ): StoredSessionSegment {
    return {
      id: row.id,
      userId: row.userId,
      source: row.source as SessionSource,
      externalSessionId: row.externalSessionId,
      seq: row.seq,
      contentHash: row.contentHash,
      projectName: row.projectName,
      capturedAt: row.capturedAt,
      messages: row.rawPayload
        ? (JSON.parse(row.rawPayload) as SessionMessage[])
        : null,
      redactionMeta: JSON.parse(row.redactionMetaJson) as RedactionMeta,
      inboxStatus: row.inboxStatus as SegmentInboxStatus,
      leaseToken: row.leaseToken,
      leasedUntil: row.leasedUntil,
      distilledAt: row.distilledAt,
      createdAt: row.createdAt,
    };
  }

  private hydrateBriefing(
    row: typeof dailyBriefings.$inferSelect,
  ): DailyBriefing {
    const cards = this.listDraftCardsByBriefing(row.userId, row.id);
    return this.mapBriefingRow(row, cards);
  }

  private mapBriefingRow(
    row: typeof dailyBriefings.$inferSelect,
    cards?: DraftCard[],
  ): DailyBriefing {
    return {
      id: row.id,
      userId: row.userId,
      briefingDate: row.briefingDate,
      status: row.status as BriefingStatus,
      overview: row.overview,
      notifiedAt: row.notifiedAt,
      cards,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapAgentRunRow(
    row: typeof agentRuns.$inferSelect,
    steps?: AgentRunStep[],
  ): AgentRun {
    return {
      id: row.id,
      userId: row.userId,
      runType: row.runType as AgentRunType,
      targetId: row.targetId,
      status: row.status as AgentRunStatus,
      modelSummary: row.modelSummary,
      totalInputTokens: row.totalInputTokens,
      totalOutputTokens: row.totalOutputTokens,
      durationMs: row.durationMs,
      errorMessage: row.errorMessage,
      steps,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    };
  }

  private mapAgentRunStepRow(
    row: typeof agentRunSteps.$inferSelect,
  ): AgentRunStep {
    return {
      id: row.id,
      runId: row.runId,
      stepIndex: row.stepIndex,
      stepName: row.stepName,
      toolName: row.toolName,
      inputSummary: row.inputSummary,
      outputSummary: row.outputSummary,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      durationMs: row.durationMs,
      status: row.status as 'succeeded' | 'failed',
      createdAt: row.createdAt,
    };
  }

  private mapDraftCardRow(row: typeof draftCards.$inferSelect): DraftCard {
    return {
      id: row.id,
      briefingId: row.briefingId,
      userId: row.userId,
      category: row.category as CardCategory,
      title: row.title,
      summary: row.summary,
      contentMd: row.contentMd,
      tags: JSON.parse(row.tagsJson) as string[],
      sourceRefs: JSON.parse(row.sourceRefsJson) as SourceRef[],
      redactionWarnings: JSON.parse(row.redactionWarningsJson) as string[],
      userNote: row.userNote,
      reviewStatus: row.reviewStatus as CardReviewStatus,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** 列出近期全部草稿卡片（供 Phase 8 履历提炼与 Phase 9 审阅反馈挖掘使用） */
  listRecentDraftCards(userId: string, limit = 200): DraftCard[] {
    const rows = this.db
      .select()
      .from(draftCards)
      .where(eq(draftCards.userId, userId))
      .orderBy(desc(draftCards.createdAt))
      .limit(limit)
      .all();
    return rows.map((r) => this.mapDraftCardRow(r));
  }

  // ==================== Phase 8: Dreaming 反刍提案仓储 ====================

  /** 批量持久化一次只读反刍巡检产出的待确认提案（全部以 pending 初始状态入库） */
  createDreamingProposals(
    userId: string,
    runId: string,
    proposals: Array<{
      kind: DreamingProposalKind;
      title: string;
      rationale: string;
      targetPaths: string[];
      primaryPath: string | null;
      suggestedAction: string;
      draftCardPayload: DreamingMilestoneDraft | null;
    }>,
  ): DreamingProposal[] {
    if (proposals.length === 0) return [];
    const now = new Date().toISOString();
    return this.db.transaction((tx) => {
      const created: DreamingProposal[] = [];
      for (const item of proposals) {
        const row = {
          id: crypto.randomUUID(),
          userId,
          runId,
          kind: item.kind,
          status: 'pending' as const,
          title: item.title,
          rationale: item.rationale,
          targetPathsJson: JSON.stringify(item.targetPaths),
          primaryPath: item.primaryPath,
          suggestedAction: item.suggestedAction,
          draftCardJson: item.draftCardPayload
            ? JSON.stringify(item.draftCardPayload)
            : null,
          appliedCommitHash: null,
          createdCardId: null,
          createdAt: now,
          updatedAt: now,
        };
        tx.insert(dreamingProposals).values(row).run();
        created.push(this.mapDreamingProposalRow(row));
      }
      return created;
    });
  }

  /** 按时间倒序列出反刍提案，可选按 pending / applied / dismissed 状态筛选 */
  listDreamingProposals(
    userId: string,
    options: { status?: DreamingProposalStatus; limit?: number } = {},
  ): DreamingProposal[] {
    const conditions = [eq(dreamingProposals.userId, userId)];
    if (options.status) {
      conditions.push(eq(dreamingProposals.status, options.status));
    }
    const rows = this.db
      .select()
      .from(dreamingProposals)
      .where(and(...conditions))
      .orderBy(desc(dreamingProposals.createdAt))
      .limit(options.limit ?? 50)
      .all();
    return rows.map((r) => this.mapDreamingProposalRow(r));
  }

  /** 按 ID 集合查询待执行提案（供 applyDreamingProposals 批量读取） */
  getDreamingProposalsByIds(userId: string, ids: string[]): DreamingProposal[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .select()
      .from(dreamingProposals)
      .where(
        and(
          eq(dreamingProposals.userId, userId),
          inArray(dreamingProposals.id, ids),
        ),
      )
      .all();
    return rows.map((r) => this.mapDreamingProposalRow(r));
  }

  /** 提案执行成功后回写 applied 状态，并关联生成的 Git Commit Hash 或履历草稿卡 ID */
  markDreamingProposalApplied(
    userId: string,
    proposalId: string,
    patch: { appliedCommitHash?: string | null; createdCardId?: string | null },
  ): DreamingProposal {
    const now = new Date().toISOString();
    const updated = this.db
      .update(dreamingProposals)
      .set({
        status: 'applied',
        ...(patch.appliedCommitHash !== undefined
          ? { appliedCommitHash: patch.appliedCommitHash }
          : {}),
        ...(patch.createdCardId !== undefined
          ? { createdCardId: patch.createdCardId }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(dreamingProposals.userId, userId),
          eq(dreamingProposals.id, proposalId),
        ),
      )
      .returning()
      .get();
    if (!updated) {
      throw new NotFoundError(`Dreaming proposal not found: ${proposalId}`);
    }
    return this.mapDreamingProposalRow(updated);
  }

  /** 忽略单条待确认提案（已执行的提案不可忽略，需通过 Git 回滚处理） */
  dismissDreamingProposal(
    userId: string,
    proposalId: string,
  ): DreamingProposal {
    const now = new Date().toISOString();
    const existing = this.db
      .select()
      .from(dreamingProposals)
      .where(
        and(
          eq(dreamingProposals.userId, userId),
          eq(dreamingProposals.id, proposalId),
        ),
      )
      .get();
    if (!existing) {
      throw new NotFoundError(`Dreaming proposal not found: ${proposalId}`);
    }
    if (existing.status === 'applied') {
      throw new ConflictError('Cannot dismiss a proposal that was already applied');
    }
    const updated = this.db
      .update(dreamingProposals)
      .set({ status: 'dismissed', updatedAt: now })
      .where(eq(dreamingProposals.id, proposalId))
      .returning()
      .get()!;
    return this.mapDreamingProposalRow(updated);
  }

  // ==================== Phase 9: 偏好自进化与版本账本仓储 ====================

  /** 列出用户的 AI 自进化规则（enabledOnly=true 供蒸馏流水线实时加载生效规则） */
  listLearnedPreferenceRules(
    userId: string,
    options: { enabledOnly?: boolean } = {},
  ): LearnedPreferenceRule[] {
    const conditions = [eq(learnedPreferenceRules.userId, userId)];
    if (options.enabledOnly) {
      conditions.push(eq(learnedPreferenceRules.enabled, 1));
    }
    const rows = this.db
      .select()
      .from(learnedPreferenceRules)
      .where(and(...conditions))
      .orderBy(desc(learnedPreferenceRules.createdAt))
      .all();
    return rows.map((r) => this.mapLearnedRuleRow(r));
  }

  /**
   * 原子采纳一组候选自进化规则，自动去重并在学习账本中追加一条不可变版本快照。
   */
  adoptLearnedPreferenceRules(
    userId: string,
    evolutionRunId: string | null,
    candidates: EvolutionCandidateRule[],
  ): {
    addedRules: LearnedPreferenceRule[];
    allRules: LearnedPreferenceRule[];
    snapshot: PreferenceLedgerSnapshot;
  } {
    return this.db.transaction((tx) => {
      const now = new Date().toISOString();
      const existingRows = tx
        .select()
        .from(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.userId, userId))
        .all();
      const existingKeys = new Set(
        existingRows.map(
          (r) => `${r.kind}::${r.value.trim().toLowerCase()}`,
        ),
      );

      const addedRules: LearnedPreferenceRule[] = [];
      for (const cand of candidates) {
        const normKey = `${cand.kind}::${cand.value.trim().toLowerCase()}`;
        if (existingKeys.has(normKey)) continue;
        existingKeys.add(normKey);

        const row = {
          id: crypto.randomUUID(),
          userId,
          evolutionRunId,
          origin: 'auto_learned',
          kind: cand.kind,
          value: cand.value.trim(),
          enabled: 1,
          confidence: cand.confidence,
          rationale: cand.rationale.trim(),
          evidenceJson: JSON.stringify(cand.evidence),
          createdAt: now,
          updatedAt: now,
        };
        tx.insert(learnedPreferenceRules).values(row).run();
        addedRules.push(this.mapLearnedRuleRow(row));
      }

      const allRules = tx
        .select()
        .from(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.userId, userId))
        .orderBy(desc(learnedPreferenceRules.createdAt))
        .all()
        .map((r) => this.mapLearnedRuleRow(r));

      const summary =
        addedRules.length > 0
          ? `采纳 ${addedRules.length} 条自进化规则：${addedRules.map((r) => r.value).join(' / ')}`
          : '所选规则已存在，保持账本同步';

      const snapshot = this.appendLedgerSnapshotInTx(tx, {
        userId,
        action: 'adopt_rules',
        summary,
        rules: allRules,
        rolledBackFromVersion: null,
      });

      return { addedRules, allRules, snapshot };
    });
  }

  /** 单条启停自进化规则，并在同一 SQLite 事务内追加新的学习账本版本快照 */
  toggleLearnedPreferenceRule(
    userId: string,
    ruleId: string,
    enabled: boolean,
  ): { rule: LearnedPreferenceRule; snapshot: PreferenceLedgerSnapshot } {
    return this.db.transaction((tx) => {
      const now = new Date().toISOString();
      const updated = tx
        .update(learnedPreferenceRules)
        .set({ enabled: enabled ? 1 : 0, updatedAt: now })
        .where(
          and(
            eq(learnedPreferenceRules.userId, userId),
            eq(learnedPreferenceRules.id, ruleId),
          ),
        )
        .returning()
        .get();
      if (!updated) {
        throw new NotFoundError(`Learned preference rule not found: ${ruleId}`);
      }

      const allRules = tx
        .select()
        .from(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.userId, userId))
        .orderBy(desc(learnedPreferenceRules.createdAt))
        .all()
        .map((r) => this.mapLearnedRuleRow(r));

      const snapshot = this.appendLedgerSnapshotInTx(tx, {
        userId,
        action: 'toggle_rule',
        summary: `${enabled ? '重新启用' : '停用'}自进化规则：${updated.value}`,
        rules: allRules,
        rolledBackFromVersion: null,
      });

      return { rule: this.mapLearnedRuleRow(updated), snapshot };
    });
  }

  /** 删除单条自进化规则并追加版本快照（因快照保留完整历史规则集合，仍可一键回滚恢复） */
  deleteLearnedPreferenceRule(
    userId: string,
    ruleId: string,
  ): { deletedId: string; snapshot: PreferenceLedgerSnapshot } {
    return this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(learnedPreferenceRules)
        .where(
          and(
            eq(learnedPreferenceRules.userId, userId),
            eq(learnedPreferenceRules.id, ruleId),
          ),
        )
        .get();
      if (!existing) {
        throw new NotFoundError(`Learned preference rule not found: ${ruleId}`);
      }

      tx.delete(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.id, ruleId))
        .run();

      const allRules = tx
        .select()
        .from(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.userId, userId))
        .orderBy(desc(learnedPreferenceRules.createdAt))
        .all()
        .map((r) => this.mapLearnedRuleRow(r));

      const snapshot = this.appendLedgerSnapshotInTx(tx, {
        userId,
        action: 'delete_rule',
        summary: `删除自进化规则：${existing.value}`,
        rules: allRules,
        rolledBackFromVersion: null,
      });

      return { deletedId: ruleId, snapshot };
    });
  }

  /** 按版本号倒序列出学习账本历史快照（供前端展示时间线与回滚入口） */
  listPreferenceLedgerSnapshots(
    userId: string,
    limit = 30,
  ): PreferenceLedgerSnapshot[] {
    const rows = this.db
      .select()
      .from(preferenceLedgerSnapshots)
      .where(eq(preferenceLedgerSnapshots.userId, userId))
      .orderBy(desc(preferenceLedgerSnapshots.version))
      .limit(limit)
      .all();
    return rows.map((r) => this.mapLedgerSnapshotRow(r));
  }

  /**
   * 一键回滚学习账本至指定历史版本号（targetVersion），并追加一条新的 rollback 快照，
   * 保证每一次回滚本身也是可追溯、可再次反悔的。
   */
  rollbackPreferenceLedger(
    userId: string,
    targetVersion: number,
  ): {
    rules: LearnedPreferenceRule[];
    snapshot: PreferenceLedgerSnapshot;
  } {
    return this.db.transaction((tx) => {
      const targetRow = tx
        .select()
        .from(preferenceLedgerSnapshots)
        .where(
          and(
            eq(preferenceLedgerSnapshots.userId, userId),
            eq(preferenceLedgerSnapshots.version, targetVersion),
          ),
        )
        .get();

      if (!targetRow) {
        throw new NotFoundError(
          `Preference ledger version ${targetVersion} not found`,
        );
      }

      const restoredRules = JSON.parse(
        targetRow.rulesSnapshotJson,
      ) as LearnedPreferenceRule[];

      tx.delete(learnedPreferenceRules)
        .where(eq(learnedPreferenceRules.userId, userId))
        .run();

      for (const rule of restoredRules) {
        tx.insert(learnedPreferenceRules)
          .values({
            id: rule.id,
            userId,
            evolutionRunId: rule.evolutionRunId ?? null,
            origin: 'auto_learned',
            kind: rule.kind,
            value: rule.value,
            enabled: rule.enabled ? 1 : 0,
            confidence: rule.confidence,
            rationale: rule.rationale,
            evidenceJson: JSON.stringify(rule.evidence),
            createdAt: rule.createdAt,
            updatedAt: rule.updatedAt,
          })
          .run();
      }

      const snapshot = this.appendLedgerSnapshotInTx(tx, {
        userId,
        action: 'rollback',
        summary: `回滚至版本 v${targetVersion}（恢复 ${restoredRules.length} 条规则）`,
        rules: restoredRules,
        rolledBackFromVersion: targetVersion,
      });

      return { rules: restoredRules, snapshot };
    });
  }

  /**
   * 查询近期因命中 AI 自进化排除规则而被跳过的蒸馏片段审计日志（防误杀透明回放）。
   */
  listInterceptedTriageLogs(
    userId: string,
    limit = 30,
  ): InterceptedTriageLog[] {
    const userRuns = this.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(eq(agentRuns.userId, userId), eq(agentRuns.runType, 'distill')),
      )
      .all();
    const runIds = userRuns.map((r) => r.id);
    if (runIds.length === 0) return [];

    const rows = this.db
      .select()
      .from(agentRunSteps)
      .where(
        and(
          inArray(agentRunSteps.runId, runIds),
          eq(agentRunSteps.stepName, 'distill.triage.auto_intercepted'),
        ),
      )
      .orderBy(desc(agentRunSteps.createdAt))
      .limit(limit)
      .all();

    return rows.map((row) => {
      const match = row.outputSummary.match(/\[自进化规则拦截:\s*([^\]]+)\]/);
      return {
        stepId: row.id,
        runId: row.runId,
        source: row.toolName,
        inputSummary: row.inputSummary,
        outputSummary: row.outputSummary,
        matchedRule: match?.[1]?.trim() ?? null,
        createdAt: row.createdAt,
      };
    });
  }

  private appendLedgerSnapshotInTx(
    tx: Parameters<Parameters<BetterSQLite3Database<typeof schema>['transaction']>[0]>[0],
    params: {
      userId: string;
      action: LedgerAction;
      summary: string;
      rules: LearnedPreferenceRule[];
      rolledBackFromVersion: number | null;
    },
  ): PreferenceLedgerSnapshot {
    const latest = tx
      .select({ version: preferenceLedgerSnapshots.version })
      .from(preferenceLedgerSnapshots)
      .where(eq(preferenceLedgerSnapshots.userId, params.userId))
      .orderBy(desc(preferenceLedgerSnapshots.version))
      .limit(1)
      .get();

    const nextVersion = (latest?.version ?? 0) + 1;
    const now = new Date().toISOString();
    const row = {
      id: crypto.randomUUID(),
      userId: params.userId,
      version: nextVersion,
      action: params.action,
      summary: params.summary,
      rulesSnapshotJson: JSON.stringify(params.rules),
      rolledBackFromVersion: params.rolledBackFromVersion,
      createdAt: now,
    };
    tx.insert(preferenceLedgerSnapshots).values(row).run();
    return this.mapLedgerSnapshotRow(row);
  }

  private mapDreamingProposalRow(
    row: typeof dreamingProposals.$inferSelect,
  ): DreamingProposal {
    return {
      id: row.id,
      userId: row.userId,
      runId: row.runId,
      kind: row.kind as DreamingProposalKind,
      status: row.status as DreamingProposalStatus,
      title: row.title,
      rationale: row.rationale,
      targetPaths: JSON.parse(row.targetPathsJson) as string[],
      primaryPath: row.primaryPath,
      suggestedAction: row.suggestedAction,
      draftCardPayload: row.draftCardJson
        ? (JSON.parse(row.draftCardJson) as DreamingMilestoneDraft)
        : null,
      appliedCommitHash: row.appliedCommitHash,
      createdCardId: row.createdCardId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapLearnedRuleRow(
    row: typeof learnedPreferenceRules.$inferSelect,
  ): LearnedPreferenceRule {
    return {
      id: row.id,
      userId: row.userId,
      evolutionRunId: row.evolutionRunId,
      origin: 'auto_learned',
      kind: row.kind as LearnedRuleKind,
      value: row.value,
      enabled: row.enabled === 1,
      confidence: row.confidence as LearnedRuleConfidence,
      rationale: row.rationale,
      evidence: JSON.parse(row.evidenceJson) as LearnedRuleEvidence[],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapLedgerSnapshotRow(
    row: typeof preferenceLedgerSnapshots.$inferSelect,
  ): PreferenceLedgerSnapshot {
    return {
      id: row.id,
      userId: row.userId,
      version: row.version,
      action: row.action as LedgerAction,
      summary: row.summary,
      rules: JSON.parse(row.rulesSnapshotJson) as LearnedPreferenceRule[],
      rolledBackFromVersion: row.rolledBackFromVersion,
      createdAt: row.createdAt,
    };
  }

  /** 聚合过去 24 小时 Agent 自治战报（Phase 10C） */
  getAutonomousDigest(
    userId: string,
    nowIso: string = new Date().toISOString(),
    windowHours = 24,
  ): AutonomousDigestResponse {
    const nowMs = Date.parse(nowIso);
    const cutoffIso = new Date(
      (Number.isNaN(nowMs) ? Date.now() : nowMs) - windowHours * 3600_000,
    ).toISOString();

    const recentCommits = this.db
      .select()
      .from(wikiCommits)
      .where(
        and(
          eq(wikiCommits.userId, userId),
          gte(wikiCommits.createdAt, cutoffIso),
        ),
      )
      .orderBy(desc(wikiCommits.createdAt))
      .all()
      .map((r) => this.mapWikiCommitRow(r));

    const autoDreamingCommits = recentCommits.filter(
      (c) =>
        c.summary.startsWith('[自动反刍]') ||
        c.summary.startsWith('[反刍整理]'),
    );

    const recentCompiledCards = this.db
      .select({ id: draftCards.id })
      .from(draftCards)
      .where(
        and(
          eq(draftCards.userId, userId),
          eq(draftCards.reviewStatus, 'compiled'),
          gte(draftCards.updatedAt, cutoffIso),
        ),
      )
      .all();

    const pendingCards = this.db
      .select({
        category: draftCards.category,
        redactionWarningsJson: draftCards.redactionWarningsJson,
      })
      .from(draftCards)
      .where(
        and(
          eq(draftCards.userId, userId),
          eq(draftCards.reviewStatus, 'pending'),
        ),
      )
      .all();

    let pendingCareerCardCount = 0;
    let pendingWarningCardCount = 0;
    for (const c of pendingCards) {
      if (c.category === 'career') pendingCareerCardCount += 1;
      const warnings = JSON.parse(c.redactionWarningsJson) as string[];
      if (warnings.length > 0) pendingWarningCardCount += 1;
    }

    const recentDistillRunIds = this.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.userId, userId),
          eq(agentRuns.runType, 'distill'),
          gte(agentRuns.createdAt, cutoffIso),
        ),
      )
      .all()
      .map((r) => r.id);

    let autoInterceptedCount = 0;
    if (recentDistillRunIds.length > 0) {
      autoInterceptedCount = this.db
        .select({ id: agentRunSteps.id })
        .from(agentRunSteps)
        .where(
          and(
            inArray(agentRunSteps.runId, recentDistillRunIds),
            eq(agentRunSteps.stepName, 'distill.triage.auto_intercepted'),
          ),
        )
        .all().length;
    }

    return {
      windowHours,
      generatedAt: nowIso,
      autoCompiledCardCount: recentCompiledCards.length,
      autoDreamingCommits,
      autoInterceptedCount,
      pendingReviewCardCount: pendingCards.length,
      pendingCareerCardCount,
      pendingWarningCardCount,
    };
  }

  private mapWikiCommitRow(
    row: typeof wikiCommits.$inferSelect,
  ): WikiCommitRecord {
    return {
      id: row.id,
      userId: row.userId,
      briefingId: row.briefingId,
      commitHash: row.commitHash,
      summary: row.summary,
      changedFiles: JSON.parse(row.changedFilesJson) as string[],
      cardIds: JSON.parse(row.cardIdsJson) as string[],
      revertedByHash: row.revertedByHash,
      createdAt: row.createdAt,
    };
  }
}
