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
});
