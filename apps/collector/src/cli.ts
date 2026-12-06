#!/usr/bin/env node
/**
 * DevBrain 本地采集器 CLI 入口（devbrain-collector）。
 * 提供三个日常命令：
 * - start：启动常驻后台监听，自动增量采集 Codex/Gemini 会话并脱敏上报；
 * - flush：立即执行一次全量扫描与推送（适合刚聊完想立刻在 Web 端生成简报时手动触发）；
 * - test-sanitize <file>：纯本地预览脱敏规则命中效果，绝不上传任何网络请求。
 */
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CodexAdapter } from './adapters/codex-adapter.js';
import { GeminiAdapter } from './adapters/gemini-adapter.js';
import { loadCollectorConfig } from './config.js';
import { CollectorDaemon } from './daemon/collector-daemon.js';
import { OfflineQueueStore } from './daemon/offline-queue.js';
import { CollectorServerClient } from './daemon/server-client.js';
import { CursorStateStore } from './daemon/state-store.js';
import { loadOrInitLocalBlacklist } from './sanitizer/rules.js';
import { LocalSanitizer } from './sanitizer/sanitizer.js';

async function buildRuntime() {
  const config = loadCollectorConfig();
  const customRules = await loadOrInitLocalBlacklist(config.sanitizeRulesFile);
  const sanitizer = new LocalSanitizer(customRules);

  const adapters = [
    new CodexAdapter(config.codexDir, config.maxToolOutputChars),
    new GeminiAdapter(config.antigravityDir, config.geminiCliDir),
  ];

  const stateStore = new CursorStateStore(config.stateFile);
  const offlineQueue = new OfflineQueueStore(config.queueFile);
  const serverClient = new CollectorServerClient(
    config.serverUrl,
    config.apiToken,
  );

  const daemon = new CollectorDaemon({
    config,
    adapters,
    sanitizer,
    stateStore,
    offlineQueue,
    serverClient,
  });

  return { config, sanitizer, daemon };
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const command = argv[0] ?? 'start';

  if (command === '-h' || command === '--help' || command === 'help') {
    printHelp();
    return;
  }

  if (command === 'test-sanitize') {
    const targetFile = argv[1];
    if (!targetFile) {
      console.error('Usage: devbrain-collector test-sanitize <file>');
      process.exitCode = 1;
      return;
    }
    const config = loadCollectorConfig();
    const rules = await loadOrInitLocalBlacklist(config.sanitizeRulesFile);
    const sanitizer = new LocalSanitizer(rules);
    const raw = await fs.readFile(targetFile, 'utf8');
    const { sanitized, meta } = sanitizer.sanitizeText(raw);
    console.log('=== Sanitized Output ===');
    console.log(sanitized);
    console.log('\n=== Redaction Meta ===');
    console.log(JSON.stringify(meta, null, 2));
    return;
  }

  if (command === 'flush') {
    const { config, daemon } = await buildRuntime();
    const summary = await daemon.scanAndFlushOnce();
    console.log(
      `[devbrain-collector] flush complete (server=${config.serverUrl}):`,
      JSON.stringify(summary),
    );
    return;
  }

  if (command === 'start') {
    const { config, daemon } = await buildRuntime();
    console.log(
      `[devbrain-collector] starting (server=${config.serverUrl}, rules=${config.sanitizeRulesFile})`,
    );
    await daemon.start();

    const shutdown = async () => {
      console.log('[devbrain-collector] shutting down...');
      await daemon.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  console.error(`Unknown command: "${command}"`);
  printHelp();
  process.exitCode = 1;
}

function printHelp(): void {
  console.log(`DevBrain Local Collector CLI

Commands:
  start                 Start daemon watching Codex & Gemini logs
  flush                 Scan logs and push pending segments once, then exit
  test-sanitize <file>  Preview local redaction rules on a file without uploading
  help                  Show this help message`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error('[devbrain-collector] fatal error:', err);
    process.exit(1);
  });
}
