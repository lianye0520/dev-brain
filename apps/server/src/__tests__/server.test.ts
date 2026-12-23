/**
 * Server HTTP API 与数据库仓储端到端集成测试。
 * 全部运行在临时 SQLite 与临时 Git 仓库之上，通过 Hono 的 app.request() 直接测试路由、
 * 鉴权中间件、幂等入库与蒸馏后清理、手动 URL 提取与降级提示、Wiki API 及回滚联动卡片恢复。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeBindConfig, type ServerConfig } from '../config.js';
import { createDatabase, type DatabaseHandle } from '../db/client.js';
import { ServerRepository } from '../db/repositories.js';
import { createApp } from '../app.js';
import { WikiStore } from '../wiki/wiki-store.js';
import { probeLocalAgentDirectories } from '../services/agent-probe.js';

interface TestHarness {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  repo: ServerRepository;
  wikiStore: WikiStore;
  dir: string;
}

const harnesses: TestHarness[] = [];

async function setupHarness(
  overrides: Partial<ServerConfig> = {},
  fetcher?: typeof fetch,
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-server-test-'));
  const config: ServerConfig = {
    port: 3100,
    host: '127.0.0.1',
    dataDir: dir,
    dbPath: path.join(dir, 'devbrain.db'),
    wikiDir: path.join(dir, 'wiki-repo'),
    webDistDir: undefined,
    apiToken: undefined,
    webAccessToken: undefined,
    defaultUserId: 'local',
    ...overrides,
  };

  const dbHandle = createDatabase(config.dbPath);
  const repo = new ServerRepository(dbHandle.db);
  const wikiStore = new WikiStore(config.wikiDir);
  await wikiStore.init();

  harnesses.push({ config, dbHandle, repo, wikiStore, dir });

  const app = createApp({ config, repo, wikiStore, fetcher });
  return { app, config, dbHandle, repo, wikiStore, dir };
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.dbHandle.close();
    await fs.rm(h.dir, { recursive: true, force: true });
  }
});

describe('Server configuration & API integration', () => {
  it('enforces auth tokens when binding non-loopback hosts', () => {
    expect(() =>
      assertSafeBindConfig({
        port: 3100,
        host: '0.0.0.0',
        dataDir: '/tmp/d',
        dbPath: '/tmp/d/db.sqlite',
        wikiDir: '/tmp/d/wiki',
        apiToken: undefined,
        webAccessToken: undefined,
        defaultUserId: 'local',
      }),
    ).toThrow(/API_TOKEN.*WEB_ACCESS_TOKEN/);

    expect(() =>
      assertSafeBindConfig({
        port: 3100,
        host: '127.0.0.1',
        dataDir: '/tmp/d',
        dbPath: '/tmp/d/db.sqlite',
        wikiDir: '/tmp/d/wiki',
        apiToken: undefined,
        webAccessToken: undefined,
        defaultUserId: 'local',
      }),
    ).not.toThrow();

    expect(() =>
      assertSafeBindConfig({
        port: 3100,
        host: '0.0.0.0',
        dataDir: '/tmp/d',
        dbPath: '/tmp/d/db.sqlite',
        wikiDir: '/tmp/d/wiki',
        apiToken: 'api-secret',
        webAccessToken: 'web-secret',
        defaultUserId: 'local',
      }),
    ).not.toThrow();
  });

  it('enforces Bearer token auth while keeping /api/health public', async () => {
    const { app } = await setupHarness({
      apiToken: 'collector-secret',
      webAccessToken: 'web-secret',
    });

    const healthRes = await app.request('/api/health');
    expect(healthRes.status).toBe(200);

    const unauthorizedIngest = await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ segments: [] }),
    });
    expect(unauthorizedIngest.status).toBe(401);

    const unauthorizedSettings = await app.request('/api/settings');
    expect(unauthorizedSettings.status).toBe(401);

    const authorizedSettings = await app.request('/api/settings', {
      headers: { Authorization: 'Bearer web-secret' },
    });
    expect(authorizedSettings.status).toBe(200);
  });

  it('deduplicates ingested segments, queries rolling watermark, and purges raw_payload after distillation', async () => {
    const { app, repo } = await setupHarness({ apiToken: 'api-secret' });

    const payload = {
      segments: [
        {
          source: 'codex',
          externalSessionId: 'sess-100',
          seq: 0,
          contentHash: 'hash-0',
          projectName: 'dev-brain',
          capturedAt: '2026-12-06T11:00:00.000Z',
          messages: [{ role: 'user', content: 'Optimize SQLite WAL concurrency' }],
          redactionMeta: { totalHits: 1, ruleCounts: { secret_key: 1 } },
        },
        {
          source: 'gemini',
          externalSessionId: 'sess-200',
          seq: 0,
          contentHash: 'hash-1',
          capturedAt: '2026-12-06T15:00:00.000Z',
          messages: [{ role: 'user', content: 'Explain Drizzle transactions' }],
          redactionMeta: { totalHits: 0, ruleCounts: {} },
        },
      ],
    };

    const firstRes = await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer api-secret',
      },
      body: JSON.stringify(payload),
    });
    expect(firstRes.status).toBe(200);
    const firstJson = await firstRes.json();
    expect(firstJson.accepted).toBe(2);
    expect(firstJson.deduplicated).toBe(0);

    // 重复投递同一批片段应幂等跳过
    const secondRes = await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer api-secret',
      },
      body: JSON.stringify(payload),
    });
    const secondJson = await secondRes.json();
    expect(secondJson.accepted).toBe(0);
    expect(secondJson.deduplicated).toBe(2);

    // 滚动水位线查询应返回两条待蒸馏段且带有原始消息
    const undistilled = repo.listUndistilledSegments('local');
    expect(undistilled).toHaveLength(2);
    expect(undistilled[0]?.messages?.[0]?.content).toContain('SQLite WAL');

    // 模拟蒸馏完成：标记 distilled_at 并清空 raw_payload
    const purgedCount = repo.markSegmentsDistilledAndPurgePayload(
      'local',
      [undistilled[0]!.id],
      '2026-12-06T11:30:00.000Z',
    );
    expect(purgedCount).toBe(1);
    expect(repo.listUndistilledSegments('local')).toHaveLength(1);

    const rowAfterPurge = repo['db']
      .select()
      .from((await import('../db/schema.js')).rawSessionSegments)
      .all()
      .find((r) => r.id === undistilled[0]!.id);
    expect(rowAfterPurge?.rawPayload).toBeNull();
    expect(rowAfterPurge?.distilledAt).toBe('2026-12-06T11:30:00.000Z');
  });

  it('handles manual ingest for text, mocked HTML URL, and 422 fallback when fetch fails', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('blocked.example.com')) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(
        '<html><head><title>Node Event Loop</title></head><body><script>bad()</script><article><p>Timers and microtasks run in order.</p></article></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    };

    const { app, repo } = await setupHarness({}, mockFetch);

    // 1. 纯文本手动投喂
    const textRes = await app.request('/api/ingest/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Kafka 消费幂等笔记',
        text: '使用业务唯一键去重。',
        tags: ['kafka'],
      }),
    });
    expect(textRes.status).toBe(200);
    expect((await textRes.json()).accepted).toBe(1);

    // 2. 抓取成功提取 HTML 正文
    const urlRes = await app.request('/api/ingest/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://good.example.com/post' }),
    });
    expect(urlRes.status).toBe(200);
    const urlJson = await urlRes.json();
    expect(urlJson.accepted).toBe(1);
    expect(urlJson.title).toBe('Node Event Loop');

    const segments = repo.listUndistilledSegments('local');
    expect(segments).toHaveLength(2);
    expect(segments[1]?.messages?.[0]?.content).not.toContain('bad()');
    expect(segments[1]?.messages?.[0]?.content).toContain('Timers and microtasks');

    // 3. 抓取 403 失败返回 422 并引导直接粘贴正文
    const failRes = await app.request('/api/ingest/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://blocked.example.com/article' }),
    });
    expect(failRes.status).toBe(422);
    const failJson = await failRes.json();
    expect(failJson.error).toContain('paste the article text');
  });

  it('persists collector heartbeat and updates app settings', async () => {
    const { app } = await setupHarness();

    const hbRes = await app.request('/api/collector/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        collectorVersion: '0.1.0',
        hostname: 'macbook-pro.local',
        activeAdapters: ['codex', 'gemini'],
        queuedCount: 2,
      }),
    });
    expect(hbRes.status).toBe(200);

    const putRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '0 19 * * *',
          reminderCron: '30 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: {
          type: 'bark',
          enabled: true,
          barkUrl: 'https://api.day.app/demo-key',
        },
        gitRemote: {
          enabled: false,
          branch: 'main',
          autoPush: false,
        },
      }),
    });
    expect(putRes.status).toBe(200);

    const getRes = await app.request('/api/settings');
    expect(getRes.status).toBe(200);
    const settings = await getRes.json();
    expect(settings.schedule.distillCron).toBe('0 19 * * *');
    expect(settings.notifier.type).toBe('bark');
    expect(settings.collectorStatus.hostname).toBe('macbook-pro.local');
    expect(settings.collectorStatus.activeAdapters).toEqual(['codex', 'gemini']);
  });

  it('serves wiki pages/commits/diff and resets compiled cards to pending with userNote preserved on revert', async () => {
    const { app, repo, wikiStore } = await setupHarness();

    // 准备一条简报和一张已编译的卡片（附带 userNote）
    const briefing = repo.createOrGetBriefing('local', '2026-12-06', 'completed');
    const card = repo.createDraftCard({
      briefingId: briefing.id,
      userId: 'local',
      category: 'career',
      title: '订单幂等改造',
      summary: '用唯一约束与状态机解决重复下单。',
      contentMd: '## 方案\n\n引入幂等键。',
      tags: ['mysql', 'idempotency'],
      sourceRefs: [],
      userNote: '最终让重复扣款工单降为 0',
      reviewStatus: 'compiled',
    });

    await wikiStore.createPage(
      'career',
      'order-idempotency',
      {
        id: 'order-idempotency',
        title: '订单幂等改造',
        summary: '用唯一约束与状态机解决重复下单。',
        category: 'career',
        tags: ['mysql', 'idempotency'],
        created_at: '2026-12-06',
        updated_at: '2026-12-06',
        sources: ['briefing-2026-12-06'],
      },
      '## 方案\n\n引入幂等键，最终让重复扣款工单降为 0。',
    );

    const commitRes = await wikiStore.commitChanges({
      summary: '新增订单幂等改造',
      existingCommits: [],
    });

    repo.recordWikiCommit({
      userId: 'local',
      briefingId: briefing.id,
      commitHash: commitRes.commitHash,
      summary: '新增订单幂等改造',
      changedFiles: commitRes.changedFiles,
      cardIds: [card.id],
    });

    // 验证列表、单页读取、提交记录和 Diff 接口
    const pagesRes = await app.request('/api/wiki/pages?category=career');
    expect(pagesRes.status).toBe(200);
    expect((await pagesRes.json()).pages).toHaveLength(1);

    const searchRes = await app.request('/api/wiki/pages?q=幂等键');
    expect(searchRes.status).toBe(200);
    expect((await searchRes.json()).hits).toHaveLength(1);

    const pageRes = await app.request('/api/wiki/page?path=career/order-idempotency.md');
    expect(pageRes.status).toBe(200);

    const badPageRes = await app.request('/api/wiki/page?path=../secret.md');
    expect(badPageRes.status).toBe(400);

    const diffRes = await app.request(
      `/api/wiki/commits/${commitRes.commitHash}/diff`,
    );
    expect(diffRes.status).toBe(200);
    const diffJson = await diffRes.json();
    expect(diffJson.files.length).toBeGreaterThanOrEqual(1);

    // 验证一键回滚接口：回滚成功且关联卡片恢复为 pending 并保留 userNote
    const revertRes = await app.request(
      `/api/wiki/commits/${commitRes.commitHash}/revert`,
      { method: 'POST' },
    );
    expect(revertRes.status).toBe(200);
    const revertJson = await revertRes.json();
    expect(revertJson.reverted).toBe(true);
    expect(revertJson.resetCardIds).toEqual([card.id]);

    const cardAfterRevert = repo.getDraftCardById('local', card.id);
    expect(cardAfterRevert?.reviewStatus).toBe('pending');
    expect(cardAfterRevert?.userNote).toBe('最终让重复扣款工单降为 0');

    // 重复回滚同一提交应返回 409
    const duplicateRevert = await app.request(
      `/api/wiki/commits/${commitRes.commitHash}/revert`,
      { method: 'POST' },
    );
    expect(duplicateRevert.status).toBe(409);
  });

  it('validates custom categories in PUT /api/settings, blocks deleting used categories, and allows archiving', async () => {
    const { app, repo, wikiStore } = await setupHarness();

    // 1. 新增自定义大目录 troubleshooting
    const addRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '30 18 * * *',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
        categories: [
          {
            slug: 'career',
            name: '履历与架构',
            description: '项目架构与成果',
            archived: false,
          },
          {
            slug: 'knowledge',
            name: '技术与知识',
            description: '通用技术总结',
            archived: false,
          },
          {
            slug: 'troubleshooting',
            name: '踩坑排障',
            description: '只收 Bug 根因与止血',
            templateHint: '## 现象\n\n## 根因',
            archived: false,
          },
        ],
      }),
    });
    expect(addRes.status).toBe(200);
    expect(
      wikiStore.getCategories().some((c) => c.slug === 'troubleshooting'),
    ).toBe(true);

    // 2. 拦截重复 slug 与全归档（0 个活跃目录）
    const dupRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '30 18 * * *',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
        categories: [
          { slug: 'career', name: 'A', description: 'A', archived: false },
          { slug: 'career', name: 'B', description: 'B', archived: false },
        ],
      }),
    });
    expect(dupRes.status).toBe(400);

    const zeroActiveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '30 18 * * *',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
        categories: [
          { slug: 'career', name: 'A', description: 'A', archived: true },
        ],
      }),
    });
    expect(zeroActiveRes.status).toBe(400);

    // 3. 当 troubleshooting 已有草稿卡片时，禁止直接删除，但允许改设为 archived=true
    const briefing = repo.createOrGetBriefing('local', '2026-12-07', 'ready_for_review');
    const card = repo.createDraftCard({
      briefingId: briefing.id,
      userId: 'local',
      category: 'troubleshooting',
      title: '数据库连接池泄漏',
      summary: '修复未关闭事务。',
      contentMd: '## 现象\n\n连接耗尽。',
      tags: ['mysql'],
      sourceRefs: [],
    });

    const delUsedRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '30 18 * * *',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
        categories: [
          { slug: 'career', name: '履历与架构', description: '项目架构', archived: false },
          { slug: 'knowledge', name: '技术与知识', description: '通用技术', archived: false },
        ],
      }),
    });
    expect(delUsedRes.status).toBe(400);
    expect((await delUsedRes.json()).error).toContain('archive it instead');

    const archiveRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '30 18 * * *',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
        categories: [
          { slug: 'career', name: '履历与架构', description: '项目架构', archived: false },
          { slug: 'knowledge', name: '技术与知识', description: '通用技术', archived: false },
          {
            slug: 'troubleshooting',
            name: '踩坑排障',
            description: '只收 Bug 根因与止血',
            archived: true,
          },
        ],
      }),
    });
    expect(archiveRes.status).toBe(200);

    // 不允许把别的卡片挪到已归档目录
    const otherCard = repo.createDraftCard({
      briefingId: briefing.id,
      userId: 'local',
      category: 'career',
      title: '普通卡片',
      summary: '摘要',
      contentMd: '正文',
      tags: [],
      sourceRefs: [],
    });
    const moveArchivedRes = await app.request(`/api/cards/${otherCard.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: 'troubleshooting' }),
    });
    expect(moveArchivedRes.status).toBe(400);
    expect(card.category).toBe('troubleshooting');
  });

  it('persists briefingStyle in GET/PUT /api/settings', async () => {
    const { app } = await setupHarness();

    const initialRes = await app.request('/api/settings');
    expect(initialRes.status).toBe(200);
    const initialJson = await initialRes.json();
    expect(initialJson.briefingStyle).toEqual({
      detailLevel: 'balanced',
      tone: 'pragmatic',
      customRules: [],
      excludedTopics: [],
    });

    const updateRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...initialJson,
        briefingStyle: {
          detailLevel: 'concise',
          tone: 'resume',
          customRules: ['先给结论后给原因', '最多三个要点'],
          excludedTopics: ['学校大论文实验'],
        },
      }),
    });
    expect(updateRes.status).toBe(200);
    const updatedJson = await updateRes.json();
    expect(updatedJson.briefingStyle).toEqual({
      detailLevel: 'concise',
      tone: 'resume',
      customRules: ['先给结论后给原因', '最多三个要点'],
      excludedTopics: ['学校大论文实验'],
    });

    const reloadRes = await app.request('/api/settings');
    expect(reloadRes.status).toBe(200);
    expect((await reloadRes.json()).briefingStyle).toEqual(
      updatedJson.briefingStyle,
    );
  });

  it('probes local agent directories cleanly and prioritizes fresh collector heartbeat snapshots in GET /api/agents/probe', async () => {
    const { config, repo, wikiStore, dir } = await setupHarness();
    const fakeHome = path.join(dir, 'fake-home');

    // 构造 codex 与 trae 真实临时会话目录（gemini 仅空目录用于测试 watching_empty；workbuddy 不创建用于测试 not_found）
    const codexFileDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '08');
    await fs.mkdir(codexFileDir, { recursive: true });
    await fs.writeFile(path.join(codexFileDir, 'rollout-1.jsonl'), '{"type":"session_meta"}\n');

    const geminiRoot = path.join(fakeHome, '.gemini', 'antigravity', 'brain');
    await fs.mkdir(geminiRoot, { recursive: true });

    const traeSessionDir = path.join(fakeHome, '.trae-cn', 'memory', 'projects', 'mall', '20261208');
    await fs.mkdir(traeSessionDir, { recursive: true });
    await fs.writeFile(
      path.join(traeSessionDir, 'session_memory_abc.jsonl'),
      '{"intent":"test"}\n',
    );

    // 写入两条入库分段验证 pending/done 聚合统计
    const ingested = repo.ingestSegments('local', [
      {
        source: 'codex',
        externalSessionId: 'sess-codex-1',
        seq: 0,
        contentHash: 'hash-codex-1',
        capturedAt: '2026-12-08T08:00:00.000Z',
        messages: [{ role: 'user', content: 'codex msg' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
      {
        source: 'trae',
        externalSessionId: 'sess-trae-1',
        seq: 0,
        contentHash: 'hash-trae-1',
        capturedAt: '2026-12-08T08:05:00.000Z',
        messages: [{ role: 'user', content: 'trae msg' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);
    const leasedTrae = repo.leaseUndistilledSegments('local', {
      sources: ['trae'],
    });
    repo.completeLeasedSegments(
      'local',
      leasedTrae.leaseToken,
      [ingested.segmentIds[1]!],
      '2026-12-08T09:00:00.000Z',
    );

    const app = createApp({
      config,
      repo,
      wikiStore,
      probeLocalAgents: () =>
        probeLocalAgentDirectories({ env: {}, homeDir: fakeHome }),
    });

    // 场景 A：旧版采集器心跳（无 adapterProbes，仅监听 codex 与 gemini）-> 回退 server_local 探测并识别 4 种状态
    await app.request('/api/collector/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        collectorVersion: '0.1.0',
        hostname: 'macbook-dev',
        activeAdapters: ['codex', 'gemini'],
        queuedCount: 0,
      }),
    });

    const probeLocalRes = await app.request('/api/agents/probe');
    expect(probeLocalRes.status).toBe(200);
    const localJson = await probeLocalRes.json();
    expect(localJson.probeOrigin).toBe('server_local');
    expect(localJson.collectorOnline).toBe(true);

    const bySource = Object.fromEntries(
      localJson.agents.map((a: { source: string }) => [a.source, a]),
    );
    expect(bySource.codex.status).toBe('connected');
    expect(bySource.codex.pendingSegments).toBe(1);
    expect(bySource.codex.sessionFileCount).toBe(1);
    expect(bySource.gemini.status).toBe('watching_empty');
    expect(bySource.trae.status).toBe('detected_unwatched');
    expect(bySource.trae.doneSegments).toBe(1);
    expect(bySource.workbuddy.status).toBe('not_found');

    // 场景 B：新版采集器上报含 adapterProbes 的心跳 -> 优先采用 collector 实时探测源
    await app.request('/api/collector/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        collectorVersion: '0.1.0',
        hostname: 'macbook-dev',
        activeAdapters: ['codex', 'gemini', 'trae', 'workbuddy'],
        queuedCount: 0,
        adapterProbes: [
          {
            source: 'codex',
            detected: true,
            watchPaths: ['~/.codex/sessions'],
            matchedPaths: ['~/.codex/sessions'],
            sessionFileCount: 12,
            latestFileAt: '2026-12-08T09:10:00.000Z',
          },
          {
            source: 'trae',
            detected: true,
            watchPaths: ['~/.trae-cn/memory/projects'],
            matchedPaths: ['~/.trae-cn/memory/projects'],
            sessionFileCount: 4,
            latestFileAt: '2026-12-08T09:15:00.000Z',
          },
        ],
      }),
    });

    const collectorRes = await app.request('/api/agents/probe');
    expect(collectorRes.status).toBe(200);
    const collectorJson = await collectorRes.json();
    expect(collectorJson.probeOrigin).toBe('collector');
    const collectorBySource = Object.fromEntries(
      collectorJson.agents.map((a: { source: string }) => [a.source, a]),
    );
    expect(collectorBySource.codex.sessionFileCount).toBe(12);
    expect(collectorBySource.trae.status).toBe('connected');
    expect(collectorBySource.trae.sessionFileCount).toBe(4);
  });

  it('serves built web SPA assets with fallback on single port while keeping /api/* JSON 404 and blocking path traversal', async () => {
    const staticDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'devbrain-web-dist-'),
    );
    await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
    await fs.writeFile(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body>DevBrain SPA</body></html>',
      'utf8',
    );
    await fs.writeFile(
      path.join(staticDir, 'assets', 'app.js'),
      'console.log("devbrain");',
      'utf8',
    );

    try {
      const { app } = await setupHarness({ webDistDir: staticDir });

      // 1. 根路径返回 index.html
      const rootRes = await app.request('/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(await rootRes.text()).toContain('DevBrain SPA');

      // 2. 静态资源正确返回 MIME 与长缓存头
      const assetRes = await app.request('/assets/app.js');
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-type')).toContain(
        'application/javascript',
      );
      expect(assetRes.headers.get('cache-control')).toContain('immutable');
      expect(await assetRes.text()).toContain('devbrain');

      // 3. 前端客户端路由回退到 index.html
      const spaRes = await app.request('/wiki/knowledge');
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('DevBrain SPA');

      // 4. 缺失文件后缀资源返回 404，不误回退 HTML
      const missingAsset = await app.request('/assets/missing.js');
      expect(missingAsset.status).toBe(404);

      // 5. 未注册的 /api/* 始终返回 JSON 404
      const missingApi = await app.request('/api/does-not-exist');
      expect(missingApi.status).toBe(404);
      expect(missingApi.headers.get('content-type')).toContain(
        'application/json',
      );

      // 6. 路径穿越拦截（WHATWG URL 归一化与原始编码双路径均不得越界读取）
      const traversalRes = await app.request('/%2e%2e/package.json');
      expect([400, 404]).toContain(traversalRes.status);
      const encodedTraversalRes = await app.request('/assets/%2e%2e%2f%2e%2e%2fpackage.json');
      expect(encodedTraversalRes.status).toBe(400);
    } finally {
      await fs.rm(staticDir, { recursive: true, force: true });
    }
  });
});
