/**
 * @devbrain/ai-core 核心单元测试。
 * 使用可编程的 MockLlmGateway 与内存版 WikiToolBackend，
 * 重点验证：消息边界分块、降噪跳过高价模型、跨块滚动摘要传递、
 * Wiki 编译多轮工具循环、工具报错自纠、以及最大步数/Token 预算保护阈值。
 */
import { describe, expect, it } from 'vitest';
import type {
  CardCategory,
  WikiFrontmatter,
  WikiPage,
  WikiSearchHit,
} from '@devbrain/shared';
import {
  analyzeWikiGraph,
  buildAbstractSystemPrompt,
  buildCompilerSystemPrompt,
  buildDreamingMaintenanceCards,
  buildTriageSystemPrompt,
  chunkSessionSegments,
  clusterCardsForCompilation,
  computeCompilerBudget,
  DistillationPipeline,
  DreamingInspectorAgent,
  extractClipCard,
  extractClipCards,
  InMemoryTraceRecorder,
  rewriteCardAndProposeRules,
  runPreferenceEvolutionAnalysis,
  summarizeReviewFeedback,
  WikiCompilerAgent,
  WikiCompilerBudgetError,
  WikiCompilerMaxStepsError,
  type CompileCardInput,
  type GenerateStructuredParams,
  type GenerateToolTurnParams,
  type LlmGateway,
  type TokenUsage,
  type WikiToolBackend,
} from '../index.js';
import type { z } from 'zod';
import { AbstractResultSchema } from '../distill/abstractor.js';
import { TriageResultSchema } from '../distill/triage.js';

/** 内存版 Wiki 存储替身，用于纯逻辑测试 WikiCompilerAgent 循环 */
class InMemoryWikiBackend implements WikiToolBackend {
  public readonly pages = new Map<string, WikiPage>();

  async readIndex(): Promise<string> {
    if (this.pages.size === 0) {
      return '# Index\n(empty)';
    }
    return [...this.pages.values()]
      .map((p) => `- ${p.path}: ${p.frontmatter.title}`)
      .join('\n');
  }

  async searchWiki(query: string, limit = 8): Promise<WikiSearchHit[]> {
    const q = query.toLowerCase();
    const hits: WikiSearchHit[] = [];
    for (const p of this.pages.values()) {
      if (
        p.frontmatter.title.toLowerCase().includes(q) ||
        p.contentMd.toLowerCase().includes(q)
      ) {
        hits.push({
          path: p.path,
          title: p.frontmatter.title,
          category: p.frontmatter.category,
          summary: p.frontmatter.summary,
          snippet: p.contentMd.slice(0, 80),
        });
      }
    }
    return hits.slice(0, limit);
  }

  async readPage(pagePath: string): Promise<WikiPage | null> {
    return this.pages.get(pagePath) ?? null;
  }

  async createPage(
    category: CardCategory,
    slug: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage> {
    const relPath = `${category}/${slug}.md` as WikiPage['path'];
    if (this.pages.has(relPath)) {
      throw new Error(`Wiki page already exists: ${relPath}`);
    }
    const page: WikiPage = { path: relPath, frontmatter, contentMd };
    this.pages.set(relPath, page);
    return page;
  }

  async updatePage(
    pagePath: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage> {
    if (!this.pages.has(pagePath)) {
      throw new Error(`Wiki page does not exist: ${pagePath}`);
    }
    const page: WikiPage = {
      path: pagePath as WikiPage['path'],
      frontmatter,
      contentMd,
    };
    this.pages.set(pagePath, page);
    return page;
  }
}

/** 可脚本化的 Mock 大模型网关 */
class MockLlmGateway implements LlmGateway {
  public structuredCalls: Array<{ role: 'fast' | 'smart'; schemaName: string; prompt: string }> = [];
  public toolTurnCalls: Array<{ turnIndex: number; messagesCount: number }> = [];

  constructor(
    private readonly handlers: {
      onStructured?: (
        params: GenerateStructuredParams<z.ZodTypeAny>,
      ) => Promise<{ object: unknown; usage?: TokenUsage }>;
      onToolTurn?: (
        params: GenerateToolTurnParams,
        turnIndex: number,
      ) => Promise<{
        text: string;
        toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
        finishReason?: string;
        usage?: TokenUsage;
      }>;
    },
  ) {}

  getModelSummary(): string {
    return 'mock: fast=mock-fast, smart=mock-smart';
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{ object: z.infer<TSchema>; usage: TokenUsage; modelId: string }> {
    this.structuredCalls.push({
      role: params.role,
      schemaName: params.schemaName,
      prompt: params.prompt,
    });
    if (!this.handlers.onStructured) {
      throw new Error('Unexpected generateStructured call');
    }
    const res = await this.handlers.onStructured(params);
    return {
      object: params.schema.parse(res.object),
      usage: res.usage ?? { inputTokens: 100, outputTokens: 50 },
      modelId: params.role === 'fast' ? 'mock-fast' : 'mock-smart',
    };
  }

  async generateToolTurn(params: GenerateToolTurnParams) {
    const idx = this.toolTurnCalls.length;
    this.toolTurnCalls.push({
      turnIndex: idx,
      messagesCount: params.messages.length,
    });
    if (!this.handlers.onToolTurn) {
      throw new Error('Unexpected generateToolTurn call');
    }
    const res = await this.handlers.onToolTurn(params, idx);
    return {
      text: res.text,
      toolCalls: res.toolCalls,
      finishReason: res.finishReason ?? (res.toolCalls.length > 0 ? 'tool-calls' : 'stop'),
      usage: res.usage ?? { inputTokens: 150, outputTokens: 80 },
      modelId: params.role === 'fast' ? 'mock-fast' : 'mock-smart',
    };
  }
}

describe('@devbrain/ai-core', () => {
  describe('chunkSessionSegments', () => {
    it('splits long sessions along message boundaries while preserving chronological order', () => {
      const chunks = chunkSessionSegments(
        [
          {
            id: 'seg-2',
            source: 'codex',
            externalSessionId: 's1',
            seq: 1,
            projectName: 'dev-brain',
            capturedAt: '2026-12-06T10:05:00.000Z',
            messages: [
              { role: 'user', content: 'B'.repeat(200) },
              { role: 'assistant', content: 'C'.repeat(200) },
            ],
          },
          {
            id: 'seg-1',
            source: 'codex',
            externalSessionId: 's1',
            seq: 0,
            projectName: 'dev-brain',
            capturedAt: '2026-12-06T10:00:00.000Z',
            messages: [{ role: 'user', content: 'A'.repeat(200) }],
          },
        ],
        120,
      );

      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks[0]?.formattedTranscript).toContain('A');
      expect(chunks[0]?.segmentIds).toEqual(['seg-1']);
      expect(chunks[chunks.length - 1]?.formattedTranscript).toContain('C');
    });
  });

  describe('DistillationPipeline', () => {
    it('skips SMART_MODEL when all chunks are filtered out as noise', async () => {
      const gateway = new MockLlmGateway({
        onStructured: async () => ({
          object: {
            hasValue: false,
            discardReason: '仅包含简单终端命令查询',
            valuableHighlights: [],
            updatedRollingSummary: '查询基础 shell 命令',
          },
          usage: { inputTokens: 80, outputTokens: 20 },
        }),
      });

      const pipeline = new DistillationPipeline(gateway);
      const trace = new InMemoryTraceRecorder();

      const res = await pipeline.run({
        briefingDate: '2026-12-06',
        segments: [
          {
            id: 'seg-noise',
            source: 'codex',
            externalSessionId: 's-noise',
            seq: 0,
            projectName: null,
            capturedAt: '2026-12-06T10:00:00.000Z',
            messages: [{ role: 'user', content: 'ls 怎么按时间排序' }],
          },
        ],
        trace,
      });

      expect(res.cards).toEqual([]);
      expect(res.processedSegmentIds).toEqual(['seg-noise']);
      // 只应调用过一次 FAST_MODEL 降噪，完全跳过 SMART_MODEL
      expect(gateway.structuredCalls).toHaveLength(1);
      expect(gateway.structuredCalls[0]?.role).toBe('fast');
    });

    it('runs multi-chunk triage with rolling summary and abstracts DraftCards with provenance & traces', async () => {
      const triagePrompts: string[] = [];
      let triageCount = 0;

      const gateway = new MockLlmGateway({
        onStructured: async (params) => {
          if (params.schemaName === 'SessionChunkTriage') {
            triagePrompts.push(params.prompt);
            triageCount += 1;
            return {
              object: {
                hasValue: true,
                valuableHighlights: [
                  {
                    topic: `Redis 锁排查阶段 ${triageCount}`,
                    categoryHint: 'knowledge',
                    keyPoints: ['Lua 原子删锁', '续期防过期'],
                    evidenceSummary: '排查高并发下锁误删问题并给出 Lua 方案',
                  },
                ],
                updatedRollingSummary: `阶段${triageCount}摘要：已定位误删原因`,
              },
              usage: { inputTokens: 120, outputTokens: 40 },
            };
          }

          return {
            object: {
              overview: '今天定位并解决了分布式锁在高并发下的安全释放问题。',
              cards: [
                {
                  category: 'knowledge',
                  title: 'Redis 分布式锁安全释放实践',
                  summary: '使用唯一 token + Lua 原子脚本防止误删他人锁。',
                  contentMd:
                    '## 核心概念\n\n通过随机 value 标识持有者。\n\n## 关键细节与坑点\n\n释放前校验再删除必须保证原子性。',
                  tags: ['redis', 'lock'],
                  sourceSegmentIds: ['seg-a'],
                  redactionWarnings: [],
                },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 100 },
          };
        },
      });

      const pipeline = new DistillationPipeline(gateway, 90);
      const trace = new InMemoryTraceRecorder();

      const res = await pipeline.run({
        briefingDate: '2026-12-06',
        segments: [
          {
            id: 'seg-a',
            source: 'gemini',
            externalSessionId: 's-redis',
            seq: 0,
            projectName: 'checkout',
            capturedAt: '2026-12-06T09:00:00.000Z',
            messages: [{ role: 'user', content: 'A'.repeat(240) }],
          },
          {
            id: 'seg-b',
            source: 'gemini',
            externalSessionId: 's-redis',
            seq: 1,
            projectName: 'checkout',
            capturedAt: '2026-12-06T09:05:00.000Z',
            messages: [{ role: 'assistant', content: 'B'.repeat(240) }],
          },
        ],
        trace,
      });

      expect(triageCount).toBe(2);
      // 验证第一块的更新摘要传给了第二块
      expect(triagePrompts[1]).toContain('阶段1摘要：已定位误删原因');
      expect(res.cards).toHaveLength(1);
      expect(res.cards[0]?.sourceRefs.map((r) => r.segmentId)).toEqual(['seg-a']);
      expect(res.updatedSessionSummaries[0]?.rollingSummary).toBe(
        '阶段2摘要：已定位误删原因',
      );
      expect(res.totalUsage).toEqual({ inputTokens: 440, outputTokens: 180 });
      expect(trace.getSteps().map((s) => s.stepName)).toEqual([
        'distill.chunk',
        'distill.triage',
        'distill.triage',
        'distill.abstract',
      ]);
    });

    it('accepts omitted nested fields and null discardReason from OpenAI-compatible models with safe fallbacks', async () => {
      // 模拟兼容网关模型省略 evidenceSummary、tags、sourceSegmentIds、redactionWarnings 及返回 discardReason: null
      const parsedTriage = TriageResultSchema.parse({
        hasValue: true,
        discardReason: null,
        valuableHighlights: [
          {
            topic: 'DeepSeek 兼容契约测试',
            categoryHint: 'knowledge',
            keyPoints: ['兼容省略字段', '自动用 keyPoints 兜底'],
          },
        ],
        updatedRollingSummary: '验证契约兼容',
      });
      expect(parsedTriage.valuableHighlights[0]?.evidenceSummary).toBe('');

      const parsedAbstract = AbstractResultSchema.parse({
        cards: [
          {
            category: 'knowledge',
            title: 'OpenAI-Compatible 结构化输出容错',
            summary: '针对省略默认数组字段提供 Zod 兜底。',
            contentMd: '## 核心概念\n\n使用 default([]) 与 fallback。',
          },
        ],
      });
      expect(parsedAbstract.overview).toBe('');
      expect(parsedAbstract.cards[0]?.redactionWarnings).toEqual([]);

      const gateway = new MockLlmGateway({
        onStructured: async (params) => {
          if (params.schemaName === 'SessionChunkTriage') {
            return {
              object: {
                hasValue: true,
                discardReason: null,
                valuableHighlights: [
                  {
                    topic: 'DeepSeek 兼容契约测试',
                    categoryHint: 'knowledge',
                    keyPoints: ['兼容省略字段', '自动用 keyPoints 兜底'],
                  },
                ],
                updatedRollingSummary: '验证契约兼容',
              },
            };
          }
          return {
            object: {
              cards: [
                {
                  category: 'knowledge',
                  title: 'OpenAI-Compatible 结构化输出容错',
                  summary: '针对省略默认数组字段提供 Zod 兜底。',
                  contentMd: '## 核心概念\n\n使用 default([]) 与 fallback。',
                },
              ],
            },
          };
        },
      });

      const pipeline = new DistillationPipeline(gateway);
      const trace = new InMemoryTraceRecorder();
      const res = await pipeline.run({
        briefingDate: '2026-12-07',
        segments: [
          {
            id: 'seg-compat',
            source: 'gemini',
            externalSessionId: 's-compat',
            seq: 1,
            projectName: 'dev-brain',
            capturedAt: '2026-12-07T08:00:00.000Z',
            messages: [
              { role: 'user', content: '验证结构化输出容错' },
              { role: 'assistant', content: '已确认需要为非 strict 模型补默认字段' },
            ],
          },
        ],
        trace,
      });

      expect(res.overview).toBe('今日已完成会话整理与工程资产提炼。');
      expect(res.cards).toHaveLength(1);
      expect(res.cards[0]?.sourceRefs.map((r) => r.segmentId)).toEqual([
        'seg-compat',
      ]);
    });
  });

  describe('WikiCompilerAgent', () => {
    it('executes multi-step index/search/create/update loop and self-corrects tool validation errors', async () => {
      const backend = new InMemoryWikiBackend();
      await backend.createPage(
        'knowledge',
        'redis-lock',
        {
          id: 'redis-lock',
          title: 'Redis 锁基础',
          summary: 'SET NX EX 基础用法。',
          category: 'knowledge',
          tags: ['redis'],
          created_at: '2026-12-01',
          updated_at: '2026-12-01',
          sources: ['briefing-2026-12-01'],
        },
        '## 基础\n\n使用 SET NX EX。',
      );

      let sawInvalidSlugError = false;

      const gateway = new MockLlmGateway({
        onToolTurn: async (params, turnIdx) => {
          if (turnIdx === 0) {
            return {
              text: '',
              toolCalls: [
                { toolCallId: 'tc-1', toolName: 'read_index', args: {} },
                {
                  toolCallId: 'tc-2',
                  toolName: 'search_wiki',
                  args: { query: 'redis' },
                },
              ],
            };
          }

          if (turnIdx === 1) {
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 'tc-3',
                  toolName: 'read_page',
                  args: { path: 'knowledge/redis-lock.md' },
                },
                // 故意传一个带空格的非法 slug，验证 Agent 循环把报错回传模型并自纠
                {
                  toolCallId: 'tc-4',
                  toolName: 'create_page',
                  args: {
                    category: 'career',
                    slug: 'Invalid Slug',
                    frontmatter: {
                      id: 'Invalid Slug',
                      title: '网关优化',
                      summary: 'P99 降低 40%',
                      category: 'career',
                      tags: ['gateway'],
                      created_at: '2026-12-06',
                      updated_at: '2026-12-06',
                      sources: ['briefing-2026-12-06'],
                    },
                    contentMd: '## 成果\n\nP99 降 40%',
                  },
                },
              ],
            };
          }

          if (turnIdx === 2) {
            const lastToolMsg = params.messages[params.messages.length - 1];
            const serialized = JSON.stringify(lastToolMsg);
            sawInvalidSlugError = serialized.includes('Invalid slug');

            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 'tc-5',
                  toolName: 'update_page',
                  args: {
                    path: 'knowledge/redis-lock.md',
                    changeSummary: '补充 Lua 原子释放与 Watchdog 细节',
                    frontmatter: {
                      id: 'redis-lock',
                      title: 'Redis 锁基础与高并发实践',
                      summary: '包含 SET NX EX、Lua 释放与 Watchdog 续期。',
                      category: 'knowledge',
                      tags: ['redis', 'distributed'],
                      created_at: '2026-12-01',
                      updated_at: '2026-12-06',
                      sources: ['briefing-2026-12-01', 'briefing-2026-12-06'],
                    },
                    contentMd:
                      '## 基础\n\n使用 SET NX EX。\n\n## 进阶\n\n通过 Lua 脚本安全释放。',
                  },
                },
                {
                  toolCallId: 'tc-6',
                  toolName: 'create_page',
                  args: {
                    category: 'career',
                    slug: 'gateway-p99-optimization',
                    frontmatter: {
                      id: 'gateway-p99-optimization',
                      title: '网关 P99 延迟优化',
                      summary: '压测后接口 P99 降低 40%。',
                      category: 'career',
                      tags: ['gateway'],
                      created_at: '2026-12-06',
                      updated_at: '2026-12-06',
                      sources: ['briefing-2026-12-06'],
                    },
                    contentMd: '## 结果与收获\n\n接口 P99 降低 40%。',
                  },
                },
              ],
            };
          }

          return {
            text: '更新 Redis 锁词条并新增网关 P99 优化履历页',
            toolCalls: [],
          };
        },
      });

      const agent = new WikiCompilerAgent(gateway);
      const trace = new InMemoryTraceRecorder();

      const result = await agent.compile({
        cards: [
          {
            id: 'card-1',
            category: 'knowledge',
            title: 'Redis Lua 释放锁',
            summary: '防止误删他人锁',
            contentMd: '使用 Lua 脚本删锁',
            tags: ['redis'],
            userNote: null,
            briefingDate: '2026-12-06',
          },
          {
            id: 'card-2',
            category: 'career',
            title: '网关优化',
            summary: '优化网关长尾延迟',
            contentMd: '连接池复用',
            tags: ['gateway'],
            userNote: '压测后接口 P99 降低 40%',
            briefingDate: '2026-12-06',
          },
        ],
        backend,
        trace,
      });

      expect(sawInvalidSlugError).toBe(true);
      expect(result.commitSummary).toBe(
        '更新 Redis 锁词条并新增网关 P99 优化履历页',
      );
      expect(result.mutatedPaths).toEqual([
        'knowledge/redis-lock.md',
        'career/gateway-p99-optimization.md',
      ]);
      expect(
        trace.getSteps().some((s) => s.status === 'failed' && s.toolName === 'create_page'),
      ).toBe(true);
    });

    it('throws WikiCompilerMaxStepsError when loop exceeds maxSteps', async () => {
      const backend = new InMemoryWikiBackend();
      const gateway = new MockLlmGateway({
        onToolTurn: async (_params, idx) => ({
          text: '',
          toolCalls: [
            { toolCallId: `loop-${idx}`, toolName: 'read_index', args: {} },
          ],
        }),
      });

      const agent = new WikiCompilerAgent(gateway, { maxSteps: 2 });
      const trace = new InMemoryTraceRecorder();

      await expect(
        agent.compile({
          cards: [
            {
              id: 'c1',
              category: 'knowledge',
              title: 'Test',
              summary: 'Summary',
              contentMd: 'Body',
              tags: [],
              userNote: null,
              briefingDate: '2026-12-06',
            },
          ],
          backend,
          trace,
        }),
      ).rejects.toBeInstanceOf(WikiCompilerMaxStepsError);
    });

    it('throws WikiCompilerBudgetError when cumulative token usage exceeds limit', async () => {
      const backend = new InMemoryWikiBackend();
      const gateway = new MockLlmGateway({
        onToolTurn: async () => ({
          text: '',
          toolCalls: [
            { toolCallId: 'tc-1', toolName: 'read_index', args: {} },
          ],
          usage: { inputTokens: 600, outputTokens: 500 },
        }),
      });

      const agent = new WikiCompilerAgent(gateway, { maxTotalTokens: 1000 });
      const trace = new InMemoryTraceRecorder();

      await expect(
        agent.compile({
          cards: [
            {
              id: 'c1',
              category: 'knowledge',
              title: 'Test',
              summary: 'Summary',
              contentMd: 'Body',
              tags: [],
              userNote: null,
              briefingDate: '2026-12-06',
            },
          ],
          backend,
          trace,
        }),
      ).rejects.toBeInstanceOf(WikiCompilerBudgetError);
    });

    it('injects custom Directory-as-Prompt categories into distillation and Wiki compiler tool scope', async () => {
      const customCategories = [
        {
          slug: 'career',
          name: '履历与架构',
          description: '项目架构与可量化成果',
          templateHint: '## 背景\n\n## 权衡\n\n## 结果',
          archived: false,
        },
        {
          slug: 'troubleshooting',
          name: '线上踩坑排障',
          description: '只收线上 Bug 根因定位、紧急止血与预防复盘',
          templateHint: '## 故障现象\n\n## 根因定位\n\n## 修复与预防',
          archived: false,
        },
        {
          slug: 'legacy-notes',
          name: '旧版笔记',
          description: '已停用的旧目录',
          archived: true,
        },
      ];

      const capturedSystems: string[] = [];
      const distillGateway = new MockLlmGateway({
        onStructured: async (params) => {
          capturedSystems.push(params.system);
          if (params.schemaName === 'SessionChunkTriage') {
            return {
              object: {
                hasValue: true,
                valuableHighlights: [
                  {
                    topic: 'Redis 连接池耗尽排障',
                    categoryHint: 'troubleshooting',
                    keyPoints: ['连接未归还', '调大超时并补池监控'],
                    evidenceSummary: '排查生产 Redis 连接池耗尽故障',
                  },
                ],
                updatedRollingSummary: '完成 Redis 连接池故障复盘',
              },
            };
          }
          return {
            object: {
              overview: '梳理线上排障经验',
              cards: [
                {
                  category: 'troubleshooting',
                  title: 'Redis 连接池耗尽故障复盘',
                  summary: '修复连接泄漏并增加连接池告警。',
                  contentMd: '## 故障现象\n\n请求超时。\n\n## 根因定位\n\n异常分支未释放连接。',
                  tags: ['redis', 'incident'],
                },
              ],
            },
          };
        },
      });

      const pipeline = new DistillationPipeline(distillGateway);
      const distillTrace = new InMemoryTraceRecorder();
      const distillRes = await pipeline.run({
        briefingDate: '2026-12-07',
        segments: [
          {
            id: 'seg-incident',
            source: 'gemini',
            externalSessionId: 's-inc',
            seq: 1,
            projectName: 'checkout',
            capturedAt: '2026-12-07T08:00:00.000Z',
            messages: [
              { role: 'user', content: '排查 Redis 连接池超时' },
              { role: 'assistant', content: '已定位到异常未释放连接' },
            ],
          },
        ],
        categories: customCategories,
        trace: distillTrace,
      });

      expect(distillRes.cards).toHaveLength(1);
      expect(distillRes.cards[0]?.category).toBe('troubleshooting');
      // 验证自定义目录的提示词与模板确实注入了系统 Prompt，且已归档目录未注入活跃选型
      expect(capturedSystems[0]).toContain('troubleshooting');
      expect(capturedSystems[0]).toContain('只收线上 Bug 根因定位');
      expect(capturedSystems[0]).not.toContain('legacy-notes');
      expect(capturedSystems[1]).toContain('## 故障现象');

      // 验证 WikiCompilerAgent 拒绝写入已归档目录 legacy-notes，并允许写入自定义目录 troubleshooting
      const backend = new InMemoryWikiBackend();
      const compileSystems: string[] = [];
      let sawArchivedError = false;

      const compileGateway = new MockLlmGateway({
        onToolTurn: async (params, turnIdx) => {
          compileSystems.push(params.system);
          if (turnIdx === 0) {
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 'tc-bad',
                  toolName: 'create_page',
                  args: {
                    category: 'legacy-notes',
                    slug: 'old-note',
                    frontmatter: {
                      id: 'old-note',
                      title: 'Should fail',
                      summary: 'Archived category must reject create_page',
                      category: 'legacy-notes',
                      tags: [],
                      created_at: '2026-12-07',
                      updated_at: '2026-12-07',
                      sources: ['briefing-2026-12-07'],
                    },
                    contentMd: 'Body',
                  },
                },
              ],
            };
          }
          if (turnIdx === 1) {
            const lastToolMsg = params.messages[params.messages.length - 1];
            if (JSON.stringify(lastToolMsg).includes('"ok":false')) {
              sawArchivedError = true;
            }
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 'tc-good',
                  toolName: 'create_page',
                  args: {
                    category: 'troubleshooting',
                    slug: 'redis-pool-leak',
                    frontmatter: {
                      id: 'redis-pool-leak',
                      title: 'Redis 连接池耗尽故障复盘',
                      summary: '修复连接泄漏并增加连接池告警。',
                      category: 'troubleshooting',
                      tags: ['redis', 'incident'],
                      created_at: '2026-12-07',
                      updated_at: '2026-12-07',
                      sources: ['briefing-2026-12-07'],
                    },
                    contentMd: '## 故障现象\n\n请求超时。',
                  },
                },
              ],
            };
          }
          return {
            text: '新增 Redis 连接池耗尽排障词条',
            toolCalls: [],
          };
        },
      });

      const agent = new WikiCompilerAgent(compileGateway);
      const compileTrace = new InMemoryTraceRecorder();
      const compileRes = await agent.compile({
        cards: [
          {
            id: 'c-inc',
            category: 'troubleshooting',
            title: 'Redis 连接池耗尽故障复盘',
            summary: '修复连接泄漏并增加连接池告警。',
            contentMd: '## 故障现象\n\n请求超时。',
            tags: ['redis', 'incident'],
            userNote: null,
            briefingDate: '2026-12-07',
          },
        ],
        backend,
        categories: customCategories,
        trace: compileTrace,
      });

      expect(sawArchivedError).toBe(true);
      expect(compileSystems[0]).toContain('troubleshooting/<slug>.md');
      expect(compileRes.mutatedPaths).toEqual([
        'troubleshooting/redis-pool-leak.md',
      ]);
    });

    it('injects briefingStyle preferences without weakening redaction rules and validates proposals in card tuner', async () => {
      const promptWithStyle = buildAbstractSystemPrompt(
        [
          {
            slug: 'career',
            name: '履历与架构',
            description: '项目实战',
            archived: false,
          },
        ],
        {
          detailLevel: 'concise',
          tone: 'resume',
          customRules: ['尽量突出量化指标', '结论前置'],
          excludedTopics: [],
        },
      );

      expect(promptWithStyle).toContain('【脱敏与抽象铁律');
      expect(promptWithStyle).toContain('精简干货');
      expect(promptWithStyle).toContain('履历亮点');
      expect(promptWithStyle).toContain('尽量突出量化指标');
      expect(promptWithStyle.indexOf('【脱敏与抽象铁律')).toBeLessThan(
        promptWithStyle.indexOf('【用户简报写作偏好】'),
      );

      const tunerGateway = new MockLlmGateway({
        onStructured: async () => ({
          object: {
            rewritten: {
              category: 'career',
              title: '订单支付幂等链路压测优化',
              summary: '通过分布式锁与状态机消除并发重复扣款。',
              contentMd: '- **背景**：高并发下单存在重入\n- **方案**：Redis + DB 唯一约束',
              tags: ['idempotency', 'redis'],
              redactionWarnings: [],
            },
            assistantNote: '已收敛为精简要点并补充规则提案。',
            proposals: [
              {
                kind: 'set_detail_level',
                detailLevel: 'concise',
                reason: '以后希望默认更精简',
              },
              {
                kind: 'add_custom_rule',
                rule: '用列表替代长段落',
                reason: '更方便手机扫读',
              },
              {
                kind: 'update_category_description',
                categorySlug: 'unknown-slug',
                newDescription: '无效目录应该被自动过滤',
                reason: '测试过滤',
              },
              {
                kind: 'set_tone',
                tone: 'pragmatic',
                reason: '与当前默认一致应被去重过滤',
              },
            ],
          },
          usage: { inputTokens: 210, outputTokens: 95 },
        }),
      });

      const baseCard = {
        id: 'card-tuner-1',
        category: 'career',
        title: '支付幂等改造',
        summary: '长篇摘要',
        contentMd: '原始长正文',
        tags: ['redis'],
        userNote: null,
        redactionWarnings: [],
      };

      const resWithProposals = await rewriteCardAndProposeRules({
        card: baseCard,
        instruction: '压成几条干货，以后也都精简一点',
        gateway: tunerGateway,
      });

      expect(resWithProposals.cardId).toBe('card-tuner-1');
      expect(resWithProposals.rewritten.title).toBe('订单支付幂等链路压测优化');
      expect(resWithProposals.proposals).toEqual([
        {
          kind: 'set_detail_level',
          detailLevel: 'concise',
          reason: '以后希望默认更精简',
        },
        {
          kind: 'add_custom_rule',
          rule: '用列表替代长段落',
          reason: '更方便手机扫读',
        },
      ]);

      const resNoProposals = await rewriteCardAndProposeRules({
        card: baseCard,
        instruction: '只改当前卡片',
        includeStyleProposals: false,
        gateway: tunerGateway,
      });
      expect(resNoProposals.proposals).toEqual([]);
    });

    it('injects excludedTopics into both triage and abstractor prompts during distillation', async () => {
      const triagePrompt = buildTriageSystemPrompt([], ['学校大论文模型实验']);
      expect(triagePrompt).toContain('【用户明确排除的主题（最高优先级，命中即跳过）】');
      expect(triagePrompt).toContain('学校大论文模型实验');

      const abstractPrompt = buildAbstractSystemPrompt([], {
        detailLevel: 'balanced',
        tone: 'pragmatic',
        customRules: [],
        excludedTopics: ['学校大论文模型实验'],
      });
      expect(abstractPrompt).toContain('【用户排除主题兜底（严禁生成卡片）】');
      expect(abstractPrompt).toContain('学校大论文模型实验');

      const capturedSystems: Array<{ schemaName: string; system: string }> = [];
      const exclusionGateway = new MockLlmGateway({
        onStructured: async (params) => {
          capturedSystems.push({
            schemaName: params.schemaName,
            system: params.system,
          });
          if (params.schemaName === 'SessionChunkTriage') {
            return {
              object: {
                hasValue: true,
                valuableHighlights: [
                  {
                    topic: 'Redis 流水线优化',
                    categoryHint: 'knowledge',
                    keyPoints: ['减少 RTT'],
                    evidenceSummary: '批量写入压测降低延迟',
                  },
                ],
                updatedRollingSummary: '完成优化',
              },
              usage: { inputTokens: 80, outputTokens: 40 },
            };
          }
          return {
            object: {
              overview: 'Redis 优化。',
              cards: [
                {
                  category: 'knowledge',
                  title: 'Redis Pipeline 批量优化',
                  summary: '合并往返耗时。',
                  contentMd: '## 关键点\n\n减少 RTT。',
                  tags: ['redis'],
                  sourceSegmentIds: ['seg-1'],
                  redactionWarnings: [],
                },
              ],
            },
            usage: { inputTokens: 120, outputTokens: 60 },
          };
        },
      });

      const pipeline = new DistillationPipeline(exclusionGateway);
      const trace = new InMemoryTraceRecorder();
      await pipeline.run({
        briefingDate: '2026-12-08',
        segments: [
          {
            id: 'seg-1',
            source: 'gemini',
            externalSessionId: 's-exc',
            seq: 0,
            projectName: null,
            capturedAt: '2026-12-08T08:00:00.000Z',
            messages: [{ role: 'user', content: '讨论 Redis Pipeline 批量操作' }],
          },
        ],
        briefingStyle: {
          detailLevel: 'balanced',
          tone: 'pragmatic',
          customRules: [],
          excludedTopics: ['学术论文盲审与消融实验'],
        },
        trace,
      });

      expect(
        capturedSystems.find((c) => c.schemaName === 'SessionChunkTriage')
          ?.system,
      ).toContain('学术论文盲审与消融实验');
      expect(
        capturedSystems.find((c) => c.schemaName === 'DailyBriefingDrafts')
          ?.system,
      ).toContain('学术论文盲审与消融实验');
    });
  });

  describe('Phase 6G: Clip fast-track & Clustered Wiki compilation', () => {
    it('extracts a structured card directly from clipped text without triage, merges tags, and appends source URL', async () => {
      let structuredCalls = 0;
      let capturedSystem = '';
      const gateway = new MockLlmGateway({
        onStructured: async (params) => {
          structuredCalls += 1;
          capturedSystem = params.system;
          expect(params.schemaName).toBe('WebClipDraftCards');
          return {
            object: {
              cards: [
                {
                  category: 'knowledge',
                  title: 'Redis 缓存穿透、击穿与雪崩的区别与治理方案',
                  summary:
                    '分别通过布隆过滤器/空值缓存、互斥锁/逻辑过期、随机 TTL 治理三类缓存异常。',
                  contentMd:
                    '## 核心概念\n\n- **缓存穿透**：查询不存在的数据直击 DB。\n- **缓存击穿**：热点 key 过期瞬间并发穿透。',
                  tags: ['#Redis', 'Cache', 'redis'],
                  redactionWarnings: [],
                },
              ],
            },
            usage: { inputTokens: 220, outputTokens: 130 },
          };
        },
      });

      const trace = new InMemoryTraceRecorder();
      const res = await extractClipCard({
        text: '问：Redis 缓存穿透、击穿和雪崩有什么区别？\n答：穿透是查不存在的 key，可用布隆过滤器；击穿是热点 key 失效，可用互斥锁。',
        url: 'https://example.feishu.cn/docx/redis-bagu',
        pageTitle: '后端高频八股笔记',
        hintTags: ['interview-prep', 'Redis'],
        briefingDate: '2026-12-09',
        sourceRef: {
          segmentId: 'seg-clip-1',
          source: 'web_clip',
          externalSessionId: 'clip-abc123',
          capturedAt: '2026-12-09T09:00:00.000Z',
          url: 'https://example.feishu.cn/docx/redis-bagu',
          pageTitle: '后端高频八股笔记',
        },
        gateway,
        trace,
      });

      expect(structuredCalls).toBe(1);
      expect(capturedSystem).toContain('活跃知识大目录');
      expect(capturedSystem).toContain('knowledge');
      expect(res.card.category).toBe('knowledge');
      expect(res.card.tags).toEqual(['redis', 'cache', 'interview-prep']);
      expect(res.card.contentMd).toContain(
        '> 来源：[后端高频八股笔记](https://example.feishu.cn/docx/redis-bagu)',
      );
      expect(res.card.sourceRefs[0]?.url).toBe(
        'https://example.feishu.cn/docx/redis-bagu',
      );
      expect(trace.getSteps()).toHaveLength(1);
      expect(trace.getSteps()[0]?.stepName).toBe('clip.extract');
    });

    it('extractClipCards splits unrelated topics into separate cards while preserving source attribution', async () => {
      const gateway = new MockLlmGateway({
        onStructured: async (params) => {
          expect(params.schemaName).toBe('WebClipDraftCards');
          expect(params.system).toContain('跨无关主题自动拆多卡');
          return {
            object: {
              cards: [
                {
                  category: 'knowledge',
                  title: 'Redis 缓存雪崩治理方案',
                  summary: '通过随机 TTL、多级缓存和熔断降级防止雪崩。',
                  contentMd: '## 雪崩原因\n\n大量 key 同时过期。',
                  tags: ['redis', 'cache'],
                  redactionWarnings: [],
                },
                {
                  category: 'knowledge',
                  title: 'MySQL 索引下推（ICP）优化原理',
                  summary: '在存储引擎层提前过滤非主键条件，减少回表次数。',
                  contentMd: '## 原理\n\n联合索引过滤下推至 InnoDB。',
                  tags: ['mysql', 'innodb'],
                  redactionWarnings: [],
                },
              ],
            },
            usage: { inputTokens: 320, outputTokens: 210 },
          };
        },
      });

      const trace = new InMemoryTraceRecorder();
      const res = await extractClipCards({
        text: '1. Redis 缓存雪崩怎么防？\n2. MySQL 索引下推是什么？',
        url: 'https://example.feishu.cn/docx/mixed-bagu',
        pageTitle: '后端综合面试题',
        briefingDate: '2026-12-23',
        sourceRef: {
          segmentId: 'seg-clip-multi',
          source: 'web_clip',
          externalSessionId: 'clip-multi-1',
          capturedAt: '2026-12-23T09:00:00.000Z',
          url: 'https://example.feishu.cn/docx/mixed-bagu',
          pageTitle: '后端综合面试题',
        },
        gateway,
        trace,
      });

      expect(res.cards).toHaveLength(2);
      expect(res.cards[0]?.tags).toEqual(['redis', 'cache']);
      expect(res.cards[1]?.tags).toEqual(['mysql', 'innodb']);
      expect(res.cards[0]?.contentMd).toContain('https://example.feishu.cn/docx/mixed-bagu');
      expect(res.cards[1]?.contentMd).toContain('https://example.feishu.cn/docx/mixed-bagu');
      expect(trace.getSteps()[0]?.outputSummary).toContain('共拆解提炼 2 张卡片');
    });

    it('clusters related cards by category, shared tags, and title keywords while scaling compiler budget', () => {
      const makeCard = (
        id: string,
        category: CardCategory,
        title: string,
        tags: string[],
      ): CompileCardInput => ({
        id,
        category,
        title,
        summary: title,
        contentMd: `## ${title}\n\n内容`,
        tags,
        userNote: null,
        briefingDate: '2026-12-09',
      });

      const cards: CompileCardInput[] = [
        makeCard('r1', 'knowledge', 'Redis 缓存穿透与布隆过滤器', ['redis', '八股']),
        makeCard('r2', 'knowledge', 'Redis RDB 与 AOF 持久化机制', ['Redis', 'persistence']),
        makeCard('r3', 'knowledge', 'Redis 集群槽位迁移原理', ['cluster']),
        makeCard('m1', 'knowledge', 'MySQL InnoDB MVCC 实现原理', ['mysql', '八股']),
        makeCard('m2', 'knowledge', 'MySQL 间隙锁与幻读治理', ['mysql', 'lock']),
        makeCard('c1', 'career', 'Redis 大 Key 治理压测实战', ['redis']),
      ];

      const clusters = clusterCardsForCompilation(cards);
      // knowledge 下 Redis 三题应聚为一簇（r1/r2 共享 redis 标签，r3 标题含 redis），
      // MySQL 两题聚为一簇（共享 mysql，不会被通用标签「八股」误与 Redis 连在一起），
      // career 单独分簇
      expect(clusters).toHaveLength(3);
      expect(clusters[0]?.category).toBe('knowledge');
      expect(clusters[0]?.cards.map((c) => c.id)).toEqual(['r1', 'r2', 'r3']);
      expect(clusters[0]?.sharedTags).toContain('redis');

      expect(clusters[1]?.category).toBe('knowledge');
      expect(clusters[1]?.cards.map((c) => c.id)).toEqual(['m1', 'm2']);
      expect(clusters[1]?.sharedTags).toContain('mysql');

      expect(clusters[2]?.category).toBe('career');
      expect(clusters[2]?.cards.map((c) => c.id)).toEqual(['c1']);

      // 超大主题簇按 maxClusterSize 拆批，确保全部卡片不丢不重
      const splitClusters = clusterCardsForCompilation(
        Array.from({ length: 10 }, (_, idx) =>
          makeCard(`k${idx}`, 'knowledge', `Redis 题目 ${idx}`, ['redis']),
        ),
        { maxClusterSize: 4 },
      );
      expect(splitClusters.map((c) => c.cards.length)).toEqual([4, 4, 2]);

      // 动态预算：1 张保持 12/80k，多张按数量合理放宽并有封顶
      expect(computeCompilerBudget(1)).toEqual({
        maxSteps: 12,
        maxTotalTokens: 80_000,
      });
      expect(computeCompilerBudget(6)).toEqual({
        maxSteps: 26,
        maxTotalTokens: 192_000,
      });
      expect(computeCompilerBudget(20)).toEqual({
        maxSteps: 36,
        maxTotalTokens: 240_000,
      });
    });

    it('embeds aggregation instructions in compiler prompt and honors per-call cluster context & maxSteps', async () => {
      const system = buildCompilerSystemPrompt([]);
      expect(system).toContain('【同类知识点聚合与体系化沉淀铁律');
      expect(system).toContain('禁止碎片化散落文件');

      const backend = new InMemoryWikiBackend();
      let seenUserPrompt = '';
      const gateway = new MockLlmGateway({
        onToolTurn: async (params, idx) => {
          if (idx === 0) {
            seenUserPrompt = String(params.messages[0]?.content ?? '');
            return {
              text: '',
              toolCalls: [{ toolCallId: 't1', toolName: 'read_index', args: {} }],
            };
          }
          if (idx === 1) {
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 't2',
                  toolName: 'search_wiki',
                  args: { query: 'redis' },
                },
              ],
            };
          }
          if (idx === 2) {
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 't3',
                  toolName: 'create_page',
                  args: {
                    category: 'knowledge',
                    slug: 'redis-interview-core',
                    frontmatter: {
                      id: 'redis-interview-core',
                      title: 'Redis 核心机制与高频问题体系',
                      summary: '系统归纳缓存三害与持久化原理。',
                      category: 'knowledge',
                      tags: ['redis'],
                      created_at: '2026-12-09',
                      updated_at: '2026-12-09',
                      sources: ['briefing-2026-12-09'],
                    },
                    contentMd: '## 缓存三害\n\n...\n\n## 持久化机制\n\n...',
                  },
                },
              ],
            };
          }
          return { text: '聚合沉淀 Redis 核心机制专题文档', toolCalls: [] };
        },
      });

      // 默认 maxSteps 仅 2，但单次 compile 传入 maxSteps: 5 应顺利完成 4 步循环
      const agent = new WikiCompilerAgent(gateway, { maxSteps: 2 });
      const trace = new InMemoryTraceRecorder();
      const res = await agent.compile({
        cards: [
          {
            id: 'r1',
            category: 'knowledge',
            title: 'Redis 缓存穿透',
            summary: '布隆过滤器',
            contentMd: '内容1',
            tags: ['redis'],
            userNote: null,
            briefingDate: '2026-12-09',
          },
          {
            id: 'r2',
            category: 'knowledge',
            title: 'Redis 持久化',
            summary: 'RDB 与 AOF',
            contentMd: '内容2',
            tags: ['redis'],
            userNote: null,
            briefingDate: '2026-12-09',
          },
        ],
        backend,
        trace,
        maxSteps: 5,
        clusterContext: {
          clusterIndex: 1,
          totalClusters: 2,
          topicLabel: 'redis',
          sharedTags: ['redis'],
        },
      });

      expect(seenUserPrompt).toContain('第 1/2 组');
      expect(seenUserPrompt).toContain('共享标签：redis');
      expect(seenUserPrompt).toContain('聚合写入同一份体系化专题 Wiki 文档');
      expect(res.mutatedPaths).toEqual(['knowledge/redis-interview-core.md']);
      expect(res.stepsExecuted).toBe(4);
    });
  });

  describe('Phase 8 & 9: Dreaming Inspector & Preference Evolution', () => {
    it('scans wiki graph, enforces read-only tools during Dreaming, filters hallucinated paths, and builds safe maintenance cards', async () => {
      const backend = new InMemoryWikiBackend();
      const page1 = await backend.createPage(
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
        '## 穿透\n\n使用布隆过滤器。',
      );
      const page2 = await backend.createPage(
        'knowledge',
        'redis-avalanche',
        {
          id: 'redis-avalanche',
          title: 'Redis 缓存雪崩防护',
          summary: '随机 TTL 防雪崩。',
          category: 'knowledge',
          tags: ['redis', 'cache'],
          created_at: '2026-12-02',
          updated_at: '2026-12-09',
          sources: ['briefing-2026-12-09'],
        },
        '## 雪崩\n\nTTL 随机抖动。',
      );
      const careerPage = await backend.createPage(
        'career',
        'gateway-redis-limit',
        {
          id: 'gateway-redis-limit',
          title: '网关 Redis 限流压测优化',
          summary: '稳住 1.5 万 QPS。',
          category: 'career',
          tags: ['redis', 'gateway'],
          created_at: '2026-12-05',
          updated_at: '2026-12-10',
          sources: ['briefing-2026-12-10'],
        },
        '## 成果\n\n稳住 1.5 万 QPS。',
      );

      const digest = analyzeWikiGraph([page1, page2, careerPage]);
      expect(digest.candidateDuplicatePairs).toHaveLength(1);
      expect(digest.candidateDuplicatePairs[0]?.pathA).toBe(
        'knowledge/redis-cache.md',
      );
      expect(digest.candidateCrossLinkPairs.length).toBeGreaterThanOrEqual(2);
      expect(digest.orphanPaths).toHaveLength(3);

      let sawWriteForbidden = false;
      const gateway = new MockLlmGateway({
        onToolTurn: async (params, idx) => {
          if (idx === 0) {
            return {
              text: '',
              toolCalls: [
                {
                  toolCallId: 'r1',
                  toolName: 'read_page',
                  args: { path: 'knowledge/redis-cache.md' },
                },
                // 故意模拟模型越权尝试写文件，应被只读巡检硬拦下
                {
                  toolCallId: 'bad-write',
                  toolName: 'create_page',
                  args: { category: 'knowledge', slug: 'illegal' },
                },
              ],
            };
          }
          const lastMsg = JSON.stringify(
            params.messages[params.messages.length - 1],
          );
          if (lastMsg.includes('strictly read-only')) {
            sawWriteForbidden = true;
          }
          return {
            text: '已核实两篇 Redis 缓存词条高度重叠，且与网关限流实战页可补互链。',
            toolCalls: [],
          };
        },
        onStructured: async () => ({
          object: {
            summary: '发现 1 组重复词条与 1 组跨目录关联机会。',
            proposals: [
              {
                kind: 'merge_pages',
                title: '合并两篇 Redis 缓存异常处理词条',
                rationale: '两篇同属 Redis 缓存稳定性专题。',
                targetPaths: [
                  'knowledge/redis-cache.md',
                  'knowledge/redis-avalanche.md',
                ],
                primaryPath: 'knowledge/redis-cache.md',
                suggestedAction: '合并进 redis-cache.md 并将次页软重定向。',
                draftCardPayload: null,
              },
              {
                kind: 'add_cross_links',
                title: '幻觉路径提案应被过滤',
                rationale: '不存在的路径',
                targetPaths: [
                  'knowledge/redis-cache.md',
                  'knowledge/not-exist.md',
                ],
                primaryPath: null,
                suggestedAction: '应被过滤',
                draftCardPayload: null,
              },
              {
                kind: 'career_milestone',
                title: '12 月高并发稳定性阶段性亮点',
                rationale: '汇总近期 Redis 限流与缓存治理实战。',
                targetPaths: ['career/gateway-redis-limit.md'],
                primaryPath: null,
                suggestedAction: '生成简历亮点草稿卡。',
                draftCardPayload: {
                  category: 'career',
                  title: '高并发网关限流与缓存稳定性体系建设',
                  summary: '通过 Redis 滑动窗口与缓存治理稳住 1.5 万 QPS。',
                  contentMd: '## 阶段性成果\n\n压测稳住 1.5 万 QPS。',
                  tags: ['redis', 'milestone'],
                },
              },
            ],
          },
          usage: { inputTokens: 300, outputTokens: 180 },
        }),
      });

      const agent = new DreamingInspectorAgent(gateway);
      const trace = new InMemoryTraceRecorder();
      const res = await agent.inspect({
        pages: [page1, page2, careerPage],
        backend,
        briefingDate: '2026-12-13',
        trace,
      });

      expect(sawWriteForbidden).toBe(true);
      expect(res.proposals).toHaveLength(2);
      expect(res.proposals.map((p) => p.kind)).toEqual([
        'merge_pages',
        'career_milestone',
      ]);

      const maintenanceCards = buildDreamingMaintenanceCards(
        [
          {
            id: 'p1',
            userId: 'local',
            runId: 'r1',
            ...res.proposals[0]!,
            status: 'pending',
            appliedCommitHash: null,
            createdCardId: null,
            createdAt: '2026-12-13T10:00:00.000Z',
            updatedAt: '2026-12-13T10:00:00.000Z',
          },
        ],
        '2026-12-13',
      );
      expect(maintenanceCards).toHaveLength(1);
      expect(maintenanceCards[0]?.userNote).toContain('merged-redirect');
    });

    it('mines review feedback with contrastive grounding, strips hallucinated card IDs, and logs auto-learned triage interceptions', async () => {
      const sampleCards = [
        {
          id: 'c-d1',
          category: 'knowledge',
          title: 'tar 命令压缩解压参数速查',
          summary: 'tar -czvf 基础用法',
          tags: ['cli', 'linux'],
          reviewStatus: 'discarded' as const,
          userNote: null,
          createdAt: '2026-12-10T10:00:00.000Z',
        },
        {
          id: 'c-d2',
          category: 'knowledge',
          title: 'find 命令按时间筛选文件参数',
          summary: 'find -mtime 用法',
          tags: ['cli', 'shell'],
          reviewStatus: 'discarded' as const,
          userNote: null,
          createdAt: '2026-12-11T10:00:00.000Z',
        },
        {
          id: 'c-k1',
          category: 'career',
          title: 'Redis 集群分片扩容实践',
          summary: '在线无感迁槽',
          tags: ['redis'],
          reviewStatus: 'compiled' as const,
          userNote: null,
          createdAt: '2026-12-12T10:00:00.000Z',
        },
      ];

      const stats = summarizeReviewFeedback(sampleCards);
      expect(stats.discardedCount).toBe(2);
      expect(stats.compiledCount).toBe(1);
      expect(stats.topDiscardedTags[0]?.tag).toBe('cli');

      const evoGateway = new MockLlmGateway({
        onStructured: async () => ({
          object: {
            summary: '识别到用户反复丢弃基础命令行参数速查卡片。',
            candidates: [
              {
                kind: 'excluded_topic',
                value: '基础 Linux/Shell 命令行参数速查',
                confidence: 'high',
                rationale: '连续丢弃 tar/find 参数速查卡片，且保留卡片均为架构实战。',
                evidenceCardIds: ['c-d1', 'c-d2', 'hallucinated-id'],
                evidenceReasons: {
                  'c-d1': '纯命令参数速查被丢弃',
                  'c-d2': '纯命令参数速查被丢弃',
                },
              },
              {
                kind: 'excluded_topic',
                value: '无真实证据支撑的编造规则',
                confidence: 'low',
                rationale: '应被过滤',
                evidenceCardIds: ['non-existent-card'],
                evidenceReasons: {},
              },
            ],
          },
          usage: { inputTokens: 250, outputTokens: 120 },
        }),
      });

      const evoTrace = new InMemoryTraceRecorder();
      const evoRes = await runPreferenceEvolutionAnalysis({
        cards: sampleCards,
        briefingStyle: {
          detailLevel: 'balanced',
          tone: 'pragmatic',
          customRules: [],
          excludedTopics: [],
        },
        existingLearnedRules: [],
        gateway: evoGateway,
        trace: evoTrace,
      });

      expect(evoRes.candidates).toHaveLength(1);
      expect(evoRes.candidates[0]?.evidence.map((e) => e.cardId)).toEqual([
        'c-d1',
        'c-d2',
      ]);

      // 验证自进化排除规则注入 Triage Prompt 并在命中时记录 distill.triage.auto_intercepted 透明审计步骤
      const triageGateway = new MockLlmGateway({
        onStructured: async (params) => {
          expect(params.system).toContain('[AI 自进化排除] 基础 Linux/Shell 命令行参数速查');
          return {
            object: {
              hasValue: false,
              discardReason: '命中排除主题：基础 Linux/Shell 命令行参数速查',
              matchedAutoExcludedRule: '基础 Linux/Shell 命令行参数速查',
              valuableHighlights: [],
              updatedRollingSummary: '仅查询 tar 命令参数',
            },
            usage: { inputTokens: 90, outputTokens: 35 },
          };
        },
      });

      const pipeline = new DistillationPipeline(triageGateway);
      const distillTrace = new InMemoryTraceRecorder();
      const distillRes = await pipeline.run({
        briefingDate: '2026-12-13',
        segments: [
          {
            id: 'seg-cli',
            source: 'codex',
            externalSessionId: 's-cli',
            seq: 0,
            projectName: null,
            capturedAt: '2026-12-13T08:00:00.000Z',
            messages: [{ role: 'user', content: 'tar 怎么排除 node_modules 压缩？' }],
          },
        ],
        autoLearnedExcludedTopics: ['基础 Linux/Shell 命令行参数速查'],
        trace: distillTrace,
      });

      expect(distillRes.cards).toHaveLength(0);
      const interceptedStep = distillTrace
        .getSteps()
        .find((s) => s.stepName === 'distill.triage.auto_intercepted');
      expect(interceptedStep).toBeTruthy();
      expect(interceptedStep?.outputSummary).toContain(
        '[自进化规则拦截: 基础 Linux/Shell 命令行参数速查]',
      );
    });
  });
});
