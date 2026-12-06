/**
 * @devbrain/server 服务启动入口。
 * 按顺序执行：加载配置 -> 校验非回环监听安全护栏 -> 初始化 SQLite 数据库 ->
 * 初始化 Git Wiki 仓库 -> 挂载 Hono HTTP 服务并监听端口。
 */
import { serve } from '@hono/node-server';
import { loadLlmConfig, VercelAiLlmGateway } from '@devbrain/ai-core';
import { assertSafeBindConfig, loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { ServerRepository } from './db/repositories.js';
import { createApp } from './app.js';
import { WikiStore } from './wiki/wiki-store.js';

async function main(): Promise<void> {
  const config = loadConfig();
  assertSafeBindConfig(config);

  const dbHandle = createDatabase(config.dbPath);
  const repo = new ServerRepository(dbHandle.db);

  const wikiStore = new WikiStore(config.wikiDir);
  await wikiStore.init();

  const llmGateway = new VercelAiLlmGateway(loadLlmConfig());

  const app = createApp({
    config,
    repo,
    wikiStore,
    llmGateway,
  });

  serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(
        `[devbrain-server] listening on http://${config.host}:${info.port} (dataDir=${config.dataDir})`,
      );
    },
  );
}

main().catch((err) => {
  console.error('[devbrain-server] failed to start:', err);
  process.exit(1);
});
