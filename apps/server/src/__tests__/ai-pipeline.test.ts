/**
 * 服务端 AI 全链路集成测试（使用临时 SQLite + 真实 WikiStore + MockLlmGateway）。
 * 覆盖：
 * 1. 采集增量 -> 生成每日简报 -> 自动清空 raw_payload -> 记录 Agent Run & Step Trace；
 * 2. 同日重跑追加卡片而不覆盖已审阅旧卡，并自动重开 completed 状态且清空 notifiedAt；
 * 3. 编辑卡片与 userNote -> 提交审阅 -> WikiCompilerAgent 写入词条、确定性更新索引并产生 Git Commit；
 * 4. 编译中途失败/超时 -> 自动清理工作区脏文件、保留卡片为 approved、Trace 记为 failed。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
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
import { rawSessionSegments } from '../db/schema.js';
import { WikiStore } from '../wiki/wiki-store.js';

interface PipelineHarness {
  dir: string;
  dbHandle: DatabaseHandle;
  repo: ServerRepository;
  wikiStore: WikiStore;
}

const harnesses: PipelineHarness[] = [];

class ScriptedLlmGateway implements LlmGateway {
  public onStructured?: (
    params: GenerateStructuredParams<z.ZodTypeAny>,
  ) => Promise<{ object: unknown; usage?: TokenUsage }>;
  public onToolTurn?: (
    params: GenerateToolTurnParams,
    turnIndex: number,
  ) => Promise<{
    text: string;
    toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
    usage?: TokenUsage;
  }>;

  private turnCounter = 0;

  resetTurns() {
    this.turnCounter = 0;
  }

  getModelSummary(): string {
    return 'scripted: fast=mock-fast, smart=mock-smart';
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{ object: z.infer<TSchema>; usage: TokenUsage; modelId: string }> {
    if (!this.onStructured) {
      throw new Error('Missing onStructured handler');
    }
    const res = await this.onStructured(params);
    return {
      object: params.schema.parse(res.object),
      usage: res.usage ?? { inputTokens: 100, outputTokens: 50 },
      modelId: params.role === 'fast' ? 'mock-fast' : 'mock-smart',
    };
  }

  async generateToolTurn(params: GenerateToolTurnParams) {
    if (!this.onToolTurn) {
      throw new Error('Missing onToolTurn handler');
    }
    const idx = this.turnCounter++;
    const res = await this.onToolTurn(params, idx);
    return {
      text: res.text,
      toolCalls: res.toolCalls,
      finishReason: res.toolCalls.length > 0 ? 'tool-calls' : 'stop',
      usage: res.usage ?? { inputTokens: 180, outputTokens: 70 },
      modelId: 'mock-smart',
    };
  }
}

async function setupPipelineHarness(gateway: LlmGateway) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-ai-pipe-'));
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

  harnesses.push({ dir, dbHandle, repo, wikiStore });

  const app = createApp({ config, repo, wikiStore, llmGateway: gateway });
  return { app, repo, wikiStore, dbHandle };
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.dbHandle.close();
    await fs.rm(h.dir, { recursive: true, force: true });
  }
});

describe('Server AI Pipeline end-to-end', () => {
  it('runs ingest -> distill (purges raw_payload) -> same-day reopen -> edit userNote -> compile Wiki -> traces', async () => {
    const gateway = new ScriptedLlmGateway();
    let batch = 1;

    gateway.onStructured = async (params) => {
      if (params.schemaName === 'SessionChunkTriage') {
        return {
          object: {
            hasValue: true,
            valuableHighlights: [
              {
                topic: `高并发限流改造批次 ${batch}`,
                categoryHint: 'career',
                keyPoints: ['滑动窗口限流', '降级熔断'],
                evidenceSummary: '讨论网关令牌桶与滑动窗口限流方案',
              },
            ],
            updatedRollingSummary: `已完成批次 ${batch} 限流梳理`,
          },
        };
      }

      return {
        object: {
          overview: `批次 ${batch} 概览：沉淀网关限流设计。`,
          cards: [
            {
              category: 'career',
              title: `API 网关动态限流方案 #${batch}`,
              summary: '基于 Redis 滑动窗口实现毫秒级动态限流。',
              contentMd:
                '## 背景与难题\n\n突发流量冲击下游。\n\n## 方案与技术权衡\n\n采用 Redis Lua 滑动窗口。\n\n## 结果与收获\n\n保护核心链路。',
              tags: ['gateway', 'rate-limit'],
              sourceSegmentIds: [],
              redactionWarnings: [],
            },
          ],
        },
      };
    };

    gateway.onToolTurn = async (params, turnIdx) => {
      if (turnIdx === 0) {
        return {
          text: '',
          toolCalls: [{ toolCallId: 't1', toolName: 'read_index', args: {} }],
        };
      }
      if (turnIdx === 1) {
        // 验证用户的 userNote 已注入给编译 Agent
        const userPrompt = String(params.messages[0]?.content ?? '');
        expect(userPrompt).toContain('压测峰值稳住 1.5 万 QPS');

        return {
          text: '',
          toolCalls: [
            {
              toolCallId: 't2',
              toolName: 'create_page',
              args: {
                category: 'career',
                slug: 'gateway-rate-limit',
                frontmatter: {
                  id: 'gateway-rate-limit',
                  title: 'API 网关动态限流实战',
                  summary: '基于 Redis 滑动窗口实现动态限流，压测稳住 1.5 万 QPS。',
                  category: 'career',
                  tags: ['gateway', 'redis'],
                  created_at: '2026-12-06',
                  updated_at: '2026-12-06',
                  sources: ['briefing-2026-12-06'],
                },
                contentMd:
                  '## 背景与难题\n\n突发流量冲击下游。\n\n## 结果与收获\n\n压测峰值稳住 1.5 万 QPS。',
              },
            },
          ],
        };
      }
      return {
        text: '新增 API 网关动态限流实战词条',
        toolCalls: [],
      };
    };

    const { app, repo, wikiStore, dbHandle } = await setupPipelineHarness(gateway);

    // 1. 采集第一段会话并触发生成今日简报
    const ingest1 = await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'codex',
            externalSessionId: 'sess-gateway',
            seq: 0,
            contentHash: 'h1',
            projectName: 'api-gateway',
            capturedAt: '2026-12-06T03:00:00.000Z',
            messages: [{ role: 'user', content: '设计动态限流' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });
    expect(ingest1.status).toBe(200);

    const gen1Res = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-06' }),
    });
    expect(gen1Res.status).toBe(200);
    const gen1 = await gen1Res.json();
    expect(gen1.generatedCardCount).toBe(1);
    expect(gen1.briefing.status).toBe('ready_for_review');
    const card1Id = gen1.briefing.cards[0].id as string;

    // 校验 raw_payload 已被清空
    const storedRows = dbHandle.db.select().from(rawSessionSegments).all();
    expect(storedRows[0]?.rawPayload).toBeNull();
    expect(storedRows[0]?.distilledAt).toBeTruthy();

    // 2. 先把卡片 1 丢弃使简报变为 completed，并模拟已发过晚间提醒
    const patchDiscard = await app.request(`/api/cards/${card1Id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewStatus: 'discarded' }),
    });
    expect(patchDiscard.status).toBe(200);
    expect((await patchDiscard.json()).briefing.status).toBe('completed');
    repo.updateBriefingStatus('local', gen1.briefing.id, {
      notifiedAt: '2026-12-06T22:00:00.000Z',
    });

    // 3. 当天晚些时候再来新会话并重跑蒸馏：旧卡保留，新卡追加，简报重新打开并清空 notifiedAt
    batch = 2;
    await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'codex',
            externalSessionId: 'sess-gateway',
            seq: 1,
            contentHash: 'h2',
            projectName: 'api-gateway',
            capturedAt: '2026-12-06T08:00:00.000Z',
            messages: [{ role: 'user', content: '补充熔断降级阈值' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });

    const gen2Res = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-06' }),
    });
    const gen2 = await gen2Res.json();
    expect(gen2.briefing.cards).toHaveLength(2);
    expect(gen2.briefing.cards[0].reviewStatus).toBe('discarded');
    expect(gen2.briefing.cards[1].reviewStatus).toBe('pending');
    expect(gen2.briefing.status).toBe('ready_for_review');
    expect(gen2.briefing.notifiedAt).toBeNull();
    const card2Id = gen2.briefing.cards[1].id as string;

    // 4. 编辑卡片 2 补充 userNote，提交审阅触发 WikiCompilerAgent 编译入库
    const editRes = await app.request(`/api/cards/${card2Id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'API 网关动态限流实战',
        userNote: '压测峰值稳住 1.5 万 QPS',
      }),
    });
    expect(editRes.status).toBe(200);

    const submitRes = await app.request(
      `/api/briefings/${gen2.briefing.id}/submit-review`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decisions: [{ cardId: card2Id, reviewStatus: 'approved' }],
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    const submitJson = await submitRes.json();
    expect(submitJson.compiled).toBe(true);
    expect(submitJson.changedFiles).toEqual(['career/gateway-rate-limit.md']);
    expect(submitJson.briefing.status).toBe('completed');
    expect(submitJson.briefing.cards[1].reviewStatus).toBe('compiled');

    // 验证 Wiki 文件与确定性索引已真实落盘提交
    const page = await wikiStore.readPage('career/gateway-rate-limit.md');
    expect(page?.contentMd).toContain('1.5 万 QPS');
    expect(await wikiStore.readIndex()).toContain('API 网关动态限流实战');
    await expect(wikiStore.ensureCleanWorkspace()).resolves.toBeUndefined();

    // 验证运行追踪 API 返回蒸馏与编译的完整步骤
    const runsRes = await app.request('/api/runs');
    expect(runsRes.status).toBe(200);
    const runsJson = await runsRes.json();
    expect(runsJson.runs).toHaveLength(3); // 2 distill + 1 wiki_compile

    const compileRunId = submitJson.run.id as string;
    const runDetailRes = await app.request(`/api/runs/${compileRunId}`);
    expect(runDetailRes.status).toBe(200);
    const runDetail = (await runDetailRes.json()).run;
    expect(runDetail.steps.length).toBeGreaterThanOrEqual(4);
  });

  it('rolls back dirty wiki workspace and preserves approved card when compiler agent fails mid-run', async () => {
    const gateway = new ScriptedLlmGateway();

    gateway.onToolTurn = async (_params, turnIdx) => {
      if (turnIdx === 0) {
        // 先故意写入一个半成品页面，再在下一轮抛错模拟中途失败
        return {
          text: '',
          toolCalls: [
            {
              toolCallId: 't-dirty',
              toolName: 'create_page',
              args: {
                category: 'knowledge',
                slug: 'partial-dirty-page',
                frontmatter: {
                  id: 'partial-dirty-page',
                  title: '半成品脏页面',
                  summary: '不应保留在工作区',
                  category: 'knowledge',
                  tags: ['test'],
                  created_at: '2026-12-06',
                  updated_at: '2026-12-06',
                  sources: ['briefing-2026-12-06'],
                },
                contentMd: '半成品内容',
              },
            },
          ],
        };
      }

      throw new Error('Upstream LLM rate limit exceeded');
    };

    const { app, repo, wikiStore } = await setupPipelineHarness(gateway);
    const briefing = repo.createOrGetBriefing(
      'local',
      '2026-12-06',
      'ready_for_review',
    );
    const card = repo.createDraftCard({
      briefingId: briefing.id,
      userId: 'local',
      category: 'knowledge',
      title: '测试异常回滚',
      summary: '摘要',
      contentMd: '正文',
      tags: ['test'],
      sourceRefs: [],
      reviewStatus: 'approved',
    });

    const res = await app.request(
      `/api/briefings/${briefing.id}/submit-review`,
      { method: 'POST' },
    );
    expect(res.status).toBe(500);

    // 失败后半成品页面必须被清空，工作区保持绝对干净，卡片仍为 approved 方便重试
    expect(await wikiStore.readPage('knowledge/partial-dirty-page.md')).toBeNull();
    await expect(wikiStore.ensureCleanWorkspace()).resolves.toBeUndefined();
    expect(repo.getDraftCardById('local', card.id)?.reviewStatus).toBe('approved');

    const runs = repo.listAgentRuns('local', { runType: 'wiki_compile' });
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.errorMessage).toContain('rate limit');
  });

  it('passes briefingStyle into distillation and serves non-mutating card rewrite proposals with compiled guard', async () => {
    const gateway = new ScriptedLlmGateway();
    const triageSystems: string[] = [];
    const abstractSystems: string[] = [];

    gateway.onStructured = async (params) => {
      if (params.schemaName === 'SessionChunkTriage') {
        triageSystems.push(params.system);
        return {
          object: {
            hasValue: true,
            valuableHighlights: [
              {
                topic: '数据库索引覆盖扫描优化',
                categoryHint: 'knowledge',
                keyPoints: ['避免回表', '联合索引最左前缀'],
                evidenceSummary: '通过覆盖索引降低 70% IO',
              },
            ],
            updatedRollingSummary: '索引优化梳理完成',
          },
        };
      }

      if (params.schemaName === 'DailyBriefingDrafts') {
        abstractSystems.push(params.system);
        return {
          object: {
            overview: '完成数据库索引优化归纳。',
            cards: [
              {
                category: 'knowledge',
                title: 'MySQL 覆盖索引与最左前缀实战',
                summary: '合理设计联合索引以消除回表损耗。',
                contentMd: '## 核心概念\n\n原始展开正文较长。',
                tags: ['mysql', 'index'],
                sourceSegmentIds: [],
                redactionWarnings: [],
              },
            ],
          },
        };
      }

      return {
        object: {
          rewritten: {
            category: 'knowledge',
            title: 'MySQL 覆盖索引 3 条核心要点',
            summary: '用联合索引覆盖查询字段以消除回表。',
            contentMd: '- **原则**：常用过滤列前置\n- **收益**：消除回表随机 IO',
            tags: ['mysql', 'index'],
            redactionWarnings: [],
          },
          assistantNote: '已将正文压缩为 2 条干货并建议设为精简档位。',
          proposals: [
            {
              kind: 'set_detail_level',
              detailLevel: 'concise',
              reason: '减少冗余描述',
            },
          ],
        },
        usage: { inputTokens: 150, outputTokens: 80 },
      };
    };

    const { app, repo } = await setupPipelineHarness(gateway);

    // 1. 先在设置中写入自定义写作偏好，再触发蒸馏，验证偏好确实透传给 Abstractor Prompt
    const settingsRes = await app.request('/api/settings');
    const currentSettings = await settingsRes.json();
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...currentSettings,
        briefingStyle: {
          detailLevel: 'detailed',
          tone: 'study',
          customRules: ['必须标明适用边界条件'],
          excludedTopics: ['学校大论文模型与消融实验'],
        },
      }),
    });

    await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'codex',
            externalSessionId: 'sess-idx',
            seq: 0,
            contentHash: 'h-idx',
            projectName: 'db-tuning',
            capturedAt: '2026-12-08T02:00:00.000Z',
            messages: [{ role: 'user', content: '覆盖索引优化' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });

    const genRes = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-08' }),
    });
    expect(genRes.status).toBe(200);
    const genJson = await genRes.json();
    const cardId = genJson.briefing.cards[0].id as string;
    expect(triageSystems[0]).toContain('学校大论文模型与消融实验');
    expect(abstractSystems[0]).toContain('必须标明适用边界条件');
    expect(abstractSystems[0]).toContain('学校大论文模型与消融实验');
    expect(abstractSystems[0]).toContain('学习笔记');

    // 2. 调用 POST /api/cards/:id/rewrite，校验返回重写预览与提案，同时原卡片和设置保持原封不动
    const rewriteRes = await app.request(`/api/cards/${cardId}/rewrite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: '太长了，压成干货' }),
    });
    expect(rewriteRes.status).toBe(200);
    const rewriteJson = await rewriteRes.json();
    expect(rewriteJson.rewritten.title).toBe('MySQL 覆盖索引 3 条核心要点');
    expect(rewriteJson.proposals).toHaveLength(1);

    expect(repo.getDraftCardById('local', cardId)?.title).toBe(
      'MySQL 覆盖索引与最左前缀实战',
    );
    expect(repo.getSettings('local').briefingStyle.detailLevel).toBe(
      'detailed',
    );

    // 3. 拦截不存在卡片 (404) 与已编译入库卡片 (409)
    const missingRes = await app.request('/api/cards/not-exists/rewrite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: '重写一下' }),
    });
    expect(missingRes.status).toBe(404);

    repo.updateDraftCardStatus('local', cardId, 'compiled');
    const compiledRes = await app.request(`/api/cards/${cardId}/rewrite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: '尝试修改已入库卡片' }),
    });
    expect(compiledRes.status).toBe(409);
  });

  it('scopes distillation strictly by calendar day in configured timezone and reports days in GET /api/briefings/calendar', async () => {
    const gateway = new ScriptedLlmGateway();
    gateway.onStructured = async (params) => {
      if (params.schemaName === 'SessionChunkTriage') {
        return {
          object: {
            hasValue: true,
            valuableHighlights: [
              {
                topic: '按日隔离蒸馏验证',
                categoryHint: 'career',
                keyPoints: ['仅认领目标自然日分段'],
                evidenceSummary: '测试自然日时间边界',
              },
            ],
            updatedRollingSummary: '完成自然日验证',
          },
        };
      }
      return {
        object: {
          overview: '当日知识摘要。',
          cards: [
            {
              category: 'career',
              title: '自然日边界隔离蒸馏验证',
              summary: '确保历史分段不会污染当日简报。',
              contentMd: '## 核心结论\n\n仅蒸馏目标自然日内的对话。',
              tags: ['briefing'],
              sourceSegmentIds: [],
              redactionWarnings: [],
            },
          ],
        },
      };
    };

    const { app, dbHandle } = await setupPipelineHarness(gateway);

    // 分别写入 12-06、12-07 与跨零点 12-08（UTC 2026-12-07T16:30:00Z = 东八区 12-08 00:30）三段会话
    const ingestRes = await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'gemini',
            externalSessionId: 'sess-day-06',
            seq: 0,
            contentHash: 'h-day-06',
            capturedAt: '2026-12-06T04:00:00.000Z',
            messages: [{ role: 'user', content: '12月6日研究' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
          {
            source: 'trae',
            externalSessionId: 'sess-day-07',
            seq: 0,
            contentHash: 'h-day-07',
            capturedAt: '2026-12-07T04:00:00.000Z',
            messages: [{ role: 'user', content: '12月7日开发' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
          {
            source: 'workbuddy',
            externalSessionId: 'sess-day-08',
            seq: 0,
            contentHash: 'h-day-08',
            capturedAt: '2026-12-07T16:30:00.000Z',
            messages: [{ role: 'user', content: '12月8日凌晨笔记' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(200);

    // 日历汇总应准确归入 2026-12-08 / 2026-12-07 / 2026-12-06 各自 1 段待蒸馏
    const calBeforeRes = await app.request('/api/briefings/calendar');
    expect(calBeforeRes.status).toBe(200);
    const calBefore = await calBeforeRes.json();
    expect(calBefore.days).toEqual([
      {
        date: '2026-12-08',
        hasBriefing: false,
        briefingStatus: null,
        cardCount: 0,
        pendingCardCount: 0,
        pendingSegmentCount: 1,
      },
      {
        date: '2026-12-07',
        hasBriefing: false,
        briefingStatus: null,
        cardCount: 0,
        pendingCardCount: 0,
        pendingSegmentCount: 1,
      },
      {
        date: '2026-12-06',
        hasBriefing: false,
        briefingStatus: null,
        cardCount: 0,
        pendingCardCount: 0,
        pendingSegmentCount: 1,
      },
    ]);

    // 仅蒸馏 2026-12-08：只能消费掉 workbuddy 那 1 段，12-06 与 12-07 必须保持 pending
    const gen08Res = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-08' }),
    });
    expect(gen08Res.status).toBe(200);
    const gen08 = await gen08Res.json();
    expect(gen08.processedSegmentCount).toBe(1);
    expect(gen08.generatedCardCount).toBe(1);

    // 再单独蒸馏 2026-12-07：只能消费掉 trae 那 1 段，12-06 仍保持 pending
    const gen07Res = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-07' }),
    });
    expect(gen07Res.status).toBe(200);
    const gen07 = await gen07Res.json();
    expect(gen07.processedSegmentCount).toBe(1);

    const rowsAfter = dbHandle.db.select().from(rawSessionSegments).all();
    const byExt = Object.fromEntries(
      rowsAfter.map((r) => [r.externalSessionId, r.inboxStatus]),
    );
    expect(byExt['sess-day-08']).toBe('done');
    expect(byExt['sess-day-07']).toBe('done');
    expect(byExt['sess-day-06']).toBe('pending');

    const calAfterRes = await app.request('/api/briefings/calendar');
    const calAfter = await calAfterRes.json();
    expect(calAfter.days[0]).toMatchObject({
      date: '2026-12-08',
      hasBriefing: true,
      cardCount: 1,
      pendingCardCount: 1,
      pendingSegmentCount: 0,
    });
    expect(calAfter.days[1]).toMatchObject({
      date: '2026-12-07',
      hasBriefing: true,
      cardCount: 1,
      pendingCardCount: 1,
      pendingSegmentCount: 0,
    });
    expect(calAfter.days[2]).toMatchObject({
      date: '2026-12-06',
      hasBriefing: false,
      pendingSegmentCount: 1,
    });
  });

  it('fast-tracks browser clips directly to structured cards without triage, supports autoApprove, deduplication, and job status polling', async () => {
    const gateway = new ScriptedLlmGateway();
    let callCount = 0;

    gateway.onStructured = async (params) => {
      callCount += 1;
      expect(params.schemaName).toBe('WebClipDraftCards');
      if (callCount === 1) {
        return {
          object: {
            cards: [
              {
                category: 'knowledge',
                title: 'Redis 缓存雪崩与击穿防护 #1',
                summary: '通过随机 TTL、互斥锁与逻辑过期防止缓存大面积失效。',
                contentMd:
                  '## 核心原理\n\n缓存雪崩是大量 key 同时过期。\n\n## 防护方案\n\nTTL 加随机抖动 + 互斥锁。',
                tags: ['redis', 'cache'],
                redactionWarnings: [],
              },
            ],
          },
          usage: { inputTokens: 160, outputTokens: 90 },
        };
      }
      return {
        object: {
          cards: [
            {
              category: 'career',
              title: 'Redis 持久化架构重构复盘 #2',
              summary: '线上从纯 RDB 切换到 RDB+AOF 混合持久化，RPO 降至 1 秒内。',
              contentMd: '## 成果\n\n切换混合持久化后恢复时间与丢数均达标。',
              tags: ['redis', 'career'],
              redactionWarnings: [],
            },
            {
              category: 'knowledge',
              title: 'MySQL MVCC ReadView 机制',
              summary: '通过 ReadView 与 undo log 版本链实现非锁定一致性读。',
              contentMd: '## 核心原理\n\nRC 每次查询生成 ReadView，RR 事务首次查询生成。',
              tags: ['mysql', 'mvcc'],
              redactionWarnings: ['internal-host-sample'],
            },
          ],
        },
        usage: { inputTokens: 210, outputTokens: 140 },
      };
    };

    const { app, dbHandle } = await setupPipelineHarness(gateway);

    // 1. 同步等待模式 + autoApprove=true：直接落入当日简报且默认待编译入库
    const clip1Res = await app.request('/api/ingest/clip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Q: 什么是缓存雪崩？\nA: 大量 key 同时过期导致请求压垮数据库，可给 TTL 加随机值。',
        url: 'https://example.feishu.cn/docx/redis-1',
        pageTitle: 'Redis 面试八股合集',
        autoApprove: true,
        date: '2026-12-09',
        wait: true,
      }),
    });
    expect(clip1Res.status).toBe(200);
    const clip1 = await clip1Res.json();
    expect(clip1.status).toBe('succeeded');
    expect(clip1.deduplicated).toBe(false);
    expect(clip1.cardId).toBeTruthy();
    expect(clip1.category).toBe('knowledge');
    expect(callCount).toBe(1);

    // 2. 同日重复划词应幂等去重，不再重复调用 LLM
    const dupRes = await app.request('/api/ingest/clip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Q: 什么是缓存雪崩？\nA: 大量 key 同时过期导致请求压垮数据库，可给 TTL 加随机值。',
        url: 'https://example.feishu.cn/docx/redis-1',
        date: '2026-12-09',
      }),
    });
    expect(dupRes.status).toBe(200);
    const dupJson = await dupRes.json();
    expect(dupJson.deduplicated).toBe(true);
    expect(dupJson.jobId).toBe(clip1.jobId);
    expect(callCount).toBe(1);

    // 3. 默认异步模式（wait=false）返回 202，后台迅速完成并通过 GET /api/ingest/clips 可查
    const clip2Res = await app.request('/api/ingest/clip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Q: Redis RDB 与 AOF 有什么区别？\nA: RDB 是全量快照恢复快，AOF 是追加命令日志丢失更少。',
        url: 'https://example.feishu.cn/docx/redis-2',
        pageTitle: 'Redis 持久化专题',
        date: '2026-12-09',
      }),
    });
    expect([200, 202]).toContain(clip2Res.status);
    const clip2 = await clip2Res.json();

    // 轮询直到异步任务结束
    let job2Status = clip2.status as string;
    for (let i = 0; i < 20 && job2Status !== 'succeeded'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      const poll = await app.request(`/api/ingest/clips/${clip2.jobId}`);
      expect(poll.status).toBe(200);
      job2Status = (await poll.json()).job.status;
    }
    expect(job2Status).toBe('succeeded');

    const listRes = await app.request('/api/ingest/clips?limit=10');
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.jobs).toHaveLength(2);

    // 验证简报中落入 3 张卡片（第 1 次单卡 approved，第 2 次跨主题拆出 2 张待审卡片），且均携带原文 URL
    const briefingRes = await app.request('/api/briefings/2026-12-09');
    expect(briefingRes.status).toBe(200);
    const briefing = (await briefingRes.json()).briefing;
    expect(briefing.cards).toHaveLength(3);
    expect(briefing.cards[0].reviewStatus).toBe('approved');
    expect(briefing.cards[0].sourceRefs[0]).toMatchObject({
      source: 'web_clip',
      url: 'https://example.feishu.cn/docx/redis-1',
    });
    expect(briefing.cards[1].reviewStatus).toBe('pending');
    expect(briefing.cards[2].reviewStatus).toBe('pending');
    expect(listJson.jobs[0].cardCount).toBe(2);
    expect(listJson.jobs[0].cardIds).toHaveLength(2);
    expect(listJson.jobs[0].cardTitle).toContain('等 2 张');

    // 验证审计分段已置 done 且 rawPayload 清空，不会被晚间蒸馏重复消费
    const segRows = dbHandle.db.select().from(rawSessionSegments).all();
    expect(segRows).toHaveLength(2);
    expect(segRows.every((r) => r.inboxStatus === 'done' && r.rawPayload === null)).toBe(
      true,
    );

    // 验证运行追踪记录了 clip_ingest 任务
    const runsRes = await app.request('/api/runs?runType=clip_ingest');
    expect(runsRes.status).toBe(200);
    expect((await runsRes.json()).runs).toHaveLength(2);
  });

  it('compiles multi-topic approved cards in separate topic clusters, refreshes index between clusters, and commits atomically', async () => {
    const gateway = new ScriptedLlmGateway();
    const clusterPrompts: string[] = [];
    let clusterCall = 0;

    gateway.onToolTurn = async (params) => {
      const firstUserMsg = String(params.messages[0]?.content ?? '');
      // 每次新簇的第一轮 messages.length === 1
      if (params.messages.length === 1) {
        clusterPrompts.push(firstUserMsg);
        clusterCall += 1;
        return {
          text: '',
          toolCalls: [
            { toolCallId: `idx-${clusterCall}`, toolName: 'read_index', args: {} },
          ],
        };
      }

      if (params.messages.length === 3) {
        // 第二簇调用 read_index 后应能立刻看到第一簇刚写入的 Redis 专题页
        const lastToolRes = JSON.stringify(
          params.messages[params.messages.length - 1],
        );
        if (clusterCall === 2) {
          expect(lastToolRes).toContain('Redis 核心八股体系');
        }

        const isRedisCluster = firstUserMsg.includes('Redis');
        return {
          text: '',
          toolCalls: [
            {
              toolCallId: `create-${clusterCall}`,
              toolName: 'create_page',
              args: isRedisCluster
                ? {
                    category: 'knowledge',
                    slug: 'redis-core-guide',
                    frontmatter: {
                      id: 'redis-core-guide',
                      title: 'Redis 核心八股体系',
                      summary: '聚合缓存三害与持久化机制。',
                      category: 'knowledge',
                      tags: ['redis'],
                      created_at: '2026-12-09',
                      updated_at: '2026-12-09',
                      sources: ['briefing-2026-12-09'],
                    },
                    contentMd: '## 缓存三害\n\n...\n\n## 持久化\n\n...',
                  }
                : {
                    category: 'knowledge',
                    slug: 'mysql-innodb-guide',
                    frontmatter: {
                      id: 'mysql-innodb-guide',
                      title: 'MySQL InnoDB 事务与锁机制',
                      summary: '聚合 MVCC 与间隙锁原理。',
                      category: 'knowledge',
                      tags: ['mysql'],
                      created_at: '2026-12-09',
                      updated_at: '2026-12-09',
                      sources: ['briefing-2026-12-09'],
                    },
                    contentMd: '## MVCC\n\n...\n\n## 间隙锁\n\n...',
                  },
            },
          ],
        };
      }

      return {
        text: firstUserMsg.includes('Redis')
          ? '聚合沉淀 Redis 核心八股专题文档'
          : '聚合沉淀 MySQL InnoDB 事务与锁专题文档',
        toolCalls: [],
      };
    };

    const { app, repo, wikiStore } = await setupPipelineHarness(gateway);
    const briefing = repo.createOrGetBriefing(
      'local',
      '2026-12-09',
      'ready_for_review',
    );

    const cardSpecs = [
      { title: 'Redis 缓存击穿与互斥锁', tags: ['redis'] },
      { title: 'Redis RDB 与 AOF 持久化', tags: ['redis'] },
      { title: 'MySQL InnoDB MVCC 原理', tags: ['mysql'] },
      { title: 'MySQL 间隙锁解决幻读', tags: ['mysql'] },
    ];
    for (const spec of cardSpecs) {
      repo.createDraftCard({
        briefingId: briefing.id,
        userId: 'local',
        category: 'knowledge',
        title: spec.title,
        summary: spec.title,
        contentMd: `## ${spec.title}\n\n详细要点`,
        tags: spec.tags,
        sourceRefs: [],
        reviewStatus: 'approved',
      });
    }

    const res = await app.request(
      `/api/briefings/${briefing.id}/submit-review`,
      { method: 'POST' },
    );
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(clusterPrompts).toHaveLength(2);
    expect(clusterPrompts[0]).toContain('第 1/2 组');
    expect(clusterPrompts[1]).toContain('第 2/2 组');
    expect(json.compiled).toBe(true);
    expect(json.compiledCardIds).toHaveLength(4);
    expect(json.changedFiles.sort()).toEqual([
      'knowledge/mysql-innodb-guide.md',
      'knowledge/redis-core-guide.md',
    ]);
    await expect(wikiStore.ensureCleanWorkspace()).resolves.toBeUndefined();

    // 验证 Trace 中记录了分簇规划步骤
    const runDetailRes = await app.request(`/api/runs/${json.run.id}`);
    const runDetail = (await runDetailRes.json()).run;
    expect(
      runDetail.steps.some(
        (s: { stepName: string }) => s.stepName === 'wiki_compile.cluster_plan',
      ),
    ).toBe(true);
  });

  it('runs Phase 8 Dreaming inspection without mutating Wiki, applies selected proposals atomically, and supports git revert', async () => {
    const gateway = new ScriptedLlmGateway();

    gateway.onToolTurn = async (params, idx) => {
      const system = params.system;
      // 1) Dreaming 只读巡检轮次
      if (system.includes('Dreaming Inspector')) {
        if (idx === 0) {
          return {
            text: '',
            toolCalls: [
              {
                toolCallId: 'dream-read-1',
                toolName: 'read_page',
                args: { path: 'knowledge/redis-cache.md' },
              },
            ],
          };
        }
        return {
          text: '核实两篇 Redis 缓存词条高度重叠，建议合并并生成履历里程碑草稿。',
          toolCalls: [],
        };
      }

      // 2) 用户勾选确认后由 WikiCompilerAgent 执行合并与软重定向
      if (params.messages.length === 1) {
        return {
          text: '',
          toolCalls: [
            {
              toolCallId: 'm-1',
              toolName: 'update_page',
              args: {
                path: 'knowledge/redis-cache.md',
                changeSummary: '融合雪崩防护内容至主词条',
                frontmatter: {
                  id: 'redis-cache',
                  title: 'Redis 缓存三害防护体系',
                  summary: '统一覆盖缓存穿透、击穿与雪崩治理方案。',
                  category: 'knowledge',
                  tags: ['redis', 'cache'],
                  created_at: '2026-12-01',
                  updated_at: '2026-12-13',
                  sources: ['briefing-2026-12-08', 'dreaming-2026-12-13'],
                },
                contentMd:
                  '## 穿透与击穿\n\n布隆过滤器与互斥锁。\n\n## 雪崩防护\n\nTTL 随机抖动。',
              },
            },
            {
              toolCallId: 'm-2',
              toolName: 'update_page',
              args: {
                path: 'knowledge/redis-avalanche.md',
                changeSummary: '改为指向主词条的合并重定向存根',
                frontmatter: {
                  id: 'redis-avalanche',
                  title: 'Redis 缓存雪崩防护（已合并）',
                  summary: '内容已合并至 knowledge/redis-cache.md。',
                  category: 'knowledge',
                  tags: ['redis', 'merged-redirect'],
                  created_at: '2026-12-02',
                  updated_at: '2026-12-13',
                  sources: ['briefing-2026-12-09', 'dreaming-2026-12-13'],
                },
                contentMd: '> 本文已合并至 [Redis 缓存三害防护体系](./redis-cache.md)。',
              },
            },
          ],
        };
      }
      return {
        text: '合并两篇 Redis 缓存词条并保留软重定向存根',
        toolCalls: [],
      };
    };

    gateway.onStructured = async (params) => {
      expect(params.schemaName).toBe('DreamingMaintenanceReport');
      return {
        object: {
          summary: '发现 1 组重复词条与 1 项阶段履历亮点。',
          proposals: [
            {
              kind: 'merge_pages',
              title: '合并两篇 Redis 缓存防护词条',
              rationale: '两篇文章同属 Redis 缓存稳定性专题且标签高度重合。',
              targetPaths: [
                'knowledge/redis-cache.md',
                'knowledge/redis-avalanche.md',
              ],
              primaryPath: 'knowledge/redis-cache.md',
              suggestedAction: '合并进 redis-cache.md 并将次页改为软重定向。',
              draftCardPayload: null,
            },
            {
              kind: 'career_milestone',
              title: '阶段性高并发缓存治理亮点',
              rationale: '综合近期多篇缓存与限流实践。',
              targetPaths: ['knowledge/redis-cache.md'],
              primaryPath: null,
              suggestedAction: '生成今日履历亮点草稿卡。',
              draftCardPayload: {
                category: 'career',
                title: '高并发缓存稳定性体系沉淀',
                summary: '系统化梳理并落地缓存穿透/击穿/雪崩防护标准。',
                contentMd: '## 阶段性成果\n\n沉淀完整缓存稳定性体系。',
                tags: ['redis', 'milestone'],
              },
            },
          ],
        },
        usage: { inputTokens: 280, outputTokens: 160 },
      };
    };

    const { app, wikiStore } = await setupPipelineHarness(gateway);
    await wikiStore.createPage(
      'knowledge',
      'redis-cache',
      {
        id: 'redis-cache',
        title: 'Redis 缓存穿透与击穿',
        summary: '布隆过滤器与互斥锁。',
        category: 'knowledge',
        tags: ['redis', 'cache'],
        created_at: '2026-12-01',
        updated_at: '2026-12-08',
        sources: ['briefing-2026-12-08'],
      },
      '## 穿透\n\n布隆过滤器。',
    );
    await wikiStore.createPage(
      'knowledge',
      'redis-avalanche',
      {
        id: 'redis-avalanche',
        title: 'Redis 缓存雪崩防护',
        summary: '随机 TTL。',
        category: 'knowledge',
        tags: ['redis', 'cache'],
        created_at: '2026-12-02',
        updated_at: '2026-12-09',
        sources: ['briefing-2026-12-09'],
      },
      '## 雪崩\n\n随机 TTL。',
    );
    await wikiStore.commitChanges({ summary: 'seed wiki pages', existingCommits: [] });

    // 1. 触发默认自动反刍：自动执行 merge_pages（独立 Git Commit）并转化 career_milestone 为待审卡片
    const dreamRes = await app.request('/api/dreaming/run', { method: 'POST' });
    expect(dreamRes.status).toBe(200);
    const dreamJson = await dreamRes.json();
    expect(dreamJson.proposals).toHaveLength(2);
    expect(
      dreamJson.proposals.every((p: { status: string }) => p.status === 'applied'),
    ).toBe(true);
    expect(dreamJson.autoApplied).toBeTruthy();
    expect(dreamJson.autoApplied.commitHash).toBeTruthy();
    expect(dreamJson.autoApplied.createdCardIds).toHaveLength(1);
    expect(dreamJson.autoApplied.changedFiles.sort()).toEqual([
      'knowledge/redis-avalanche.md',
      'knowledge/redis-cache.md',
    ]);

    const mergedMain = await wikiStore.readPage('knowledge/redis-cache.md');
    expect(mergedMain?.contentMd).toContain('雪崩防护');
    const redirectPage = await wikiStore.readPage('knowledge/redis-avalanche.md');
    expect(redirectPage?.frontmatter.tags).toContain('merged-redirect');

    // 2. 验证自动反刍生成的独立 Git Commit 可通过现有回滚接口一键恢复
    const revertRes = await app.request(
      `/api/wiki/commits/${dreamJson.autoApplied.commitHash}/revert`,
      { method: 'POST' },
    );
    expect(revertRes.status).toBe(200);
    const restoredPage = await wikiStore.readPage('knowledge/redis-avalanche.md');
    expect(restoredPage?.frontmatter.tags).not.toContain('merged-redirect');
  });

  it('auto-compiles clean non-career cards while gating career/warnings, and exposes autonomous digest & paginated runs/commits', async () => {
    const gateway = new ScriptedLlmGateway();
    gateway.onStructured = async (params) => {
      if (params.schemaName === 'SessionChunkTriage') {
        return {
          object: {
            hasValue: true,
            valuableHighlights: [
              {
                topic: 'Phase 10 自治闭环验证',
                categoryHint: 'knowledge',
                keyPoints: ['自动编译', '安全闸门'],
                evidenceSummary: '测试默认自治行为',
              },
            ],
            updatedRollingSummary: '完成自治验证',
          },
        };
      }
      return {
        object: {
          overview: '自治与安全闸门验证摘要。',
          cards: [
            {
              category: 'knowledge',
              title: '无告警知识卡自动入库',
              summary: '非 career 且无脱敏告警的卡片应自动编译进 Wiki。',
              contentMd: '## 结论\n\n自动编译写入 Wiki。',
              tags: ['autonomous'],
              sourceSegmentIds: [],
              redactionWarnings: [],
            },
            {
              category: 'career',
              title: 'Career 里程碑人工拍板',
              summary: '涉及个人履历必须保留 pending。',
              contentMd: '## 履历\n\n主导自治架构升级。',
              tags: ['career'],
              sourceSegmentIds: [],
              redactionWarnings: [],
            },
            {
              category: 'knowledge',
              title: '含脱敏告警模式卡',
              summary: '含敏感告警的卡片必须保留 pending。',
              contentMd: '## 注意\n\n检测到内网地址残留。',
              tags: ['security'],
              sourceSegmentIds: [],
              redactionWarnings: ['internal-host-detected'],
            },
          ],
        },
      };
    };

    gateway.onToolTurn = async (_params, step) => {
      if (step === 0) {
        return {
          text: '',
          toolCalls: [
            {
              toolCallId: 'auto-1',
              toolName: 'create_page',
              args: {
                category: 'knowledge',
                slug: 'autonomous-clean-knowledge',
                frontmatter: {
                  id: 'autonomous-clean-knowledge',
                  title: '无告警知识卡自动入库',
                  summary: '非 career 且无脱敏告警的卡片应自动编译进 Wiki。',
                  category: 'knowledge',
                  tags: ['autonomous'],
                  created_at: '2026-12-10',
                  updated_at: '2026-12-10',
                  sources: ['briefing-2026-12-10'],
                },
                contentMd: '## 结论\n\n自动编译写入 Wiki。',
              },
            },
          ],
        };
      }
      return { text: '自动编译完成。', toolCalls: [] };
    };

    const { app } = await setupPipelineHarness(gateway);

    await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'codex',
            externalSessionId: 'sess-auto-1',
            seq: 0,
            contentHash: 'h-auto-1',
            capturedAt: '2026-12-10T04:00:00.000Z',
            messages: [{ role: 'user', content: '讨论自动编译与安全闸门' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });

    const genRes = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-10' }),
    });
    expect(genRes.status).toBe(200);
    const genJson = await genRes.json();
    const cards = genJson.briefing.cards as Array<{
      title: string;
      reviewStatus: string;
    }>;
    expect(cards.find((c) => c.title === '无告警知识卡自动入库')?.reviewStatus).toBe(
      'compiled',
    );
    expect(cards.find((c) => c.title === 'Career 里程碑人工拍板')?.reviewStatus).toBe(
      'pending',
    );
    expect(cards.find((c) => c.title === '含脱敏告警模式卡')?.reviewStatus).toBe(
      'pending',
    );

    const digestRes = await app.request('/api/digest/autonomous');
    expect(digestRes.status).toBe(200);
    const digest = await digestRes.json();
    expect(digest.autoCompiledCardCount).toBe(1);
    expect(digest.pendingReviewCardCount).toBe(2);
    expect(digest.pendingCareerCardCount).toBe(1);
    expect(digest.pendingWarningCardCount).toBe(1);

    const runsPageRes = await app.request('/api/runs?status=succeeded&limit=1&offset=0');
    expect(runsPageRes.status).toBe(200);
    const runsPageJson = await runsPageRes.json();
    expect(runsPageJson.runs).toHaveLength(1);
    expect(typeof runsPageJson.hasMore).toBe('boolean');

    const commitsPageRes = await app.request('/api/wiki/commits?limit=1&offset=0');
    expect(commitsPageRes.status).toBe(200);
    const commitsPageJson = await commitsPageRes.json();
    expect(commitsPageJson.commits).toHaveLength(1);
    expect(typeof commitsPageJson.hasMore).toBe('boolean');
  });

  it('runs Phase 9 preference self-evolution with ledger snapshots, rollback, and transparent triage interception audit', async () => {
    const gateway = new ScriptedLlmGateway();

    gateway.onStructured = async (params) => {
      if (params.schemaName === 'PreferenceEvolutionCandidates') {
        return {
          object: {
            summary: '识别到用户反复丢弃基础命令行参数速查卡片。',
            candidates: [
              {
                kind: 'excluded_topic',
                value: '基础命令行参数速查',
                confidence: 'high',
                rationale: '历史 2 张命令行参数卡片均被丢弃。',
                evidenceCardIds: ['card-d1', 'card-d2'],
                evidenceReasons: {
                  'card-d1': '纯 tar 参数速查',
                  'card-d2': '纯 find 参数速查',
                },
              },
            ],
          },
        };
      }
      if (params.schemaName === 'SessionChunkTriage') {
        expect(params.system).toContain('[AI 自进化排除] 基础命令行参数速查');
        return {
          object: {
            hasValue: false,
            discardReason: '命中排除主题：基础命令行参数速查',
            matchedAutoExcludedRule: '基础命令行参数速查',
            valuableHighlights: [],
            updatedRollingSummary: '仅查询命令行参数',
          },
        };
      }
      throw new Error(`Unexpected schemaName: ${params.schemaName}`);
    };

    const { app, repo } = await setupPipelineHarness(gateway);
    const b1 = repo.createOrGetBriefing('local', '2026-12-10', 'completed');
    repo.createDraftCard({
      id: 'card-d1',
      briefingId: b1.id,
      userId: 'local',
      category: 'knowledge',
      title: 'tar 压缩参数速查',
      summary: 'tar -czvf 参数',
      contentMd: 'tar 参数',
      tags: ['cli'],
      sourceRefs: [],
      reviewStatus: 'discarded',
    });
    repo.createDraftCard({
      id: 'card-d2',
      briefingId: b1.id,
      userId: 'local',
      category: 'knowledge',
      title: 'find 查找参数速查',
      summary: 'find -name 参数',
      contentMd: 'find 参数',
      tags: ['cli'],
      sourceRefs: [],
      reviewStatus: 'discarded',
    });
    repo.createDraftCard({
      id: 'card-k1',
      briefingId: b1.id,
      userId: 'local',
      category: 'career',
      title: '网关限流架构优化',
      summary: '滑动窗口限流',
      contentMd: '限流实践',
      tags: ['redis'],
      sourceRefs: [],
      reviewStatus: 'compiled',
    });

    // 1. 分析历史反馈 -> 产出带证据候选规则
    const evoRes = await app.request('/api/evolution/run', { method: 'POST' });
    expect(evoRes.status).toBe(200);
    const evoJson = await evoRes.json();
    expect(evoJson.candidates).toHaveLength(1);
    expect(evoJson.candidates[0].evidence).toHaveLength(2);

    // 2. 采纳候选规则 -> 写入规则表并生成账本快照 v1
    const adoptRes = await app.request('/api/evolution/rules/adopt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        evolutionRunId: evoJson.run.id,
        candidates: evoJson.candidates,
      }),
    });
    expect(adoptRes.status).toBe(200);
    const adoptJson = await adoptRes.json();
    expect(adoptJson.snapshot.version).toBe(1);
    const ruleId = adoptJson.addedRules[0].id as string;

    // 3. 触发一次蒸馏 -> 命中自进化规则被跳过，并可在 GET /api/evolution/ledger 透明审计
    await app.request('/api/ingest/segments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segments: [
          {
            source: 'codex',
            externalSessionId: 'sess-cli-test',
            seq: 0,
            contentHash: 'h-cli-1',
            capturedAt: '2026-12-13T04:00:00.000Z',
            messages: [{ role: 'user', content: 'tar 怎么排除 dist 文件夹？' }],
            redactionMeta: { totalHits: 0, ruleCounts: {} },
          },
        ],
      }),
    });
    const genRes = await app.request('/api/briefings/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-13' }),
    });
    expect(genRes.status).toBe(200);
    expect((await genRes.json()).generatedCardCount).toBe(0);

    const ledger1 = await (await app.request('/api/evolution/ledger')).json();
    expect(ledger1.interceptedLogs).toHaveLength(1);
    expect(ledger1.interceptedLogs[0].matchedRule).toBe('基础命令行参数速查');

    // 4. 停用规则生成 v2，再一键回滚到 v1 生成 v3，规则恢复为 enabled=true
    const toggleRes = await app.request(`/api/evolution/rules/${ruleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    expect((await toggleRes.json()).snapshot.version).toBe(2);

    const rollbackRes = await app.request('/api/evolution/ledger/1/rollback', {
      method: 'POST',
    });
    expect(rollbackRes.status).toBe(200);
    const rollbackJson = await rollbackRes.json();
    expect(rollbackJson.snapshot.version).toBe(3);
    expect(rollbackJson.snapshot.rolledBackFromVersion).toBe(1);
    expect(rollbackJson.rules[0].enabled).toBe(true);
  });
});
