/**
 * 本地采集守护进程核心编排（CollectorDaemon）。
 * 负责把多源适配器、第一层硬脱敏器、游标存储、离线缓存队列与服务端 HTTP 上报串成稳定闭环：
 * - 文件变更防抖（默认 15s）+ 定时全量轮询兜底，避免 AI 正在流式输出时频繁碎片化上传；
 * - 严格先入本地离线队列持久化，再推进文件读取游标，确保断网或重启不丢会话；
 * - 发送前强制经由 LocalSanitizer 过滤高危密钥与本地黑名单，绝不上传未脱敏正文。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import chokidar, { type FSWatcher } from 'chokidar';
import {
  AgentSourceSchema,
  type AdapterProbeSnapshot,
  type AgentSource,
  type NormalizedSessionSegment,
} from '@devbrain/shared';
import type { CollectorAdapter } from '../adapters/types.js';
import type { CollectorConfig } from '../config.js';
import type { LocalSanitizer } from '../sanitizer/sanitizer.js';
import { OfflineQueueStore } from './offline-queue.js';
import type { CollectorServerClient } from './server-client.js';
import { CursorStateStore } from './state-store.js';

export interface FlushSummary {
  scannedFiles: number;
  newSegments: number;
  accepted: number;
  deduplicated: number;
  queuedRemaining: number;
  flushError?: string;
}

export interface CollectorDaemonDeps {
  config: CollectorConfig;
  adapters: CollectorAdapter[];
  sanitizer: LocalSanitizer;
  stateStore: CursorStateStore;
  offlineQueue: OfflineQueueStore;
  serverClient: CollectorServerClient;
  hostname?: string;
}

export class CollectorDaemon {
  private watcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly fileDebounceTimers = new Map<string, NodeJS.Timeout>();
  private scanInFlight: Promise<FlushSummary> | null = null;
  private lastSyncAt: string | undefined;
  private lastAdapterProbes: AdapterProbeSnapshot[] | undefined;

  constructor(private readonly deps: CollectorDaemonDeps) {}

  /**
   * 扫描全部适配器目录 -> 增量读取并本地硬脱敏 -> 入本地队列 -> 批量推送服务端 -> 上报心跳。
   * 使用互斥锁 coalescing，防止防抖触发与定时轮询并发重入导致重复读取游标。
   */
  async scanAndFlushOnce(): Promise<FlushSummary> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }

    const promise = this.runScanAndFlushInternal();
    this.scanInFlight = promise;
    try {
      return await promise;
    } finally {
      this.scanInFlight = null;
    }
  }

  /**
   * 启动常驻监听：先执行一次冷启动全量补扫，再挂起 chokidar 文件监听与定时轮询/心跳定时器。
   */
  async start(): Promise<void> {
    await this.scanAndFlushOnce();

    const watchTargets: string[] = [];
    for (const adapter of this.deps.adapters) {
      for (const rootPath of adapter.watchPaths()) {
        if (await exists(rootPath)) {
          watchTargets.push(rootPath);
        }
      }
    }

    if (watchTargets.length > 0) {
      this.watcher = chokidar.watch(watchTargets, {
        ignoreInitial: true,
        persistent: true,
      });

      const handleFileEvent = (filePath: string) => {
        const matched = this.deps.adapters.some((a) => a.matchesFile(filePath));
        if (!matched) return;
        this.scheduleDebouncedScan(filePath);
      };

      this.watcher.on('add', handleFileEvent);
      this.watcher.on('change', handleFileEvent);
    }

    this.pollTimer = setInterval(() => {
      void this.scanAndFlushOnce().catch((err) => {
        console.error('[devbrain-collector] poll scan error:', err);
      });
    }, this.deps.config.pollIntervalMs);

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeatSafe();
    }, this.deps.config.heartbeatIntervalMs);
  }

  /** 优雅停止监听与定时器 */
  async stop(): Promise<void> {
    for (const timer of this.fileDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.fileDebounceTimers.clear();

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }

  private scheduleDebouncedScan(filePath: string): void {
    const prev = this.fileDebounceTimers.get(filePath);
    if (prev) {
      clearTimeout(prev);
    }

    const timer = setTimeout(() => {
      this.fileDebounceTimers.delete(filePath);
      void this.scanAndFlushOnce().catch((err) => {
        console.error('[devbrain-collector] debounced flush error:', err);
      });
    }, this.deps.config.debounceMs);

    this.fileDebounceTimers.set(filePath, timer);
  }

  private async runScanAndFlushInternal(): Promise<FlushSummary> {
    await this.deps.stateStore.ensureLoaded();
    await this.deps.offlineQueue.ensureLoaded();

    let scannedFiles = 0;
    let newSegmentsCount = 0;
    let stateDirty = false;
    let queueDirty = false;

    const lookbackDays = this.deps.config.initialLookbackDays ?? 0;
    const lookbackCutoffMs =
      lookbackDays > 0 ? Date.now() - lookbackDays * 86_400_000 : 0;
    const discoveredFilesBySource = new Map<AgentSource, string[]>();

    for (const adapter of this.deps.adapters) {
      const files = await adapter.discoverFiles();
      const parsedSource = AgentSourceSchema.safeParse(adapter.source);
      if (parsedSource.success) {
        const existing = discoveredFilesBySource.get(parsedSource.data) ?? [];
        discoveredFilesBySource.set(parsedSource.data, [...existing, ...files]);
      }
      for (const filePath of files) {
        const prevCursor = this.deps.stateStore.get(filePath);
        // 冷启动回溯护栏：首次遇到且早于窗口期的历史老文件先跳过（不写入游标，日后继续在该文件聊天时会自动纳入）
        if (!prevCursor && lookbackCutoffMs > 0) {
          try {
            const stat = await fs.stat(filePath);
            if (stat.mtimeMs < lookbackCutoffMs) {
              continue;
            }
          } catch {
            continue;
          }
        }

        scannedFiles += 1;
        const readRes = await adapter.readIncremental(filePath, prevCursor);

        const cursorChanged =
          !prevCursor ||
          prevCursor.inode !== readRes.nextCursor.inode ||
          prevCursor.byteOffset !== readRes.nextCursor.byteOffset ||
          prevCursor.seq !== readRes.nextCursor.seq ||
          prevCursor.lastMessageCount !== readRes.nextCursor.lastMessageCount;

        if (readRes.messages.length > 0) {
          // 关键脱敏护栏：在构造上报载荷之前，先在本地强制剥离密钥与黑名单敏感词（含项目目录名）
          const { messages: sanitizedMessages, redactionMeta } =
            this.deps.sanitizer.sanitizeMessages(readRes.messages);

          let sanitizedProjectName: string | undefined;
          if (readRes.projectName) {
            const projRedacted = this.deps.sanitizer.sanitizeText(
              readRes.projectName,
            );
            sanitizedProjectName = projRedacted.sanitized;
            redactionMeta.totalHits += projRedacted.meta.totalHits;
            for (const [ruleName, count] of Object.entries(
              projRedacted.meta.ruleCounts,
            )) {
              redactionMeta.ruleCounts[ruleName] =
                (redactionMeta.ruleCounts[ruleName] ?? 0) + count;
            }
          }

          const capturedAt =
            [...sanitizedMessages]
              .reverse()
              .find((m) => m.timestamp)?.timestamp ?? new Date().toISOString();

          const contentHash = crypto
            .createHash('sha256')
            .update(
              JSON.stringify({
                externalSessionId: readRes.externalSessionId,
                seq: readRes.nextCursor.seq,
                messages: sanitizedMessages,
              }),
            )
            .digest('hex');

          const segment: NormalizedSessionSegment = {
            source: adapter.source,
            externalSessionId: readRes.externalSessionId,
            seq: readRes.nextCursor.seq,
            contentHash,
            ...(sanitizedProjectName
              ? { projectName: sanitizedProjectName }
              : {}),
            capturedAt,
            messages: sanitizedMessages,
            redactionMeta,
          };

          const added = this.deps.offlineQueue.enqueue([segment]);
          newSegmentsCount += added;
          if (added > 0) {
            queueDirty = true;
          }
        }

        if (cursorChanged) {
          this.deps.stateStore.set(filePath, readRes.nextCursor);
          stateDirty = true;
        }
      }
    }

    // 复用本轮扫描已发现的文件清单更新各适配器连接快照，避免重复遍历目录
    this.lastAdapterProbes = await this.collectAdapterProbes(
      discoveredFilesBySource,
    );

    // 顺序护栏：先持久化离线队列，再持久化已读游标，保证崩溃后宁可重复扫描（服务端会幂等去重）也不会漏采
    if (queueDirty) {
      await this.deps.offlineQueue.save();
    }
    if (stateDirty) {
      await this.deps.stateStore.save();
    }

    let accepted = 0;
    let deduplicated = 0;
    let flushError: string | undefined;

    while (this.deps.offlineQueue.size() > 0) {
      const batch = this.deps.offlineQueue.peekBatch(20);
      try {
        const res = await this.deps.serverClient.ingestSegments(batch);
        accepted += res.accepted;
        deduplicated += res.deduplicated;
        this.deps.offlineQueue.acknowledge(batch.length);
        await this.deps.offlineQueue.save();
        this.lastSyncAt = new Date().toISOString();
      } catch (error) {
        flushError = error instanceof Error ? error.message : String(error);
        break;
      }
    }

    await this.sendHeartbeatSafe();

    return {
      scannedFiles,
      newSegments: newSegmentsCount,
      accepted,
      deduplicated,
      queuedRemaining: this.deps.offlineQueue.size(),
      ...(flushError ? { flushError } : {}),
    };
  }

  private async collectAdapterProbes(
    discoveredFilesBySource?: Map<AgentSource, string[]>,
  ): Promise<AdapterProbeSnapshot[]> {
    const homeDir = os.homedir();
    const snapshots: AdapterProbeSnapshot[] = [];

    for (const adapter of this.deps.adapters) {
      const parsedSource = AgentSourceSchema.safeParse(adapter.source);
      if (!parsedSource.success) continue;
      const source = parsedSource.data;

      const rawWatchPaths = adapter.watchPaths();
      const matchedPaths: string[] = [];
      for (const wp of rawWatchPaths) {
        if (await exists(wp)) {
          matchedPaths.push(shortenHomePath(wp, homeDir));
        }
      }

      const files =
        discoveredFilesBySource?.get(source) ??
        (await adapter.discoverFiles().catch(() => []));

      let latestMtimeMs = 0;
      for (const filePath of files) {
        try {
          const stat = await fs.stat(filePath);
          if (stat.mtimeMs > latestMtimeMs) {
            latestMtimeMs = stat.mtimeMs;
          }
        } catch {
          // 文件在探测瞬间被删除或权限受限时忽略，继续统计其余文件
        }
      }

      snapshots.push({
        source,
        detected: matchedPaths.length > 0 || files.length > 0,
        watchPaths: rawWatchPaths.map((wp) => shortenHomePath(wp, homeDir)),
        matchedPaths,
        sessionFileCount: files.length,
        latestFileAt:
          latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
      });
    }

    return snapshots;
  }

  private async sendHeartbeatSafe(): Promise<void> {
    try {
      const adapterProbes =
        this.lastAdapterProbes ?? (await this.collectAdapterProbes());
      this.lastAdapterProbes = adapterProbes;

      await this.deps.serverClient.sendHeartbeat({
        collectorVersion: this.deps.config.collectorVersion,
        hostname: this.deps.hostname ?? os.hostname(),
        activeAdapters: this.deps.adapters.map((a) => a.name),
        queuedCount: this.deps.offlineQueue.size(),
        ...(this.lastSyncAt ? { lastSyncAt: this.lastSyncAt } : {}),
        ...(adapterProbes.length > 0 ? { adapterProbes } : {}),
      });
    } catch {
      // 服务端离线时静默容错，待下次心跳或补发时再同步状态
    }
  }
}

function shortenHomePath(targetPath: string, homeDir: string): string {
  const normalizedHome = homeDir.replace(/[\\/]+$/, '');
  if (targetPath === normalizedHome) return '~';
  if (
    targetPath.startsWith(`${normalizedHome}/`) ||
    targetPath.startsWith(`${normalizedHome}\\`)
  ) {
    return `~${targetPath.slice(normalizedHome.length)}`;
  }
  return targetPath;
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
