/**
 * 服务端数据仓储层（ServerRepository）。
 * 封装所有对 SQLite 的读写事务，向路由层与后续 Agent 编排层提供语义清晰的数据操作接口：
 * 1. 会话增量段幂等写入、滚动水位线查询、蒸馏后清空 raw_payload；
 * 2. 每日简报与草稿卡片状态流转；
 * 3. Wiki Git 提交记录与一键回滚后的卡片状态恢复；
 * 4. 系统配置与采集器在线心跳持久化。
 */
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lte } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  AppSettingsSchema,
  CollectorStatusSchema,
  type AppSettings,
  type BriefingStatus,
  type CardCategory,
  type CardReviewStatus,
  type CollectorHeartbeat,
  type CollectorStatus,
  type DraftCard,
  type IngestSegmentsResponse,
  type NormalizedSessionSegment,
  type RedactionMeta,
  type SessionMessage,
  type SessionSource,
  type SourceRef,
  type WikiCommitRecord,
} from '@devbrain/shared';
import * as schema from './schema.js';
import {
  appSettings,
  dailyBriefings,
  draftCards,
  rawSessionSegments,
  wikiCommits,
} from './schema.js';

const SETTINGS_KEY_APP = 'app_settings';
const SETTINGS_KEY_COLLECTOR_STATUS = 'collector_status';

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
  distilledAt: string | null;
  createdAt: string;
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

    return rows.map((row) => ({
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
      distilledAt: row.distilledAt,
      createdAt: row.createdAt,
    }));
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

  /** 按时间倒序列出所有 Wiki 编译提交历史 */
  listWikiCommits(userId: string): WikiCommitRecord[] {
    const rows = this.db
      .select()
      .from(wikiCommits)
      .where(eq(wikiCommits.userId, userId))
      .orderBy(desc(wikiCommits.createdAt))
      .all();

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

  /** 更新并持久化系统配置（仅保存 schedule/notifier/gitRemote，collectorStatus 为只读心跳聚合） */
  updateSettings(userId: string, next: AppSettings): AppSettings {
    const validated = AppSettingsSchema.parse(next);
    const persistable = {
      schedule: validated.schedule,
      notifier: validated.notifier,
      gitRemote: validated.gitRemote,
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

  private getCollectorStatus(userId: string): CollectorStatus {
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
