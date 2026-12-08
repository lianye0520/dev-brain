/**
 * CollectorDaemon 端到端集成测试。
 * 串联真实适配器、本地硬脱敏器、游标文件、离线队列文件与 Mock HTTP 服务端：
 * 1. 验证高危密钥与本地黑名单在出工作电脑前即被剥离，HTTP 载荷内绝不含原值；
 * 2. 验证服务端离线（503）时先暂存本地离线队列，恢复（200）后自动补发并清空队列；
 * 3. 验证无增量时重复扫描不发重复请求，新增对话只推送增量段且 seq 递增。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CollectorHeartbeatSchema,
  IngestSegmentsRequestSchema,
  type NormalizedSessionSegment,
} from '@devbrain/shared';
import { CodexAdapter } from '../adapters/codex-adapter.js';
import { GeminiAdapter } from '../adapters/gemini-adapter.js';
import { TraeAdapter } from '../adapters/trae-adapter.js';
import { WorkBuddyAdapter } from '../adapters/workbuddy-adapter.js';
import type { CollectorConfig } from '../config.js';
import { CollectorDaemon } from '../daemon/collector-daemon.js';
import { OfflineQueueStore } from '../daemon/offline-queue.js';
import { CollectorServerClient } from '../daemon/server-client.js';
import { CursorStateStore } from '../daemon/state-store.js';
import { LocalSanitizer } from '../sanitizer/sanitizer.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('CollectorDaemon end-to-end', () => {
  it('sanitizes secrets locally before upload, buffers offline on 503, and drains idempotently on recovery', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-daemon-'));
    tempDirs.push(root);

    const codexDir = path.join(root, 'codex');
    const brainDir = path.join(root, 'brain');
    const cliDir = path.join(root, 'cli');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.mkdir(path.join(brainDir, 'conv-abc', '.system_generated', 'logs'), {
      recursive: true,
    });

    const codexFile = path.join(codexDir, 'rollout-1.jsonl');
    await fs.writeFile(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-06T08:00:00Z',
          payload: { session_id: 's-codex', cwd: '/work/SecretPhoenix' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-06T08:00:05Z',
          payload: {
            type: 'message',
            role: 'user',
            content:
              'SecretPhoenix 连库失败 postgres://root:topsecret@10.0.0.5:5432/app ，key=sk-proj-1234567890abcdef1234567890',
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const agFile = path.join(
      brainDir,
      'conv-abc',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    await fs.writeFile(
      agFile,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-06T08:10:00Z',
        content: '<USER_REQUEST>\n分析幂等性设计\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    );

    const config: CollectorConfig = {
      serverUrl: 'http://127.0.0.1:3100',
      apiToken: 'test-token',
      stateFile: path.join(root, 'state.json'),
      queueFile: path.join(root, 'queue.json'),
      sanitizeRulesFile: path.join(root, 'rules.json'),
      codexDir,
      antigravityDir: brainDir,
      geminiCliDir: cliDir,
      traeMemoryDirs: [],
      workbuddyDir: path.join(root, 'workbuddy'),
      debounceMs: 50,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      maxToolOutputChars: 1200,
      collectorVersion: '0.1.0',
    };

    let serverOnline = false;
    const uploadedBatches: NormalizedSessionSegment[][] = [];
    const heartbeats: unknown[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      expect(init?.headers).toMatchObject({
        authorization: 'Bearer test-token',
      });

      const bodyJson = JSON.parse(String(init?.body ?? '{}'));

      if (url.endsWith('/api/collector/heartbeat')) {
        heartbeats.push(CollectorHeartbeatSchema.parse(bodyJson));
        return serverOnline
          ? new Response(JSON.stringify({ ok: true }), { status: 200 })
          : new Response('Offline', { status: 503 });
      }

      if (url.endsWith('/api/ingest/segments')) {
        const parsed = IngestSegmentsRequestSchema.parse(bodyJson);
        if (!serverOnline) {
          return new Response('Service Unavailable', { status: 503 });
        }
        uploadedBatches.push(parsed.segments);
        return new Response(
          JSON.stringify({
            accepted: parsed.segments.length,
            deduplicated: 0,
            segmentIds: parsed.segments.map((_, idx) => `id-${idx}`),
          }),
          { status: 200 },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const sanitizer = new LocalSanitizer({
      companyNames: [],
      projectCodenames: ['SecretPhoenix'],
      tablePrefixes: [],
      customTerms: [],
      customRegexes: [],
    });

    const daemon = new CollectorDaemon({
      config,
      adapters: [
        new CodexAdapter(codexDir, 1200),
        new GeminiAdapter(brainDir, cliDir),
      ],
      sanitizer,
      stateStore: new CursorStateStore(config.stateFile),
      offlineQueue: new OfflineQueueStore(config.queueFile),
      serverClient: new CollectorServerClient(
        config.serverUrl,
        config.apiToken,
        mockFetch,
      ),
      hostname: 'test-macbook',
    });

    // 1. 服务端离线时，新段进入离线队列持久化，不会丢失
    const offlineSummary = await daemon.scanAndFlushOnce();
    expect(offlineSummary.newSegments).toBe(2);
    expect(offlineSummary.accepted).toBe(0);
    expect(offlineSummary.queuedRemaining).toBe(2);
    expect(offlineSummary.flushError).toContain('503');
    expect(uploadedBatches).toHaveLength(0);

    // 2. 服务端恢复后再次运行：把离线队列的 2 条全部补发并清空队列
    serverOnline = true;
    const recoveredSummary = await daemon.scanAndFlushOnce();
    expect(recoveredSummary.newSegments).toBe(0);
    expect(recoveredSummary.accepted).toBe(2);
    expect(recoveredSummary.queuedRemaining).toBe(0);
    expect(uploadedBatches).toHaveLength(1);

    const flatSent = uploadedBatches.flat();
    const rawHttpDump = JSON.stringify(flatSent);
    expect(rawHttpDump).not.toContain('topsecret');
    expect(rawHttpDump).not.toContain('10.0.0.5');
    expect(rawHttpDump).not.toContain('sk-proj-');
    expect(rawHttpDump).not.toContain('SecretPhoenix');

    const codexSeg = flatSent.find((s) => s.source === 'codex');
    expect(codexSeg?.projectName).toBe('[REDACTED_PROJECT_1]');
    expect(codexSeg?.redactionMeta.totalHits).toBe(4);

    // 3. 文件无变更再次扫描：不应产生新段
    const idleSummary = await daemon.scanAndFlushOnce();
    expect(idleSummary.newSegments).toBe(0);
    expect(idleSummary.accepted).toBe(0);

    // 4. Codex 文件追加新行：只推送增量且 seq 递增到 2
    await fs.appendFile(
      codexFile,
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-06T08:20:00Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: '已更换连接池配置',
        },
      }) + '\n',
      'utf8',
    );
    const deltaSummary = await daemon.scanAndFlushOnce();
    expect(deltaSummary.newSegments).toBe(1);
    expect(deltaSummary.accepted).toBe(1);
    expect(uploadedBatches[1]?.[0]?.seq).toBe(2);
    expect(heartbeats.length).toBeGreaterThanOrEqual(3);
  });

  it('skips old unrecorded files outside initialLookbackDays while ingesting recent Trae and WorkBuddy sessions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-lookback-'));
    tempDirs.push(root);

    const traeDir = path.join(root, 'trae-memory');
    const wbDir = path.join(root, 'wb-projects');
    const recentTraeDay = path.join(traeDir, '-Users-dev-project-app--p2-1111', '20261208');
    const oldWbProj = path.join(wbDir, 'Users-dev-project-old');
    await fs.mkdir(recentTraeDay, { recursive: true });
    await fs.mkdir(oldWbProj, { recursive: true });

    const recentFile = path.join(recentTraeDay, 'session_memory_recent1.jsonl');
    const oldFile = path.join(oldWbProj, 'old-wb-session.jsonl');

    await fs.writeFile(
      recentFile,
      JSON.stringify({
        intent: '今天的架构学习讨论',
        actions: ['梳理事件总线'],
        outcome: '完成收口',
        learned: ['明确防重入状态机边界'],
        message_summary_time: '2026-12-08 16:00:00',
      }) + '\n',
      'utf8',
    );

    await fs.writeFile(
      oldFile,
      JSON.stringify({
        type: 'message',
        role: 'user',
        sessionId: 'old-wb-session',
        timestamp: Date.now() - 10 * 86_400_000,
        content: [{ type: 'input_text', text: '<user_query>10天前的历史对话</user_query>' }],
      }) + '\n',
      'utf8',
    );
    // 将老文件 mtime 拨回 10 天前，触发冷启动窗口跳过保护
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    await fs.utimes(oldFile, tenDaysAgo, tenDaysAgo);

    const config: CollectorConfig = {
      serverUrl: 'http://127.0.0.1:3100',
      apiToken: undefined,
      stateFile: path.join(root, 'state.json'),
      queueFile: path.join(root, 'queue.json'),
      sanitizeRulesFile: path.join(root, 'rules.json'),
      codexDir: path.join(root, 'codex'),
      antigravityDir: path.join(root, 'brain'),
      geminiCliDir: path.join(root, 'cli'),
      traeMemoryDirs: [traeDir],
      workbuddyDir: wbDir,
      initialLookbackDays: 2,
      debounceMs: 50,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      maxToolOutputChars: 1200,
      collectorVersion: '0.1.0',
    };

    const sentSources: string[] = [];
    const heartbeatBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/ingest/segments')) {
        const body = IngestSegmentsRequestSchema.parse(JSON.parse(String(init?.body)));
        for (const seg of body.segments) {
          sentSources.push(seg.source);
        }
        return new Response(
          JSON.stringify({
            accepted: body.segments.length,
            deduplicated: 0,
            segmentIds: body.segments.map((_, idx) => `seg-${idx}`),
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/collector/heartbeat')) {
        heartbeatBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const daemon = new CollectorDaemon({
      config,
      adapters: [new TraeAdapter([traeDir]), new WorkBuddyAdapter(wbDir)],
      sanitizer: new LocalSanitizer({
        companyNames: [],
        projectCodenames: [],
        tablePrefixes: [],
        customTerms: [],
        customRegexes: [],
      }),
      stateStore: new CursorStateStore(config.stateFile),
      offlineQueue: new OfflineQueueStore(config.queueFile),
      serverClient: new CollectorServerClient(config.serverUrl, undefined, mockFetch),
      hostname: 'test-host',
    });

    const summary = await daemon.scanAndFlushOnce();
    expect(summary.scannedFiles).toBe(1);
    expect(summary.newSegments).toBe(1);
    expect(summary.accepted).toBe(1);
    expect(sentSources).toEqual(['trae']);

    // 心跳应附带按适配器粒度的本地探测快照（文件计数与最新修改时间）
    expect(heartbeatBodies.length).toBeGreaterThanOrEqual(1);
    const probes = heartbeatBodies.at(-1)?.adapterProbes as Array<{
      source: string;
      detected: boolean;
      sessionFileCount: number;
      latestFileAt: string | null;
    }>;
    expect(probes).toHaveLength(2);
    const traeProbe = probes.find((p) => p.source === 'trae');
    const wbProbe = probes.find((p) => p.source === 'workbuddy');
    expect(traeProbe?.detected).toBe(true);
    expect(traeProbe?.sessionFileCount).toBe(1);
    expect(traeProbe?.latestFileAt).toBeTruthy();
    expect(wbProbe?.sessionFileCount).toBe(1);
    expect(wbProbe?.latestFileAt).toBeTruthy();
  });
});
