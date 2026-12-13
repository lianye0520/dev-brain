/**
 * 定时调度器与消息推送通道单元测试及 HTTP 集成测试。
 * 覆盖：
 * 1. 飞书机器人（含 HMAC-SHA256 加签及非 0 code 错误拦截）、Bark、通用 Webhook 推送；
 * 2. DevBrainScheduler 自动蒸馏触发、晚间未审阅提醒检查（含防重复发送与同日追加新卡重开后再次提醒）；
 * 3. PUT /api/settings 对非法 Cron/时区的 400 拦截、合法配置热重载，以及 POST /api/settings/test-notify 接口。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  DEFAULT_BRIEFING_STYLE,
  DEFAULT_KNOWLEDGE_CATEGORIES,
} from '@devbrain/shared';
import type {
  GenerateStructuredParams,
  GenerateToolTurnParams,
  LlmGateway,
  TokenUsage,
} from '@devbrain/ai-core';
import { createApp } from '../app.js';
import type { ServerConfig } from '../config.js';
import { createDatabase, type DatabaseHandle } from '../db/client.js';
import { ServerRepository } from '../db/repositories.js';
import { BadGatewayError, BadRequestError } from '../errors.js';
import { dispatchNotification } from '../notifiers/notifiers.js';
import {
  DevBrainScheduler,
  formatDateInTimezone,
  getDayBoundsInTimezone,
  validateScheduleConfig,
} from '../scheduler/scheduler.js';
import { AgentOrchestrator } from '../services/orchestrator.js';
import { WikiStore } from '../wiki/wiki-store.js';

interface TestHarness {
  dir: string;
  dbHandle: DatabaseHandle;
  repo: ServerRepository;
  wikiStore: WikiStore;
  scheduler?: DevBrainScheduler;
}

const harnesses: TestHarness[] = [];

/** 仅支持结构化蒸馏的最小 Mock 网关 */
class MockDistillGateway implements LlmGateway {
  getModelSummary(): string {
    return 'mock: fast=mock-fast, smart=mock-smart';
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{ object: z.infer<TSchema>; usage: TokenUsage; modelId: string }> {
    if (params.schemaName === 'SessionChunkTriage') {
      return {
        object: params.schema.parse({
          hasValue: true,
          valuableHighlights: [
            {
              topic: 'Scheduler Cron Hot Reload',
              categoryHint: 'knowledge',
              keyPoints: ['node-cron 任务热重建', 'notified_at 防重复推送'],
              evidenceSummary: '讨论服务端定时调度器与兜底通知去重',
            },
          ],
          updatedRollingSummary: '完成定时调度与推送去重设计',
        }),
        usage: { inputTokens: 80, outputTokens: 40 },
        modelId: 'mock-fast',
      };
    }

    return {
      object: params.schema.parse({
        overview: '今日聚焦 DevBrain 定时调度与多端推送集成。',
        cards: [
          {
            category: 'knowledge',
            title: 'node-cron 动态热重载与幂等兜底提醒模式',
            summary: '通过数据库 notified_at 水位线与同日追加重置避免夜间重复推送。',
            contentMd: '## 关键实践\n\n使用 notified_at 字段记录是否已提醒。',
            tags: ['scheduler', 'cron'],
            sourceSegmentIds: [],
            redactionWarnings: [],
          },
        ],
      }),
      usage: { inputTokens: 120, outputTokens: 60 },
      modelId: 'mock-smart',
    };
  }

  async generateToolTurn(_params: GenerateToolTurnParams) {
    return {
      text: 'noop',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0 },
      modelId: 'mock-smart',
    };
  }
}

async function setupHarness(customFetcher?: typeof fetch) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-sched-'));
  const config: ServerConfig = {
    port: 3100,
    host: '127.0.0.1',
    dataDir: dir,
    dbPath: path.join(dir, 'devbrain.db'),
    wikiDir: path.join(dir, 'wiki-repo'),
    apiToken: undefined,
    webAccessToken: undefined,
    defaultUserId: 'local',
  };

  const dbHandle = createDatabase(config.dbPath);
  const repo = new ServerRepository(dbHandle.db);
  const wikiStore = new WikiStore(config.wikiDir);
  await wikiStore.init();

  const gateway = new MockDistillGateway();
  const fixedNow = new Date('2026-12-07T14:00:00.000Z'); // Asia/Shanghai 22:00
  const orchestrator = new AgentOrchestrator(repo, wikiStore, gateway, {
    now: () => fixedNow,
  });
  const scheduler = new DevBrainScheduler({
    userId: config.defaultUserId,
    repo,
    orchestrator,
    fetcher: customFetcher,
    now: () => fixedNow,
    onLog: () => {
      // 单测保持控制台静默
    },
  });

  const h: TestHarness = { dir, dbHandle, repo, wikiStore, scheduler };
  harnesses.push(h);

  const app = createApp({
    config,
    repo,
    wikiStore,
    llmGateway: gateway,
    orchestrator,
    scheduler,
    fetcher: customFetcher,
  });

  return { app, repo, scheduler, orchestrator, fixedNow };
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.scheduler?.stop();
    h.dbHandle.close();
    await fs.rm(h.dir, { recursive: true, force: true });
  }
});

describe('Notifiers', () => {
  it('delivers Feishu webhook payload with HMAC-SHA256 signature and rejects non-zero code', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const res = await dispatchNotification(
      {
        type: 'feishu_webhook',
        enabled: true,
        webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
        secret: 'feishu-secret-123',
      },
      {
        event: 'test',
        title: '测试标题',
        body: '测试正文',
        linkUrl: 'https://brain.example.com/?date=2026-12-07',
      },
      mockFetch,
    );

    expect(res.channel).toBe('feishu_webhook');
    expect(requests).toHaveLength(1);
    const body = requests[0]!.body;
    expect(body.msg_type).toBe('text');
    expect(typeof body.timestamp).toBe('string');
    expect(typeof body.sign).toBe('string');

    const expectedSign = crypto
      .createHmac('sha256', `${body.timestamp as string}\nfeishu-secret-123`)
      .update('')
      .digest('base64');
    expect(body.sign).toBe(expectedSign);

    const failFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 19021, msg: 'sign match failed' }), {
        status: 200,
      });

    await expect(
      dispatchNotification(
        {
          type: 'feishu_webhook',
          enabled: true,
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
        },
        { title: 't', body: 'b' },
        failFetch,
      ),
    ).rejects.toThrow(BadGatewayError);
  });

  it('delivers Bark and signed Generic Webhook notifications', async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers as Record<string, string>) ?? {},
        body: String(init?.body ?? ''),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    await dispatchNotification(
      {
        type: 'bark',
        enabled: true,
        barkUrl: 'https://api.day.app/deviceKey/',
      },
      {
        title: 'Bark Title',
        body: 'Bark Body',
        linkUrl: 'https://brain.example.com/?date=2026-12-07',
      },
      mockFetch,
    );

    expect(calls[0]!.url).toBe('https://api.day.app/deviceKey');
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      title: 'Bark Title',
      body: 'Bark Body',
      group: 'DevBrain',
      url: 'https://brain.example.com/?date=2026-12-07',
    });

    await dispatchNotification(
      {
        type: 'generic_webhook',
        enabled: true,
        webhookUrl: 'https://hooks.example.com/devbrain',
        secret: 'whsec-test',
      },
      {
        event: 'reminder',
        title: 'Webhook Title',
        body: 'Webhook Body',
      },
      mockFetch,
    );

    const genericCall = calls[1]!;
    const expectedSig = crypto
      .createHmac('sha256', 'whsec-test')
      .update(genericCall.body)
      .digest('hex');
    expect(genericCall.headers['X-DevBrain-Signature']).toBe(
      `sha256=${expectedSig}`,
    );

    await expect(
      dispatchNotification(
        { type: 'none', enabled: false },
        { title: 'x', body: 'y' },
        mockFetch,
      ),
    ).rejects.toThrow(BadRequestError);
  });
});

describe('DevBrainScheduler & Settings API', () => {
  it('validates schedule config and formats date in configured timezone', () => {
    expect(() =>
      validateScheduleConfig({
        distillCron: '30 18 * * *',
        reminderCron: '0 22 * * *',
        timezone: 'Asia/Shanghai',
      }),
    ).not.toThrow();

    expect(() =>
      validateScheduleConfig({
        distillCron: 'not a cron',
        reminderCron: '0 22 * * *',
        timezone: 'Asia/Shanghai',
      }),
    ).toThrow(BadRequestError);

    expect(() =>
      validateScheduleConfig({
        distillCron: '30 18 * * *',
        reminderCron: '0 22 * * *',
        timezone: 'Mars/Olympus',
      }),
    ).toThrow(BadRequestError);

    const dateStr = formatDateInTimezone(
      new Date('2026-12-07T16:30:00.000Z'),
      'Asia/Shanghai',
    );
    expect(dateStr).toBe('2026-12-08');

    expect(getDayBoundsInTimezone('2026-12-08', 'Asia/Shanghai')).toEqual({
      fromIso: '2026-12-07T16:00:00.000Z',
      toExclusiveIso: '2026-12-08T16:00:00.000Z',
    });
    expect(getDayBoundsInTimezone('2026-12-08', 'UTC')).toEqual({
      fromIso: '2026-12-08T00:00:00.000Z',
      toExclusiveIso: '2026-12-09T00:00:00.000Z',
    });
  });

  it('distills segments, sends reminder once for pending cards, prevents duplicate push, and re-notifies after reopen', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const { repo, scheduler } = await setupHarness(mockFetch);

    // 配置推送通道
    repo.updateSettings('local', {
      schedule: {
        distillCron: '30 18 * * *',
        reminderCron: '0 22 * * *',
        timezone: 'Asia/Shanghai',
        dreamingEnabled: false,
        dreamingCron: '0 21 * * 0',
      },
      notifier: {
        type: 'generic_webhook',
        enabled: true,
        webhookUrl: 'https://hooks.example.com/notify',
        publicBaseUrl: 'https://brain.example.com',
      },
      gitRemote: {
        enabled: false,
        branch: 'main',
        autoPush: false,
      },
      categories: DEFAULT_KNOWLEDGE_CATEGORIES,
      briefingStyle: DEFAULT_BRIEFING_STYLE,
    });

    // 没有简报时应跳过
    const noBriefing = await scheduler.triggerReminderCheckNow();
    expect(noBriefing.sent).toBe(false);
    expect(noBriefing.reason).toBe('no_briefing');

    // 写入一条 2026-12-07（Asia/Shanghai）当天的未蒸馏记录并触发自动蒸馏
    repo.ingestSegments('local', [
      {
        source: 'gemini',
        externalSessionId: 'ag-sched-1',
        seq: 1,
        contentHash: 'hash-sched-1',
        projectName: 'dev-brain',
        capturedAt: '2026-12-07T10:00:00.000Z',
        messages: [
          { role: 'user', content: '帮我做定时调度器' },
          { role: 'assistant', content: '已设计 node-cron + notifiedAt 防重复提醒。' },
        ],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      },
    ]);

    const distillRes = await scheduler.triggerDistillNow();
    expect(distillRes.status).toBe('ok');
    expect(distillRes.briefingDate).toBe('2026-12-07');
    expect(distillRes.generatedCardCount).toBe(1);

    // 第一次提醒检查：应成功推送并写入 notifiedAt
    const firstReminder = await scheduler.triggerReminderCheckNow();
    expect(firstReminder.sent).toBe(true);
    expect(firstReminder.reason).toBe('sent');
    expect(firstReminder.pendingCount).toBe(1);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.linkUrl).toBe(
      'https://brain.example.com/?date=2026-12-07',
    );

    const briefingAfterFirst = repo.getBriefingByDate('local', '2026-12-07');
    expect(briefingAfterFirst?.notifiedAt).not.toBeNull();

    // 第二次检查：同一份简报已发送过提醒，不重复打扰
    const secondReminder = await scheduler.triggerReminderCheckNow();
    expect(secondReminder.sent).toBe(false);
    expect(secondReminder.reason).toBe('already_notified');
    expect(sentPayloads).toHaveLength(1);

    // 模拟同日稍后又追加了新卡片（appendCardsToBriefing 会重开状态并清空 notifiedAt）
    repo.appendCardsToBriefing(
      'local',
      briefingAfterFirst!.id,
      [
        {
          briefingId: briefingAfterFirst!.id,
          userId: 'local',
          category: 'career',
          title: '晚间新产生的工程复盘卡片',
          summary: '新卡片摘要',
          contentMd: '新卡片正文',
          tags: ['review'],
          sourceRefs: [],
        },
      ],
      '更新后概览',
    );

    const thirdReminder = await scheduler.triggerReminderCheckNow();
    expect(thirdReminder.sent).toBe(true);
    expect(thirdReminder.pendingCount).toBe(2);
    expect(sentPayloads).toHaveLength(2);
  });

  it('validates cron in PUT /api/settings, hot-reloads scheduler, and supports POST /api/settings/test-notify', async () => {
    const pushed: unknown[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      pushed.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { app, scheduler } = await setupHarness(mockFetch);
    scheduler.start();

    const healthBefore = await app.request('/api/health');
    expect(healthBefore.status).toBe(200);
    const healthJson = (await healthBefore.json()) as {
      ok: boolean;
      scheduler?: { running: boolean; distillCron: string };
    };
    expect(healthJson.scheduler?.running).toBe(true);
    expect(healthJson.scheduler?.distillCron).toBe('30 18 * * *');

    // 非法 Cron 应返回 400
    const badCronRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: 'bad cron expr',
          reminderCron: '0 22 * * *',
          timezone: 'Asia/Shanghai',
        },
        notifier: { type: 'none', enabled: false },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
      }),
    });
    expect(badCronRes.status).toBe(400);

    // 合法更新应同步热重载 scheduler
    const goodRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schedule: {
          distillCron: '15 19 * * *',
          reminderCron: '30 22 * * *',
          timezone: 'Asia/Tokyo',
        },
        notifier: {
          type: 'bark',
          enabled: true,
          barkUrl: 'https://api.day.app/demoKey',
          publicBaseUrl: 'https://brain.example.com',
        },
        gitRemote: { enabled: false, branch: 'main', autoPush: false },
      }),
    });
    expect(goodRes.status).toBe(200);
    expect(scheduler.getStatus().distillCron).toBe('15 19 * * *');
    expect(scheduler.getStatus().timezone).toBe('Asia/Tokyo');

    // 发送测试通知（使用已保存配置）
    const notifyRes = await app.request('/api/settings/test-notify', {
      method: 'POST',
    });
    expect(notifyRes.status).toBe(200);
    const notifyJson = (await notifyRes.json()) as {
      ok: boolean;
      channel: string;
    };
    expect(notifyJson.ok).toBe(true);
    expect(notifyJson.channel).toBe('bark');
    expect(pushed).toHaveLength(1);

    // 未配置推送通道传入 type=none 应返回 400
    const noneNotifyRes = await app.request('/api/settings/test-notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notifier: { type: 'none', enabled: false },
      }),
    });
    expect(noneNotifyRes.status).toBe(400);
  });
});
