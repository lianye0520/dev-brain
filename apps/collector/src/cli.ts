#!/usr/bin/env node
/**
 * DevBrain 本地采集器 CLI 入口（devbrain-collector）。
 * 提供三个日常命令：
 * - start：启动常驻后台监听，自动增量采集 Codex / Gemini / Trae / WorkBuddy 会话并脱敏上报；
 * - flush：立即执行一次全量扫描与推送（支持 --source 与 --lookback 过滤）；
 * - test-sanitize <file>：纯本地预览脱敏规则命中效果，绝不上传任何网络请求。
 */
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CodexAdapter } from './adapters/codex-adapter.js';
import { GeminiAdapter } from './adapters/gemini-adapter.js';
import { TraeAdapter } from './adapters/trae-adapter.js';
import type { CollectorAdapter } from './adapters/types.js';
import { WorkBuddyAdapter } from './adapters/workbuddy-adapter.js';
import { loadCollectorConfig } from './config.js';
import { CollectorDaemon } from './daemon/collector-daemon.js';
import { OfflineQueueStore } from './daemon/offline-queue.js';
import { CollectorServerClient } from './daemon/server-client.js';
import { CursorStateStore } from './daemon/state-store.js';
import { loadOrInitLocalBlacklist } from './sanitizer/rules.js';
import { LocalSanitizer } from './sanitizer/sanitizer.js';

interface CliOptions {
  sources?: Set<string>;
  lookbackDays?: number;
}

function parseCliArgs(argv: string[]): {
  command: string;
  positional: string[];
  options: CliOptions;
} {
  let command = 'start';
  let commandAssigned = false;
  let helpRequested = false;
  const positional: string[] = [];
  const sources = new Set<string>();
  let lookbackDays: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '-h' || arg === '--help') {
      helpRequested = true;
      continue;
    }
    if (arg === '--source' && argv[i + 1]) {
      for (const item of argv[i + 1]!.split(',')) {
        const s = item.trim().toLowerCase();
        if (s) sources.add(s);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith('--source=')) {
      for (const item of arg.slice('--source='.length).split(',')) {
        const s = item.trim().toLowerCase();
        if (s) sources.add(s);
      }
      continue;
    }
    if (arg === '--lookback' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n >= 0) lookbackDays = n;
      i += 1;
      continue;
    }
    if (arg.startsWith('--lookback=')) {
      const n = Number(arg.slice('--lookback='.length));
      if (Number.isInteger(n) && n >= 0) lookbackDays = n;
      continue;
    }
    if (!commandAssigned && !arg.startsWith('-')) {
      command = arg;
      commandAssigned = true;
      continue;
    }
    positional.push(arg);
  }

  return {
    command: helpRequested ? 'help' : command,
    positional,
    options: {
      ...(sources.size > 0 ? { sources } : {}),
      ...(lookbackDays !== undefined ? { lookbackDays } : {}),
    },
  };
}

async function buildRuntime(options: CliOptions = {}) {
  const baseConfig = loadCollectorConfig();
  const config =
    options.lookbackDays !== undefined
      ? { ...baseConfig, initialLookbackDays: options.lookbackDays }
      : baseConfig;
  const customRules = await loadOrInitLocalBlacklist(config.sanitizeRulesFile);
  const sanitizer = new LocalSanitizer(customRules);

  const allAdapters: CollectorAdapter[] = [
    new CodexAdapter(config.codexDir, config.maxToolOutputChars),
    new GeminiAdapter(config.antigravityDir, config.geminiCliDir),
    new TraeAdapter(config.traeMemoryDirs),
    new WorkBuddyAdapter(config.workbuddyDir),
  ];

  const adapters = options.sources
    ? allAdapters.filter((a) => options.sources!.has(a.name))
    : allAdapters;

  if (options.sources && adapters.length === 0) {
    throw new Error(
      `No matching adapters for --source=${[...options.sources].join(',')}. Available: codex, gemini, trae, workbuddy`,
    );
  }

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

  return { config, sanitizer, daemon, adapters };
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { command, positional, options } = parseCliArgs(argv);

  if (command === '-h' || command === '--help' || command === 'help') {
    printHelp();
    return;
  }

  if (command === 'test-sanitize') {
    const targetFile = positional[0];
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
    const { config, daemon, adapters } = await buildRuntime(options);
    const summary = await daemon.scanAndFlushOnce();
    console.log(
      `[devbrain-collector] flush complete (server=${config.serverUrl}, adapters=${adapters.map((a) => a.name).join(',')}, lookbackDays=${config.initialLookbackDays ?? 0}):`,
      JSON.stringify(summary),
    );
    return;
  }

  if (command === 'start') {
    const { config, daemon, adapters } = await buildRuntime(options);
    console.log(
      `[devbrain-collector] starting (server=${config.serverUrl}, adapters=${adapters.map((a) => a.name).join(',')}, lookbackDays=${config.initialLookbackDays ?? 0}, rules=${config.sanitizeRulesFile})`,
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
  start                 Start daemon watching Codex, Gemini, Trae & WorkBuddy logs
  flush                 Scan logs and push pending segments once, then exit
  test-sanitize <file>  Preview local redaction rules on a file without uploading
  help                  Show this help message

Options:
  --source <list>       Filter adapters (comma-separated: codex,gemini,trae,workbuddy)
  --lookback <days>     Cold-start lookback window in days (0 = unlimited, default 2)`);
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
