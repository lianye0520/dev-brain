/**
 * @devbrain/shared 契约单元测试。
 * 重点验证合法输入解析、默认值填充以及各安全/状态机边界护栏是否按预期拦截非法数据。
 */
import { describe, expect, it } from 'vitest';
import {
  AgentProbeResponseSchema,
  AgentRunSchema,
  AppSettingsSchema,
  applyStyleTuningProposals,
  BriefingStyleConfigSchema,
  CardCategorySchema,
  CardRewriteRequestSchema,
  ClipIngestRequestSchema,
  ClipJobRecordSchema,
  CollectorHeartbeatSchema,
  createWikiPathSchema,
  DEFAULT_BRIEFING_STYLE,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  DailyBriefingSchema,
  DreamingProposalSchema,
  LearnedPreferenceRuleSchema,
  ManualIngestRequestSchema,
  NormalizedSessionSegmentSchema,
  UpdateDraftCardRequestSchema,
  WikiFrontmatterSchema,
  WikiPathSchema,
  WikiSlugSchema,
} from '../../index.js';

describe('@devbrain/shared schemas', () => {
  describe('NormalizedSessionSegmentSchema', () => {
    it('accepts a valid normalized session segment', () => {
      const parsed = NormalizedSessionSegmentSchema.parse({
        source: 'codex',
        externalSessionId: 'sess-001',
        seq: 0,
        contentHash: 'sha256:abc123',
        projectName: 'dev-brain',
        capturedAt: '2026-12-03T12:00:00.000Z',
        messages: [
          {
            role: 'user',
            content: 'How should we handle idempotent ingestion?',
            timestamp: '2026-12-03T11:59:00.000Z',
          },
          {
            role: 'assistant',
            content: 'Use a composite unique key on source, session id, and hash.',
          },
        ],
        redactionMeta: {
          totalHits: 1,
          ruleCounts: { api_key: 1 },
        },
      });

      expect(parsed.source).toBe('codex');
      expect(parsed.messages).toHaveLength(2);
    });

    it('rejects empty messages and invalid source', () => {
      // 空消息列表和未支持的 source 来源都应被拦截
      const emptyMessages = NormalizedSessionSegmentSchema.safeParse({
        source: 'gemini',
        externalSessionId: 'sess-002',
        seq: 1,
        contentHash: 'hash',
        capturedAt: '2026-12-03T12:00:00.000Z',
        messages: [],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      });
      expect(emptyMessages.success).toBe(false);

      const invalidSource = NormalizedSessionSegmentSchema.safeParse({
        source: 'cursor',
        externalSessionId: 'sess-002',
        seq: 1,
        contentHash: 'hash',
        capturedAt: '2026-12-03T12:00:00.000Z',
        messages: [{ role: 'user', content: 'hi' }],
        redactionMeta: { totalHits: 0, ruleCounts: {} },
      });
      expect(invalidSource.success).toBe(false);
    });
  });

  describe('ManualIngestRequestSchema', () => {
    it('accepts url-only and text-only payloads', () => {
      const urlOnly = ManualIngestRequestSchema.parse({
        url: 'https://example.com/article',
      });
      expect(urlOnly.tags).toEqual([]);

      const textOnly = ManualIngestRequestSchema.parse({
        text: 'Redis distributed lock notes',
        tags: ['redis', 'distributed'],
      });
      expect(textOnly.tags).toEqual(['redis', 'distributed']);
    });

    it('rejects missing both url and text, and non-http(s) URLs', () => {
      // 防止空提交以及 javascript:/ftp: 等非 HTTP 协议注入
      expect(ManualIngestRequestSchema.safeParse({}).success).toBe(false);
      expect(
        ManualIngestRequestSchema.safeParse({ url: 'javascript:alert(1)' }).success,
      ).toBe(false);
      expect(
        ManualIngestRequestSchema.safeParse({ url: 'ftp://files.example.com/a.txt' })
          .success,
      ).toBe(false);
    });
  });

  describe('DailyBriefingSchema & UpdateDraftCardRequestSchema', () => {
    it('validates YYYY-MM-DD briefingDate', () => {
      const ok = DailyBriefingSchema.safeParse({
        id: 'brief-1',
        userId: 'local',
        briefingDate: '2026-12-03',
        status: 'ready_for_review',
        overview: 'Summary of the day',
        notifiedAt: null,
        createdAt: '2026-12-03T10:30:00.000Z',
        updatedAt: '2026-12-03T10:30:00.000Z',
      });
      expect(ok.success).toBe(true);

      const badDate = DailyBriefingSchema.safeParse({
        id: 'brief-1',
        userId: 'local',
        briefingDate: '2026/12/03',
        status: 'ready_for_review',
        overview: null,
        notifiedAt: null,
        createdAt: '2026-12-03T10:30:00.000Z',
        updatedAt: '2026-12-03T10:30:00.000Z',
      });
      expect(badDate.success).toBe(false);
    });

    it('rejects compiled reviewStatus in UpdateDraftCardRequestSchema', () => {
      // 前端接口不允许直接把卡片改为 compiled，必须走后端编译流水线
      expect(
        UpdateDraftCardRequestSchema.safeParse({ reviewStatus: 'approved' }).success,
      ).toBe(true);
      expect(
        UpdateDraftCardRequestSchema.safeParse({ reviewStatus: 'compiled' }).success,
      ).toBe(false);
    });
  });

  describe('Wiki schemas', () => {
    it('accepts valid slugs and paths and rejects unsafe or reserved ones', () => {
      expect(WikiSlugSchema.safeParse('redis-lock').success).toBe(true);
      expect(WikiSlugSchema.safeParse('Redis Lock').success).toBe(false);
      expect(WikiSlugSchema.safeParse('redis_lock').success).toBe(false);

      expect(WikiPathSchema.safeParse('career/redis-lock.md').success).toBe(true);
      expect(WikiPathSchema.safeParse('knowledge/nodejs-event-loop.md').success).toBe(
        true,
      );
      expect(
        WikiPathSchema.safeParse('troubleshooting/redis-timeout.md').success,
      ).toBe(true);

      // 拦截目录穿越、保留系统文件、系统保留目录名与非法板块路径
      expect(WikiPathSchema.safeParse('../etc/passwd').success).toBe(false);
      expect(WikiPathSchema.safeParse('index.md').success).toBe(false);
      expect(WikiPathSchema.safeParse('log.md').success).toBe(false);
      expect(WikiPathSchema.safeParse('git/a.md').success).toBe(false);
      expect(WikiPathSchema.safeParse('index/a.md').success).toBe(false);
      expect(WikiPathSchema.safeParse('all/a.md').success).toBe(false);
      expect(WikiPathSchema.safeParse('career/Redis Lock.md').success).toBe(false);
      expect(CardCategorySchema.safeParse('git').success).toBe(false);
      expect(CardCategorySchema.safeParse('troubleshooting').success).toBe(true);

      // 运行时白名单只放行配置内的大目录
      const scopedWikiPath = createWikiPathSchema(['career', 'knowledge']);
      expect(scopedWikiPath.safeParse('career/redis-lock.md').success).toBe(true);
      expect(scopedWikiPath.safeParse('other/redis-lock.md').success).toBe(false);
    });

    it('requires summary and valid dates in WikiFrontmatterSchema', () => {
      const valid = WikiFrontmatterSchema.safeParse({
        id: 'redis-lock',
        title: 'Distributed Redis Lock Tradeoffs',
        summary: 'Compares SET NX EX with Redlock for single-region services.',
        category: 'knowledge',
        tags: ['redis'],
        created_at: '2026-12-03',
        updated_at: '2026-12-03',
        sources: ['briefing-2026-12-03'],
      });
      expect(valid.success).toBe(true);

      // summary 是重建 index.md 的必填摘要字段
      const missingSummary = WikiFrontmatterSchema.safeParse({
        id: 'redis-lock',
        title: 'Distributed Redis Lock Tradeoffs',
        category: 'knowledge',
        tags: ['redis'],
        created_at: '2026-12-03',
        updated_at: '2026-12-03',
        sources: [],
      });
      expect(missingSummary.success).toBe(false);

      const invalidDate = WikiFrontmatterSchema.safeParse({
        id: 'redis-lock',
        title: 'Distributed Redis Lock Tradeoffs',
        summary: 'Summary',
        category: 'knowledge',
        tags: [],
        created_at: '12-03-2026',
        updated_at: '2026-12-03',
        sources: [],
      });
      expect(invalidDate.success).toBe(false);
    });
  });

  describe('AgentRunSchema & AppSettingsSchema', () => {
    it('validates AgentRunSchema and populates AppSettingsSchema defaults', () => {
      const run = AgentRunSchema.parse({
        id: 'run-1',
        userId: 'local',
        runType: 'distill',
        targetId: '2026-12-03',
        status: 'succeeded',
        modelSummary: 'gpt-4o-mini / gpt-4o',
        totalInputTokens: 1200,
        totalOutputTokens: 350,
        durationMs: 2400,
        errorMessage: null,
        createdAt: '2026-12-03T10:30:00.000Z',
        finishedAt: '2026-12-03T10:30:02.400Z',
      });
      expect(run.runType).toBe('distill');

      // 验证缺省配置会自动填充 18:30 蒸馏、22:00 推送等默认值
      const settings = AppSettingsSchema.parse({
        schedule: {},
        notifier: {},
        gitRemote: {},
      });
      expect(settings.schedule).toEqual({
        distillCron: '30 18 * * *',
        reminderCron: '0 22 * * *',
        timezone: 'Asia/Shanghai',
        dreamingEnabled: false,
        dreamingCron: '0 21 * * 0',
      });
      expect(settings.notifier).toEqual({
        type: 'none',
        enabled: false,
      });
      expect(settings.gitRemote).toEqual({
        enabled: false,
        branch: 'main',
        autoPush: false,
      });
      expect(settings.categories).toEqual(DEFAULT_KNOWLEDGE_CATEGORIES);
      expect(settings.briefingStyle).toEqual(DEFAULT_BRIEFING_STYLE);
    });
  });

  describe('BriefingStyle & StyleTuningProposal', () => {
    it('populates defaults and applies all proposal kinds idempotently while ignoring unknown categories', () => {
      const style = BriefingStyleConfigSchema.parse({});
      expect(style).toEqual(DEFAULT_BRIEFING_STYLE);

      const req = CardRewriteRequestSchema.parse({
        instruction: '压成 3 条要点',
      });
      expect(req.includeStyleProposals).toBe(true);

      const baseSettings = AppSettingsSchema.parse({
        schedule: {},
        notifier: {},
        gitRemote: {},
        briefingStyle: {
          detailLevel: 'balanced',
          tone: 'pragmatic',
          customRules: ['保留关键数字指标'],
        },
      });

      const merged = applyStyleTuningProposals(baseSettings, [
        {
          kind: 'set_detail_level',
          detailLevel: 'concise',
          reason: '用户嫌长',
        },
        {
          kind: 'set_tone',
          tone: 'resume',
          reason: '偏简历视角',
        },
        {
          kind: 'add_custom_rule',
          rule: '保留关键数字指标',
          reason: '重复规则应去重',
        },
        {
          kind: 'add_custom_rule',
          rule: '每条要点不超过两行',
          reason: '新规则',
        },
        {
          kind: 'update_category_description',
          categorySlug: 'career',
          newDescription: '重点沉淀量化工程成果与架构权衡',
          reason: '强化履历边界',
        },
        {
          kind: 'update_category_template',
          categorySlug: 'knowledge',
          newTemplateHint: '## 核心原理\n\n## 避坑指南',
          reason: '简化模板',
        },
        {
          kind: 'update_category_description',
          categorySlug: 'non-existent',
          newDescription: '不应生效的未知目录',
          reason: '测试安全过滤',
        },
      ]);

      expect(merged.briefingStyle).toEqual({
        detailLevel: 'concise',
        tone: 'resume',
        customRules: ['保留关键数字指标', '每条要点不超过两行'],
        excludedTopics: [],
      });

      const withExcluded = BriefingStyleConfigSchema.parse({
        excludedTopics: ['学校大论文模型与实验', '论文盲审'],
      });
      expect(withExcluded.excludedTopics).toEqual([
        '学校大论文模型与实验',
        '论文盲审',
      ]);
      expect(
        merged.categories.find((c) => c.slug === 'career')?.description,
      ).toBe('重点沉淀量化工程成果与架构权衡');
      expect(
        merged.categories.find((c) => c.slug === 'knowledge')?.templateHint,
      ).toBe('## 核心原理\n\n## 避坑指南');
      expect(
        merged.categories.some((c) => c.slug === 'non-existent'),
      ).toBe(false);
    });
  });

  describe('AgentProbe schemas', () => {
    it('supports backward-compatible CollectorHeartbeatSchema and validates AgentProbeResponseSchema', () => {
      // 旧版采集器心跳不含 adapterProbes，必须仍可通过校验
      const legacyHeartbeat = CollectorHeartbeatSchema.parse({
        collectorVersion: '0.1.0',
        hostname: 'macbook-local',
        activeAdapters: ['codex', 'gemini'],
        queuedCount: 0,
      });
      expect(legacyHeartbeat.adapterProbes).toBeUndefined();

      const modernHeartbeat = CollectorHeartbeatSchema.parse({
        collectorVersion: '0.1.0',
        hostname: 'macbook-local',
        activeAdapters: ['codex', 'gemini', 'trae', 'workbuddy'],
        queuedCount: 1,
        adapterProbes: [
          {
            source: 'trae',
            detected: true,
            watchPaths: ['~/.trae-cn/memory/projects'],
            matchedPaths: ['~/.trae-cn/memory/projects'],
            sessionFileCount: 5,
            latestFileAt: '2026-12-08T09:00:00.000Z',
          },
        ],
      });
      expect(modernHeartbeat.adapterProbes).toHaveLength(1);

      const probeResp = AgentProbeResponseSchema.parse({
        probedAt: '2026-12-08T09:30:00.000Z',
        probeOrigin: 'collector',
        collectorOnline: true,
        collector: {
          lastHeartbeatAt: '2026-12-08T09:29:50.000Z',
          lastSyncAt: '2026-12-08T09:29:50.000Z',
          hostname: 'macbook-local',
          collectorVersion: '0.1.0',
          activeAdapters: ['trae'],
          queuedCount: 0,
        },
        agents: [
          {
            source: 'trae',
            label: 'Trae CN',
            status: 'connected',
            adapterEnabled: true,
            detectedOnHost: true,
            sessionFileCount: 5,
            latestFileAt: '2026-12-08T09:00:00.000Z',
            paths: ['~/.trae-cn/memory/projects'],
            pendingSegments: 2,
            doneSegments: 8,
            lastIngestedAt: '2026-12-08T09:10:00.000Z',
          },
        ],
      });
      expect(probeResp.agents[0]?.status).toBe('connected');
    });
  });

  describe('ClipIngest schemas (Phase 6G)', () => {
    it('validates clip ingest payload, defaults, and rejects invalid URLs or empty text', () => {
      const parsed = ClipIngestRequestSchema.parse({
        text: 'Q: 什么是 Redis 缓存击穿？\nA: 热点 key 过期瞬间大量请求穿透到 DB。',
        url: 'https://example.feishu.cn/docx/abc123',
        pageTitle: '后端八股整理',
      });
      expect(parsed.autoApprove).toBe(false);
      expect(parsed.wait).toBe(false);
      expect(parsed.hintTags).toEqual([]);

      expect(ClipIngestRequestSchema.safeParse({ text: '   ' }).success).toBe(
        false,
      );
      expect(
        ClipIngestRequestSchema.safeParse({
          text: 'valid content',
          url: 'javascript:alert(1)',
        }).success,
      ).toBe(false);

      const job = ClipJobRecordSchema.parse({
        jobId: 'clip-1',
        status: 'succeeded',
        briefingDate: '2026-12-09',
        pageTitle: '后端八股整理',
        url: 'https://example.feishu.cn/docx/abc123',
        snippet: 'Q: 什么是 Redis 缓存击穿？',
        autoApprove: true,
        cardId: 'card-1',
        cardTitle: 'Redis 缓存击穿原理与互斥锁防护',
        category: 'knowledge',
        errorMessage: null,
        createdAt: '2026-12-09T10:00:00.000Z',
        finishedAt: '2026-12-09T10:00:02.000Z',
      });
      expect(job.status).toBe('succeeded');
    });
  });

  describe('Phase 8 & 9 Dreaming & Preference Evolution schemas', () => {
    it('validates DreamingProposalSchema and requires non-empty evidence on LearnedPreferenceRuleSchema', () => {
      const proposal = DreamingProposalSchema.parse({
        id: 'prop-1',
        userId: 'local',
        runId: 'run-dream-1',
        kind: 'merge_pages',
        status: 'pending',
        title: '合并两篇重复 Redis 缓存词条',
        rationale: '两篇文章均聚焦 Redis 缓存穿透与击穿，标签高度重叠。',
        targetPaths: ['knowledge/redis-cache.md', 'knowledge/redis-penetration.md'],
        primaryPath: 'knowledge/redis-cache.md',
        suggestedAction: '合并进 knowledge/redis-cache.md 并将旧页设为合并重定向。',
        draftCardPayload: null,
        appliedCommitHash: null,
        createdCardId: null,
        createdAt: '2026-12-13T10:00:00.000Z',
        updatedAt: '2026-12-13T10:00:00.000Z',
      });
      expect(proposal.kind).toBe('merge_pages');

      const validRule = LearnedPreferenceRuleSchema.parse({
        id: 'rule-1',
        userId: 'local',
        evolutionRunId: 'run-evo-1',
        kind: 'excluded_topic',
        value: '日常命令行参数速查',
        enabled: true,
        confidence: 'high',
        rationale: '近 14 天内 3 张纯命令参数卡片均被丢弃。',
        evidence: [
          {
            cardId: 'card-1',
            cardTitle: 'tar 与 find 命令参数整理',
            category: 'knowledge',
            reviewStatus: 'discarded',
            reason: '纯工具语法速查被丢弃',
          },
        ],
        createdAt: '2026-12-13T10:00:00.000Z',
        updatedAt: '2026-12-13T10:00:00.000Z',
      });
      expect(validRule.origin).toBe('auto_learned');

      // 护栏：禁止没有证据卡片支撑的自进化规则
      const noEvidence = LearnedPreferenceRuleSchema.safeParse({
        ...validRule,
        evidence: [],
      });
      expect(noEvidence.success).toBe(false);
    });
  });
});
