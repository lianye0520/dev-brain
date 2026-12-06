/**
 * Hono HTTP 应用装配模块（createApp）。
 * 统一挂载全局错误处理、采集器/Web 鉴权中间件以及 Phase 1 全部 REST API：
 * - /api/health：健康检查
 * - /api/ingest/* & /api/collector/*：采集器幂等上报、心跳与手动投喂
 * - /api/wiki/*：Wiki 浏览、关键词检索、Commit Diff 查看与一键安全回滚
 * - /api/settings：系统调度、通知渠道与 Git 远端备份配置
 */
import { Hono } from 'hono';
import { ZodError } from 'zod';
import {
  AppSettingsSchema,
  CardCategorySchema,
  CollectorHeartbeatSchema,
  IngestSegmentsRequestSchema,
  ManualIngestRequestSchema,
  type RevertResult,
} from '@devbrain/shared';
import type { ServerConfig } from './config.js';
import type { ServerRepository } from './db/repositories.js';
import { createTokenAuthMiddleware } from './middleware/auth.js';
import {
  ingestManualInput,
  ManualIngestFetchError,
} from './services/manual-ingest.js';
import type { WikiStore } from './wiki/wiki-store.js';

/** createApp 依赖注入参数，便于单元测试直接传入临时库与 Mock fetch */
export interface AppDeps {
  config: ServerConfig;
  repo: ServerRepository;
  wikiStore: WikiStore;
  fetcher?: typeof fetch;
}

/**
 * 构建并返回配置完整的 Hono 实例（不直接绑定端口，方便 app.request 集成测试复用）。
 */
export function createApp(deps: AppDeps): Hono {
  const { config, repo, wikiStore, fetcher } = deps;
  const app = new Hono();
  const userId = config.defaultUserId;

  const apiAuth = createTokenAuthMiddleware(config.apiToken);
  const webAuth = createTokenAuthMiddleware(config.webAccessToken);

  // 统一异常处理：把 Zod 校验错误映射为 400，URL 提取失败映射为 422，其余返回结构化 500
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
    return c.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  });

  /** 公开健康检查端点，用于容器探活与本机连通性确认 */
  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'devbrain-server',
      time: new Date().toISOString(),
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

  /** 列出全部 Wiki 编译 Git 提交记录 */
  app.get('/api/wiki/commits', webAuth, (c) => {
    const commits = repo.listWikiCommits(userId);
    return c.json({ commits });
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

  /** 更新系统设置（定时策略、兜底推送与 Git 远端备份） */
  app.put('/api/settings', webAuth, async (c) => {
    const body = await c.req.json();
    const parsed = AppSettingsSchema.parse(body);
    const updated = repo.updateSettings(userId, parsed);
    return c.json(updated);
  });

  return app;
}
