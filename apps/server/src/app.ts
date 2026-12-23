/**
 * Hono HTTP 应用装配模块（createApp）。
 * 统一挂载全局错误处理、采集器/Web 鉴权中间件以及 Phase 1 全部 REST API：
 * - /api/health：健康检查
 * - /api/ingest/* & /api/collector/*：采集器幂等上报、心跳与手动投喂
 * - /api/wiki/*：Wiki 浏览、关键词检索、Commit Diff 查看与一键安全回滚
 * - /api/settings：系统调度、通知渠道与 Git 远端备份配置
 */
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z, ZodError } from 'zod';
import {
  loadLlmConfig,
  VercelAiLlmGateway,
  type LlmGateway,
} from '@devbrain/ai-core';
import {
  type AdapterProbeSnapshot,
  AdoptEvolutionRulesRequestSchema,
  AgentRunStatusSchema,
  AgentRunTypeSchema,
  ApplyDreamingProposalsRequestSchema,
  AppSettingsSchema,
  CardCategorySchema,
  CardRewriteRequestSchema,
  ClipIngestRequestSchema,
  CollectorHeartbeatSchema,
  DateStringSchema,
  DreamingProposalStatusSchema,
  IngestSegmentsRequestSchema,
  ManualIngestRequestSchema,
  NotifierConfigSchema,
  SessionSourceSchema,
  SubmitReviewRequestSchema,
  ToggleLearnedRuleRequestSchema,
  UpdateDraftCardRequestSchema,
  type RevertResult,
} from '@devbrain/shared';
import type { ServerConfig } from './config.js';
import type { ServerRepository } from './db/repositories.js';
import { BadRequestError, HttpError } from './errors.js';
import { createTokenAuthMiddleware } from './middleware/auth.js';
import { dispatchNotification } from './notifiers/notifiers.js';
import {
  formatDateInTimezone,
  validateScheduleConfig,
  type DevBrainScheduler,
} from './scheduler/scheduler.js';
import { probeAgentConnections } from './services/agent-probe.js';
import {
  ingestManualInput,
  ManualIngestFetchError,
} from './services/manual-ingest.js';
import { AgentOrchestrator } from './services/orchestrator.js';
import type { WikiStore } from './wiki/wiki-store.js';

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function getStaticMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
}

function getStaticCacheControl(relPath: string): string {
  if (relPath.startsWith('assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  return 'no-cache';
}

const GenerateBriefingBodySchema = z.object({
  date: DateStringSchema.optional(),
  // 可选来源过滤，便于按 CLI 工具定向验证或重跑（如 ["trae", "workbuddy"]）
  sources: z.array(SessionSourceSchema).min(1).optional(),
});

const TestNotifyBodySchema = z.object({
  notifier: NotifierConfigSchema.optional(),
});

/** createApp 依赖注入参数，便于单元测试直接传入临时库、Mock LLM 网关与 Mock fetch */
export interface AppDeps {
  config: ServerConfig;
  repo: ServerRepository;
  wikiStore: WikiStore;
  llmGateway?: LlmGateway;
  orchestrator?: AgentOrchestrator;
  scheduler?: DevBrainScheduler;
  fetcher?: typeof fetch;
  /** 可选覆盖本机 Agent 目录探测实现，供集成测试构造确定性场景 */
  probeLocalAgents?: () => Promise<AdapterProbeSnapshot[]>;
}

/**
 * 构建并返回配置完整的 Hono 实例（不直接绑定端口，方便 app.request 集成测试复用）。
 */
export function createApp(deps: AppDeps): Hono {
  const { config, repo, wikiStore, fetcher, scheduler } = deps;
  const gateway = deps.llmGateway ?? new VercelAiLlmGateway(loadLlmConfig());
  const orchestrator =
    deps.orchestrator ?? new AgentOrchestrator(repo, wikiStore, gateway);

  const app = new Hono();
  const userId = config.defaultUserId;
  // 装配应用时立即同步数据库里的自定义大目录配置到 WikiStore，保证路由白名单一致
  wikiStore.setCategories(repo.getSettings(userId).categories);

  // 允许跨源 PWA 客户端（如手机独立访问或自定义 SERVER_URL）请求 /api/*
  app.use(
    '/api/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-DevBrain-Token'],
    }),
  );

  const apiAuth = createTokenAuthMiddleware(config.apiToken);
  const webAuth = createTokenAuthMiddleware(config.webAccessToken);

  // 统一异常处理：把 Zod 校验错误映射为 400，URL 提取失败映射为 422，业务异常按其状态码返回
  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json(
        { error: 'Validation failed', issues: err.issues },
        400,
      );
    }
    if (err instanceof ManualIngestFetchError) {
      return c.json({ error: err.message }, 422);
    }
    if (err instanceof HttpError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    return c.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  });

  /** 公开健康检查端点，用于容器探活、本机连通性确认以及暴露当前定时调度器运行状态 */
  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'devbrain-server',
      time: new Date().toISOString(),
      ...(scheduler ? { scheduler: scheduler.getStatus() } : {}),
    });
  });

  /** 采集器增量会话段幂等上报接口（使用 API_TOKEN 鉴权） */
  app.post('/api/ingest/segments', apiAuth, async (c) => {
    const body = await c.req.json();
    const parsed = IngestSegmentsRequestSchema.parse(body);
    const result = repo.ingestSegments(userId, parsed.segments);

    if (result.accepted > 0) {
      repo.touchCollectorSync(userId, new Date().toISOString());
    }

    return c.json(result);
  });

  /** 采集器在线心跳上报接口（使用 API_TOKEN 鉴权） */
  app.post('/api/collector/heartbeat', apiAuth, async (c) => {
    const body = await c.req.json();
    const parsed = CollectorHeartbeatSchema.parse(body);
    const status = repo.saveCollectorHeartbeat(userId, parsed);

    return c.json({ ok: true, status });
  });

  /** 实时探测本机 Coding Agent（Codex / Gemini / Trae CN / WorkBuddy）连接与日志接入状态 */
  app.get('/api/agents/probe', webAuth, async (c) => {
    const collector = repo.getCollectorStatus(userId);
    const segmentStats = repo.getSegmentStatsBySource(userId);
    const result = await probeAgentConnections({
      collector,
      segmentStats,
      localProbe: deps.probeLocalAgents,
    });
    return c.json(result);
  });

  /** Web 端手动投喂文章链接或学习笔记片段接口（使用 WEB_ACCESS_TOKEN 鉴权） */
  app.post('/api/ingest/manual', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = ManualIngestRequestSchema.parse(body);
    const result = await ingestManualInput({
      userId,
      input: parsed,
      repo,
      fetcher,
    });

    return c.json(result);
  });

  /**
   * 浏览器划词快车道收录接口（Phase 6G，使用 WEB_ACCESS_TOKEN 鉴权）：
   * 跳过聊天降噪（Triage），默认异步 202 返回任务 ID，在后台直接结构化为 1 张草稿卡片落入当日简报。
   */
  app.post('/api/ingest/clip', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = ClipIngestRequestSchema.parse(body);
    const result = await orchestrator.submitWebClip(userId, parsed);
    const statusCode =
      parsed.wait || result.deduplicated || result.status === 'succeeded'
        ? 200
        : 202;
    return c.json(result, statusCode);
  });

  /** 查询近期浏览器划词快车道任务状态（供插件 Popup 与 Web 端查看实时成卡进度） */
  app.get('/api/ingest/clips', webAuth, (c) => {
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : 20;
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(100, Math.max(1, Math.trunc(parsedLimit)))
      : 20;
    const jobs = orchestrator.listClipJobs(userId, limit);
    return c.json({ jobs });
  });

  /** 查询单个浏览器划词快车道任务详情 */
  app.get('/api/ingest/clips/:jobId', webAuth, (c) => {
    const jobId = c.req.param('jobId');
    const job = orchestrator.getClipJob(userId, jobId);
    if (!job) {
      return c.json({ error: `Clip job not found: ${jobId}` }, 404);
    }
    return c.json({ job });
  });

  /** 列出 Wiki 词条或按关键词检索（支持 ?category=career|knowledge 与 ?q=关键词） */
  app.get('/api/wiki/pages', webAuth, async (c) => {
    const rawCategory = c.req.query('category');
    const query = c.req.query('q')?.trim();
    const category = rawCategory
      ? CardCategorySchema.parse(rawCategory)
      : undefined;

    if (query) {
      const hits = await wikiStore.searchWiki(query);
      const filtered = category
        ? hits.filter((h) => h.category === category)
        : hits;
      return c.json({ mode: 'search', hits: filtered });
    }

    const pages = await wikiStore.listPages(category);
    return c.json({ mode: 'list', pages });
  });

  /** 读取单篇 Wiki 词条全文（受 WikiPathSchema 路径白名单保护） */
  app.get('/api/wiki/page', webAuth, async (c) => {
    const pagePath = c.req.query('path') ?? '';
    const page = await wikiStore.readPage(pagePath);
    if (!page) {
      return c.json({ error: 'Wiki page not found' }, 404);
    }
    return c.json({ page });
  });

  /** 读取确定性生成的全库索引 index.md */
  app.get('/api/wiki/index', webAuth, async (c) => {
    const content = await wikiStore.readIndex();
    return c.json({ content });
  });

  /** 读取确定性生成的变更流水 log.md */
  app.get('/api/wiki/log', webAuth, async (c) => {
    const content = await wikiStore.readLog();
    return c.json({ content });
  });

  /** 列出 Wiki 编译 Git 提交记录（支持可选 ?limit=&offset= 分页） */
  app.get('/api/wiki/commits', webAuth, (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    if (rawLimit !== undefined || rawOffset !== undefined) {
      const parsedLimit = rawLimit ? Number(rawLimit) : 20;
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(100, Math.max(1, Math.trunc(parsedLimit)))
        : 20;
      const parsedOffset = rawOffset ? Number(rawOffset) : 0;
      const offset = Number.isFinite(parsedOffset)
        ? Math.max(0, Math.trunc(parsedOffset))
        : 0;
      const rows = repo.listWikiCommits(userId, { limit: limit + 1, offset });
      const hasMore = rows.length > limit;
      return c.json({ commits: rows.slice(0, limit), hasMore });
    }
    const commits = repo.listWikiCommits(userId);
    return c.json({ commits, hasMore: false });
  });

  /** 查看某次 Wiki 编译提交的逐文件 Git Diff */
  app.get('/api/wiki/commits/:hash/diff', webAuth, async (c) => {
    const hash = c.req.param('hash');
    const record = repo.getWikiCommitByHash(userId, hash);
    if (!record) {
      return c.json({ error: 'Wiki commit not found' }, 404);
    }

    const diff = await wikiStore.getCommitDiff(hash);
    return c.json(diff);
  });

  /**
   * 一键回滚指定的 Wiki 编译提交：
   * - 若已回滚或记录不存在返回 409 / 404；
   * - 执行 Git 回滚后若无正文冲突，同步重置对应 draft_cards 为 pending 并保留备注；
   * - 若配置了自动同步私有远端，则在后台异步触发 git push（不阻塞接口响应）。
   */
  app.post('/api/wiki/commits/:hash/revert', webAuth, async (c) => {
    const hash = c.req.param('hash');
    const record = repo.getWikiCommitByHash(userId, hash);
    if (!record) {
      return c.json({ error: 'Wiki commit not found' }, 404);
    }
    if (record.revertedByHash) {
      return c.json(
        {
          error: 'Commit has already been reverted',
          revertedByHash: record.revertedByHash,
        },
        409,
      );
    }

    const existingCommits = repo.listWikiCommits(userId);
    const revertOutcome = await wikiStore.revertCommit(hash, existingCommits);

    if (!revertOutcome.reverted || !revertOutcome.revertCommitHash) {
      const conflictResult: RevertResult = {
        reverted: false,
        resetCardIds: [],
        conflictFiles: revertOutcome.conflictFiles ?? [],
        message: revertOutcome.message ?? 'Revert conflicted',
      };
      return c.json(conflictResult, 409);
    }

    const resetCardIds = repo.markWikiCommitRevertedAndResetCards(
      userId,
      hash,
      revertOutcome.revertCommitHash,
    );

    const settings = repo.getSettings(userId);
    if (settings.gitRemote.enabled && settings.gitRemote.autoPush) {
      void wikiStore.pushToRemote(settings.gitRemote);
    }

    const successResult: RevertResult = {
      reverted: true,
      revertCommitHash: revertOutcome.revertCommitHash,
      resetCardIds,
    };
    return c.json(successResult);
  });

  /** 读取当前系统设置（含只读采集器心跳状态） */
  app.get('/api/settings', webAuth, (c) => {
    return c.json(repo.getSettings(userId));
  });

  /**
   * 更新系统设置（定时策略、兜底推送、Git 远端备份及知识大目录配置）。
   * 护栏：
   * 1. 保存前校验 Cron 表达式与时区；
   * 2. 校验大目录 slug 无重复、至少保留 1 个未归档活跃目录；
   * 3. 拦截硬删除已被草稿卡片或 Wiki 词条引用的目录（引导改用 archived=true 停用）。
   */
  app.put('/api/settings', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = AppSettingsSchema.parse(body);
    validateScheduleConfig(parsed.schedule);

    const slugSet = new Set<string>();
    for (const cat of parsed.categories) {
      if (slugSet.has(cat.slug)) {
        throw new BadRequestError(`Duplicate category slug: "${cat.slug}"`);
      }
      slugSet.add(cat.slug);
    }

    if (!parsed.categories.some((c) => !c.archived)) {
      throw new BadRequestError(
        'At least one active (non-archived) knowledge category is required',
      );
    }

    const previous = repo.getSettings(userId);
    for (const prevCat of previous.categories) {
      if (!slugSet.has(prevCat.slug)) {
        const cardCount = repo.countDraftCardsByCategory(userId, prevCat.slug);
        const pageCount = (await wikiStore.listPages(prevCat.slug)).length;
        if (cardCount > 0 || pageCount > 0) {
          throw new BadRequestError(
            `Cannot delete category "${prevCat.slug}" because it still has ${cardCount} draft card(s) and ${pageCount} Wiki page(s); archive it instead.`,
          );
        }
      }
    }

    const updated = repo.updateSettings(userId, parsed);
    wikiStore.setCategories(updated.categories);
    await wikiStore.ensureCategoryDirs();
    scheduler?.reload(updated.schedule);
    return c.json(updated);
  });

  /** 发送一次即时测试通知（支持传入未保存的表单 notifier 预览配置，默认读取已保存配置） */
  app.post('/api/settings/test-notify', webAuth, async (c) => {
    const rawText = await c.req.text();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    const parsed = TestNotifyBodySchema.parse(body);
    const notifier = parsed.notifier ?? repo.getSettings(userId).notifier;
    const base = notifier.publicBaseUrl?.trim().replace(/\/+$/, '');
    const linkUrl = base ? `${base}/` : undefined;

    const result = await dispatchNotification(
      notifier,
      {
        event: 'test',
        title: 'DevBrain 推送测试',
        body: '如果你收到这条消息，说明晚间未审阅兜底推送通道已连通。',
        linkUrl,
      },
      fetcher,
    );

    return c.json({
      ok: true,
      channel: result.channel,
      sentAt: result.sentAt,
    });
  });

  /**
   * 触发每日简报蒸馏（按滚动水位线拉取未蒸馏段，生成并追加草稿卡片，成功后清空 raw_payload）。
   */
  app.post('/api/briefings/generate', webAuth, async (c) => {
    const rawText = await c.req.text();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    const parsed = GenerateBriefingBodySchema.parse(body);
    const result = await orchestrator.generateDailyBriefing(
      userId,
      parsed.date,
      { sources: parsed.sources },
    );
    return c.json(result);
  });

  /** 获取最近一份每日简报（含所有草稿卡片） */
  app.get('/api/briefings/latest', webAuth, (c) => {
    const briefing = repo.getLatestBriefing(userId);
    return c.json({ briefing });
  });

  /** 汇总近期各自然日的简报与未蒸馏增量计数，供前端日历快捷切换（必须注册在 :date 之前） */
  app.get('/api/briefings/calendar', webAuth, (c) => {
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : 30;
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(90, Math.max(1, Math.trunc(parsedLimit)))
      : 30;
    const timezone = repo.getSettings(userId).schedule.timezone;
    const days = repo.listBriefingCalendarDays(
      userId,
      (d) => formatDateInTimezone(d, timezone),
      limit,
    );
    return c.json({ timezone, days });
  });

  /** 按自然日 YYYY-MM-DD 查询指定日期的简报 */
  app.get('/api/briefings/:date', webAuth, (c) => {
    const date = DateStringSchema.parse(c.req.param('date'));
    const briefing = repo.getBriefingByDate(userId, date);
    if (!briefing) {
      return c.json({ error: `Briefing not found for date ${date}` }, 404);
    }
    return c.json({ briefing });
  });

  /**
   * 编辑单张草稿卡片（修改分类、标题、正文、标签、补充 userNote 或切换审阅状态）。
   * 若修改导致简报内再无 pending/approved 卡片，同步刷新简报为 completed。
   */
  app.patch('/api/cards/:id', webAuth, async (c) => {
    const cardId = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateDraftCardRequestSchema.parse(body);

    if (parsed.category !== undefined) {
      const targetCat = repo
        .getSettings(userId)
        .categories.find((cat) => cat.slug === parsed.category);
      const existingCard = repo.getDraftCardById(userId, cardId);
      if (
        existingCard &&
        existingCard.category !== parsed.category &&
        (!targetCat || targetCat.archived)
      ) {
        throw new BadRequestError(
          `Cannot move card to unknown or archived category "${parsed.category}"`,
        );
      }
    }

    const card = repo.updateDraftCard(userId, cardId, parsed);
    const briefing = repo.refreshBriefingCompletionStatus(
      userId,
      card.briefingId,
    );
    return c.json({ card, briefing });
  });

  /**
   * 按用户临时指令重写单张卡片，并可选生成透明的风格/目录规则变更提案（Proposal 预览，不直接落库）。
   */
  app.post('/api/cards/:id/rewrite', webAuth, async (c) => {
    const cardId = c.req.param('id');
    const body = await c.req.json();
    const parsed = CardRewriteRequestSchema.parse(body);
    const result = await orchestrator.rewriteDraftCard(userId, cardId, parsed);
    return c.json(result);
  });

  /**
   * 批量提交某日简报审阅决策，并将所有 approved 卡片交给 WikiCompilerAgent 编译入库与提交 Git。
   */
  app.post('/api/briefings/:id/submit-review', webAuth, async (c) => {
    const briefingId = c.req.param('id');
    const rawText = await c.req.text();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    const parsed = SubmitReviewRequestSchema.parse(body);
    const result = await orchestrator.submitBriefingReview(
      userId,
      briefingId,
      parsed,
    );
    return c.json(result);
  });

  /** 列出近期 Agent 运行追踪记录（支持 runType / status 过滤与 limit / offset 分页） */
  app.get('/api/runs', webAuth, (c) => {
    const rawType = c.req.query('runType');
    const runType = rawType ? AgentRunTypeSchema.parse(rawType) : undefined;
    const rawStatus = c.req.query('status');
    const status = rawStatus ? AgentRunStatusSchema.parse(rawStatus) : undefined;
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : 30;
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(100, Math.max(1, Math.trunc(parsedLimit)))
      : 30;
    const rawOffset = c.req.query('offset');
    const parsedOffset = rawOffset ? Number(rawOffset) : 0;
    const offset = Number.isFinite(parsedOffset)
      ? Math.max(0, Math.trunc(parsedOffset))
      : 0;

    const rows = repo.listAgentRuns(userId, {
      runType,
      status,
      limit: limit + 1,
      offset,
    });
    const hasMore = rows.length > limit;
    return c.json({ runs: rows.slice(0, limit), hasMore });
  });

  /** Phase 10C：过去 24 小时 Agent 自治战报汇总（自动入库、自动反刍 Commit、自进化拦截与待审履历/告警数） */
  app.get('/api/digest/autonomous', webAuth, (c) => {
    const digest = repo.getAutonomousDigest(userId, new Date().toISOString(), 24);
    return c.json(digest);
  });

  /** 查看单次 Agent 运行详情（含全部有序步骤、Tool Call 与 Token 消耗明细） */
  app.get('/api/runs/:id', webAuth, (c) => {
    const runId = c.req.param('id');
    const run = repo.getAgentRunById(userId, runId);
    if (!run) {
      return c.json({ error: 'Agent run not found' }, 404);
    }
    return c.json({ run });
  });

  // ==================== Phase 8: Dreaming 反刍整理路由 ====================

  /** 触发一次只读 Wiki 反刍巡检，生成待确认提案（不直接修改 Wiki 文件） */
  app.post('/api/dreaming/run', webAuth, async (c) => {
    const result = await orchestrator.runDreaming(userId);
    return c.json(result);
  });

  /** 列出反刍整理提案（可选按 ?status=pending|applied|dismissed 过滤） */
  app.get('/api/dreaming/proposals', webAuth, (c) => {
    const rawStatus = c.req.query('status');
    const status = rawStatus
      ? DreamingProposalStatusSchema.parse(rawStatus)
      : undefined;
    const proposals = repo.listDreamingProposals(userId, { status, limit: 60 });
    return c.json({ proposals });
  });

  /** 批量确认并执行勾选的反刍提案（生成草稿卡或独立 Git Commit） */
  app.post('/api/dreaming/proposals/apply', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = ApplyDreamingProposalsRequestSchema.parse(body);
    const result = await orchestrator.applyDreamingProposals(
      userId,
      parsed.proposalIds,
    );
    return c.json(result);
  });

  /** 忽略单条反刍整理提案 */
  app.post('/api/dreaming/proposals/:id/dismiss', webAuth, (c) => {
    const id = c.req.param('id');
    const proposal = repo.dismissDreamingProposal(userId, id);
    return c.json({ proposal });
  });

  // ==================== Phase 9: 偏好自进化与版本账本路由 ====================

  /** 触发一次历史审阅正负反馈反思，产出带强卡片证据的候选自进化规则 */
  app.post('/api/evolution/run', webAuth, async (c) => {
    const result = await orchestrator.runPreferenceEvolution(userId);
    return c.json(result);
  });

  /** 采纳用户勾选的候选自进化规则，并向学习账本写入新的不可变版本快照 */
  app.post('/api/evolution/rules/adopt', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = AdoptEvolutionRulesRequestSchema.parse(body);
    const result = repo.adoptLearnedPreferenceRules(
      userId,
      parsed.evolutionRunId ?? null,
      parsed.candidates,
    );
    return c.json(result);
  });

  /** 读取完整的偏好自进化账本（当前自进化规则 + 历史版本快照 + 近期自进化拦截审计日志） */
  app.get('/api/evolution/ledger', webAuth, (c) => {
    const rules = repo.listLearnedPreferenceRules(userId);
    const snapshots = repo.listPreferenceLedgerSnapshots(userId, 30);
    const interceptedLogs = repo.listInterceptedTriageLogs(userId, 30);
    return c.json({ rules, snapshots, interceptedLogs });
  });

  /** 单条启停自进化规则（同步记录账本版本快照） */
  app.patch('/api/evolution/rules/:id', webAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = ToggleLearnedRuleRequestSchema.parse(body);
    const result = repo.toggleLearnedPreferenceRule(userId, id, parsed.enabled);
    return c.json(result);
  });

  /** 删除单条自进化规则（同步记录账本版本快照，仍可通过历史版本回滚找回） */
  app.delete('/api/evolution/rules/:id', webAuth, (c) => {
    const id = c.req.param('id');
    const result = repo.deleteLearnedPreferenceRule(userId, id);
    return c.json(result);
  });

  /** 一键回滚自进化规则账本到指定历史版本号 */
  app.post('/api/evolution/ledger/:version/rollback', webAuth, (c) => {
    const rawVersion = Number(c.req.param('version'));
    if (!Number.isInteger(rawVersion) || rawVersion < 1) {
      throw new BadRequestError('Invalid preference ledger version');
    }
    const result = repo.rollbackPreferenceLedger(userId, rawVersion);
    return c.json(result);
  });

  // 未命中的 /api/* 路由始终返回结构化 JSON 404，绝不回退为前端 HTML
  app.all('/api/*', (c) => {
    return c.json({ error: `API route not found: ${c.req.path}` }, 404);
  });

  // Phase 7：单端口静态托管前端 SPA（仅当 config.webDistDir 存在且包含 index.html 时生效）
  const webDistDir = config.webDistDir ? path.resolve(config.webDistDir) : null;
  const indexHtmlPath = webDistDir ? path.join(webDistDir, 'index.html') : null;
  if (webDistDir && indexHtmlPath && fs.existsSync(indexHtmlPath)) {
    const rootWithSep = webDistDir.endsWith(path.sep)
      ? webDistDir
      : `${webDistDir}${path.sep}`;

    app.get('*', (c) => {
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(c.req.path);
      } catch {
        return c.json({ error: 'Invalid request path' }, 400);
      }

      if (decodedPath.includes('\0') || decodedPath.includes('..')) {
        return c.json({ error: 'Invalid request path' }, 400);
      }

      const relPath = decodedPath.replace(/^\/+/, '');
      const candidatePath = path.resolve(
        webDistDir,
        relPath || 'index.html',
      );
      if (
        candidatePath !== webDistDir &&
        !candidatePath.startsWith(rootWithSep)
      ) {
        return c.json({ error: 'Forbidden path' }, 403);
      }

      try {
        if (
          fs.existsSync(candidatePath) &&
          fs.statSync(candidatePath).isFile()
        ) {
          const content = fs.readFileSync(candidatePath);
          const normalizedRel = path
            .relative(webDistDir, candidatePath)
            .split(path.sep)
            .join('/');
          return new Response(content, {
            status: 200,
            headers: {
              'content-type': getStaticMimeType(candidatePath),
              'cache-control': getStaticCacheControl(normalizedRel),
            },
          });
        }
      } catch {
        // 静态文件读取异常时降级到下方 404/SPA 逻辑
      }

      // 带文件后缀的缺失静态资源直接返回 404，其余前端路由回退到 index.html
      if (path.extname(relPath)) {
        return c.json({ error: `Static asset not found: ${c.req.path}` }, 404);
      }

      const html = fs.readFileSync(indexHtmlPath);
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
        },
      });
    });
  }

  return app;
}
