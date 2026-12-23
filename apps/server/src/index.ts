/**
 * @devbrain/server 服务启动入口。
 * 按顺序执行：自动加载 .env -> 读取配置并校验非回环监听安全护栏 ->
 * 初始化 SQLite 数据库与 Git Wiki 仓库 -> 启动定时调度引擎与 Hono HTTP 服务。
 */
import { serve } from '@hono/node-server';
import { loadLlmConfig, VercelAiLlmGateway } from '@devbrain/ai-core';
import {
  assertSafeBindConfig,
  loadConfig,
  loadServerEnvFiles,
} from './config.js';
import { createDatabase } from './db/client.js';
import { ServerRepository } from './db/repositories.js';
import { createApp } from './app.js';
import { DevBrainScheduler } from './scheduler/scheduler.js';
import { AgentOrchestrator } from './services/orchestrator.js';
import { WikiStore } from './wiki/wiki-store.js';

async function main(): Promise<void> {
  const loadedEnvFiles = loadServerEnvFiles();
  if (loadedEnvFiles.length > 0) {
    console.log(`[devbrain-server] loaded env files: ${loadedEnvFiles.join(', ')}`);
  }

  const config = loadConfig();
  assertSafeBindConfig(config);

  const dbHandle = createDatabase(config.dbPath);
  const repo = new ServerRepository(dbHandle.db);
  const cleanedRuns = repo.failOrphanedRunningRuns(config.defaultUserId);
  if (cleanedRuns > 0) {
    console.warn(
      `[devbrain-server] marked ${cleanedRuns} orphaned running agent run(s) as failed after restart`,
    );
  }
  const releasedSegments = repo.releaseOrphanedLeasedSegments(
    config.defaultUserId,
  );
  if (releasedSegments > 0) {
    console.warn(
      `[devbrain-server] released ${releasedSegments} orphaned leased inbox segment(s) back to pending after restart`,
    );
  }

  const wikiStore = new WikiStore(
    config.wikiDir,
    repo.getSettings(config.defaultUserId).categories,
  );
  await wikiStore.init();

  const llmGateway = new VercelAiLlmGateway(loadLlmConfig());
  const orchestrator = new AgentOrchestrator(repo, wikiStore, llmGateway);
  const scheduler = new DevBrainScheduler({
    userId: config.defaultUserId,
    repo,
    orchestrator,
  });

  const app = createApp({
    config,
    repo,
    wikiStore,
    llmGateway,
    orchestrator,
    scheduler,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(
        `[devbrain-server] listening on http://${config.host}:${info.port} (dataDir=${config.dataDir}${config.webDistDir ? `, webDistDir=${config.webDistDir}` : ''})`,
      );
      scheduler.start();
    },
  );

  // 优雅退出：先停掉 node-cron 调度任务，再关闭 HTTP 监听句柄
  const shutdown = () => {
    scheduler.stop();
    server.close(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[devbrain-server] failed to start:', err);
  process.exit(1);
});
