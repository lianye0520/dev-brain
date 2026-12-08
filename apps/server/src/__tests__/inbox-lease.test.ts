/**
 * Inbox 持久化租约状态机（pending -> leased -> done）单元测试与并发集成测试。
 * 覆盖：
 * 1. 旧版 SQLite 库无损幂等迁移（自动补齐三列 + 索引 + 回填历史已蒸馏记录为 done）；
 * 2. 原子领单、activeLeasedCount 识别、TTL 过期自动回收与 Fencing Token 防错删护栏；
 * 3. 双 Orchestrator 实例跨内存锁并发拦截、失败即时释放租约与重启遗留租约自愈。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type {
  GenerateStructuredParams,
  GenerateToolTurnParams,
  LlmGateway,
  TokenUsage,
} from '@devbrain/ai-core';
import { createDatabase, type DatabaseHandle } from '../db/client.js';
import { ServerRepository } from '../db/repositories.js';
import { rawSessionSegments } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { AgentOrchestrator } from '../services/orchestrator.js';
import { WikiStore } from '../wiki/wiki-store.js';

interface LeaseHarness {
  dir: string;
  dbHandle: DatabaseHandle;
}

const harnesses: LeaseHarness[] = [];

class ProgrammableGateway implements LlmGateway {
  constructor(
    private readonly onStructuredHandler: (
      params: GenerateStructuredParams<z.ZodTypeAny>,
    ) => Promise<{ object: unknown; usage?: TokenUsage }>,
  ) {}

  getModelSummary(): string {
    return 'programmable: mock';
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{ object: z.infer<TSchema>; usage: TokenUsage; modelId: string }> {
    const res = await this.onStructuredHandler(params);
    return {
      object: params.schema.parse(res.object),
      usage: res.usage ?? { inputTokens: 80, outputTokens: 30 },
      modelId: 'mock-model',
    };
  }

  async generateToolTurn(_params: GenerateToolTurnParams) {
    return {
      text: 'done',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0 },
      modelId: 'mock-model',
    };
  }
}

async function createTempDb() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-lease-'));
  const dbPath = path.join(dir, 'devbrain.db');
  const dbHandle = createDatabase(dbPath);
  harnesses.push({ dir, dbHandle });
  return { dir, dbPath, dbHandle, repo: new ServerRepository(dbHandle.db) };
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.dbHandle.close();
    await fs.rm(h.dir, { recursive: true, force: true });
  }
});

describe('Inbox persistent lease state machine', () => {
  it('migrates legacy raw_session_segments idempotently and backfills done status', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-legacy-'));
    const dbPath = path.join(dir, 'legacy.db');

    try {
      // 模拟旧版本表结构（不含 inbox_status / lease_token / leased_until 三列）
      const rawSqlite = new Database(dbPath);
      rawSqlite.exec(`
        CREATE TABLE raw_session_segments (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'local',
          source TEXT NOT NULL,
          external_session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          project_name TEXT,
          captured_at TEXT NOT NULL,
          raw_payload TEXT,
          redaction_meta_json TEXT NOT NULL,
          distilled_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      rawSqlite
        .prepare(
          `INSERT INTO raw_session_segments
           (id, user_id, source, external_session_id, seq, content_hash, project_name, captured_at, raw_payload, redaction_meta_json, distilled_at, created_at)
           VALUES (?, 'local', 'codex', 'sess-old', ?, ?, 'legacy', ?, ?, '{"totalHits":0,"ruleCounts":{}}', ?, ?)`,
        )
        .run(
          'seg-done-old',
          0,
          'hash-done',
          '2026-12-01T10:00:00.000Z',
          null,
          '2026-12-01T18:30:00.000Z',
          '2026-12-01T10:00:00.000Z',
        );
      rawSqlite
        .prepare(
          `INSERT INTO raw_session_segments
           (id, user_id, source, external_session_id, seq, content_hash, project_name, captured_at, raw_payload, redaction_meta_json, distilled_at, created_at)
           VALUES (?, 'local', 'codex', 'sess-old', ?, ?, 'legacy', ?, ?, '{"totalHits":0,"ruleCounts":{}}', NULL, ?)`,
        )
        .run(
          'seg-pending-old',
          1,
          'hash-pend',
          '2026-12-02T10:00:00.000Z',
          JSON.stringify([{ role: 'user', content: '待蒸馏旧记录' }]),
          '2026-12-02T10:00:00.000Z',
        );
      rawSqlite.close();

      // 首次打开执行幂等迁移
      const handle1 = createDatabase(dbPath);
      const cols = handle1.sqlite
        .prepare('PRAGMA table_info(raw_session_segments)')
        .all() as Array<{ name: string }>;
      expect(cols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['inbox_status', 'lease_token', 'leased_until']),
      );

      const doneRow = handle1.db
        .select()
        .from(rawSessionSegments)
        .where(eq(rawSessionSegments.id, 'seg-done-old'))
        .get();
      const pendingRow = handle1.db
        .select()
        .from(rawSessionSegments)
        .where(eq(rawSessionSegments.id, 'seg-pending-old'))
        .get();
      expect(doneRow?.inboxStatus).toBe('done');
      expect(pendingRow?.inboxStatus).toBe('pending');
      handle1.close();

      // 再次打开确认完全幂等无报错
      const handle2 = createDatabase(dbPath);
      const repo2 = new ServerRepository(handle2.db);
      expect(repo2.listUndistilledSegments('local')).toHaveLength(1);
      handle2.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('claims pending segments atomically, reclaims expired leases, and enforces fencing token on complete/release', async () => {
    const { dbHandle, repo } = await createTempDb();

    const ingest = repo.ingestSegments('local', [
      {
        source: 'codex',
        externalSessionId: 'sess-lease',
        seq: 0,
        contentHash: 'h-lease-1',
        projectName: 'dev-brain',
        capturedAt: '2026-12-08T01:00:00.000Z',
        messages: [{ role: 'user', content: '租约状态机设计' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);
    const segId = ingest.segmentIds[0]!;

    // 1. Worker A 在 t0 领单成功，TTL 60 秒
    const claimA = repo.leaseUndistilledSegments('local', {
      upToIso: '2026-12-08T01:05:00.000Z',
      nowIso: '2026-12-08T01:05:00.000Z',
      leaseTtlMs: 60_000,
    });
    expect(claimA.segments).toHaveLength(1);
    expect(claimA.segments[0]?.inboxStatus).toBe('leased');
    expect(claimA.segments[0]?.leaseToken).toBe(claimA.leaseToken);

    // 2. Worker B 在 TTL 内争抢应空手而归，且感知到 activeLeasedCount = 1
    const claimBDuringLease = repo.leaseUndistilledSegments('local', {
      upToIso: '2026-12-08T01:05:30.000Z',
      nowIso: '2026-12-08T01:05:30.000Z',
      leaseTtlMs: 60_000,
    });
    expect(claimBDuringLease.segments).toHaveLength(0);
    expect(claimBDuringLease.activeLeasedCount).toBe(1);

    // 3. TTL 过期后 Worker B 自动回收领单并拿到新的 leaseToken
    const claimBAfterExpiry = repo.leaseUndistilledSegments('local', {
      upToIso: '2026-12-08T01:06:05.000Z',
      nowIso: '2026-12-08T01:06:05.000Z',
      leaseTtlMs: 60_000,
    });
    expect(claimBAfterExpiry.segments).toHaveLength(1);
    expect(claimBAfterExpiry.leaseToken).not.toBe(claimA.leaseToken);

    // 4. 迟到的旧 Worker A 用旧 Fencing Token 尝试完结或释放必须被拦截
    expect(
      repo.completeLeasedSegments('local', claimA.leaseToken, [segId]),
    ).toBe(0);
    expect(
      repo.releaseLeasedSegments('local', claimA.leaseToken, [segId]),
    ).toBe(0);

    const rowAfterStaleAttempts = dbHandle.db
      .select()
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.id, segId))
      .get();
    expect(rowAfterStaleAttempts?.inboxStatus).toBe('leased');
    expect(rowAfterStaleAttempts?.leaseToken).toBe(claimBAfterExpiry.leaseToken);
    expect(rowAfterStaleAttempts?.rawPayload).not.toBeNull();

    // 5. 新 Worker B 凭有效 leaseToken 完结并销毁 raw_payload
    expect(
      repo.completeLeasedSegments(
        'local',
        claimBAfterExpiry.leaseToken,
        [segId],
        '2026-12-08T01:06:20.000Z',
      ),
    ).toBe(1);
    const doneRow = dbHandle.db
      .select()
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.id, segId))
      .get();
    expect(doneRow?.inboxStatus).toBe('done');
    expect(doneRow?.leaseToken).toBeNull();
    expect(doneRow?.leasedUntil).toBeNull();
    expect(doneRow?.distilledAt).toBe('2026-12-08T01:06:20.000Z');
    expect(doneRow?.rawPayload).toBeNull();
  });

  it('prevents cross-instance reentrancy, releases lease on failure, and recovers orphaned leases on startup', async () => {
    const { dir, dbHandle, repo } = await createTempDb();
    const wikiStore = new WikiStore(path.join(dir, 'wiki-repo'));
    await wikiStore.init();

    const ingest = repo.ingestSegments('local', [
      {
        source: 'gemini',
        externalSessionId: 'sess-concurrent',
        seq: 0,
        contentHash: 'h-conc-1',
        projectName: 'worker-pool',
        capturedAt: '2026-12-08T01:00:00.000Z',
        messages: [{ role: 'user', content: '防止两个 Worker 重复蒸馏' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);
    const segId = ingest.segmentIds[0]!;

    let releaseGatewayA!: () => void;
    let rejectGatewayA!: (err: Error) => void;
    const gateStarted = new Promise<void>((resolve) => {
      releaseGatewayA = resolve;
    });
    const gateFinish = new Promise<never>((_resolve, reject) => {
      rejectGatewayA = reject;
    });

    const gatewayA = new ProgrammableGateway(async () => {
      releaseGatewayA();
      return gateFinish;
    });

    let gatewayBCalls = 0;
    const gatewayB = new ProgrammableGateway(async (params) => {
      gatewayBCalls += 1;
      if (params.schemaName === 'SessionChunkTriage') {
        return {
          object: {
            hasValue: true,
            valuableHighlights: [
              {
                topic: 'Inbox 租约防重入机制',
                categoryHint: 'career',
                keyPoints: ['pending -> leased -> done', 'Fencing Token'],
                evidenceSummary: '通过租约防并发重入',
              },
            ],
            updatedRollingSummary: '完成租约分析',
          },
        };
      }
      return {
        object: {
          overview: '完成 Inbox 租约梳理。',
          cards: [
            {
              category: 'career',
              title: 'Inbox 持久化租约防重入设计',
              summary: '用租约状态机防止并发重复蒸馏。',
              contentMd: '## 背景与难题\n\n并发触发会重复蒸馏。',
              tags: ['sqlite', 'lease'],
              sourceSegmentIds: [],
              redactionWarnings: [],
            },
          ],
        },
      };
    });

    // 两个独立 Orchestrator 实例不共享内存锁，完全依赖 SQLite 持久化租约协同
    const fixedNow = new Date('2026-12-08T09:00:00.000Z');
    const orchestratorA = new AgentOrchestrator(repo, wikiStore, gatewayA, {
      now: () => fixedNow,
    });
    const orchestratorB = new AgentOrchestrator(repo, wikiStore, gatewayB, {
      now: () => fixedNow,
    });

    const runA = orchestratorA.generateDailyBriefing('local', '2026-12-08');
    await gateStarted;

    // Orchestrator A 卡在 LLM 调用期间，Orchestrator B 领单应立即被 ConflictError 拦截且不调 LLM
    await expect(
      orchestratorB.generateDailyBriefing('local', '2026-12-08'),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(gatewayBCalls).toBe(0);

    // 模拟 Gateway A 异常失败 -> 租约立即释放回 pending 且保留 raw_payload
    rejectGatewayA(new Error('Upstream gateway timeout'));
    await expect(runA).rejects.toThrow('Upstream gateway timeout');

    const rowAfterFail = dbHandle.db
      .select()
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.id, segId))
      .get();
    expect(rowAfterFail?.inboxStatus).toBe('pending');
    expect(rowAfterFail?.leaseToken).toBeNull();
    expect(rowAfterFail?.rawPayload).not.toBeNull();

    // 随后 Orchestrator B 重试成功，进入 done 且 raw_payload 被清理
    const retryRes = await orchestratorB.generateDailyBriefing(
      'local',
      '2026-12-08',
    );
    expect(retryRes.generatedCardCount).toBe(1);
    expect(gatewayBCalls).toBe(2);

    const rowAfterSuccess = dbHandle.db
      .select()
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.id, segId))
      .get();
    expect(rowAfterSuccess?.inboxStatus).toBe('done');
    expect(rowAfterSuccess?.rawPayload).toBeNull();

    // 验证重启遗留租约自愈：手动置一条未蒸馏记录为 leased，调用 releaseOrphanedLeasedSegments 后应归位 pending
    const seg2 = repo.ingestSegments('local', [
      {
        source: 'codex',
        externalSessionId: 'sess-crash',
        seq: 0,
        contentHash: 'h-crash-1',
        capturedAt: '2026-12-08T02:00:00.000Z',
        messages: [{ role: 'user', content: '模拟进程重启恢复' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);
    repo.leaseUndistilledSegments('local');
    expect(repo.releaseOrphanedLeasedSegments('local')).toBe(1);

    const recoveredRow = dbHandle.db
      .select()
      .from(rawSessionSegments)
      .where(eq(rawSessionSegments.id, seg2.segmentIds[0]!))
      .get();
    expect(recoveredRow?.inboxStatus).toBe('pending');
    expect(recoveredRow?.leaseToken).toBeNull();
  });

  it('按 sources 过滤认领时仅锁定指定来源，其余来源保持 pending', async () => {
    const { repo } = await createTempDb();
    repo.ingestSegments('local', [
      {
        source: 'codex',
        externalSessionId: 'sess-filter-codex',
        seq: 0,
        contentHash: 'h-filter-codex',
        capturedAt: '2026-12-08T03:00:00.000Z',
        messages: [{ role: 'user', content: 'codex backlog' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
      {
        source: 'trae',
        externalSessionId: 'sess-filter-trae',
        seq: 0,
        contentHash: 'h-filter-trae',
        capturedAt: '2026-12-08T03:01:00.000Z',
        messages: [{ role: 'user', content: 'trae target' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
      {
        source: 'workbuddy',
        externalSessionId: 'sess-filter-wb',
        seq: 0,
        contentHash: 'h-filter-wb',
        capturedAt: '2026-12-08T03:02:00.000Z',
        messages: [{ role: 'user', content: 'workbuddy target' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);

    const leased = repo.leaseUndistilledSegments('local', {
      sources: ['trae', 'workbuddy'],
    });
    expect(leased.segments.map((s) => s.source)).toEqual(['trae', 'workbuddy']);

    const remainingPending = repo.leaseUndistilledSegments('local');
    expect(remainingPending.segments.map((s) => s.source)).toEqual(['codex']);
  });
});
