/**
 * 本机 Coding Agent 连接探测服务（agent-probe）。
 * 结合两条互补线索在设置页实时回答「DevBrain 是否已连上我本机的各个 Agent」：
 * 1. 若在线的本地采集器已在心跳中上报 `adapterProbes`，优先直接采信实时快照；
 * 2. 若采集器离线或仍在运行尚未升级的老版本，则由服务端只读探测本机约定的 Agent 日志目录（含环境变量覆盖）并汇总库内已入库分段统计。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterProbeSnapshot,
  AgentConnectionProbeItem,
  AgentProbeResponse,
  AgentProbeStatus,
  AgentSource,
  CollectorStatus,
} from '@devbrain/shared';

/** 心跳有效期（5 分钟）：与前端顶部状态卡一致，超出视为采集器离线/待机 */
export const COLLECTOR_ONLINE_TTL_MS = 5 * 60 * 1000;

/** 受支持的本机 Agent 清单及固定展示顺序 */
export const AGENT_CATALOG: Array<{ source: AgentSource; label: string }> = [
  { source: 'codex', label: 'Codex' },
  { source: 'gemini', label: 'Gemini / Antigravity' },
  { source: 'trae', label: 'Trae CN' },
  { source: 'workbuddy', label: 'WorkBuddy' },
];

export interface SourceSegmentStats {
  pendingSegments: number;
  doneSegments: number;
  lastIngestedAt: string | null;
}

const MAX_PROBE_WALK_DEPTH = 5;
const SKIPPED_DIR_NAMES = new Set(['node_modules', '.git', '.venv', 'dist']);

/** 判断采集器最近一次心跳是否仍在在线窗口期内 */
export function isCollectorHeartbeatFresh(
  lastHeartbeatAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!lastHeartbeatAt) return false;
  const ts = Date.parse(lastHeartbeatAt);
  if (Number.isNaN(ts)) return false;
  return nowMs - ts <= COLLECTOR_ONLINE_TTL_MS;
}

/**
 * 纯只读探测服务端所在宿主机上的 Coding Agent 默认/环境变量目录与有效会话文件数。
 * 约束：严格限制递归深度并屏蔽软链接与异常权限，绝不抛出未捕获 IO 错误。
 */
export async function probeLocalAgentDirectories(
  options: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  } = {},
): Promise<AdapterProbeSnapshot[]> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  const codexDir = expandHome(
    env.CODEX_SESSIONS_DIR?.trim() || path.join(homeDir, '.codex', 'sessions'),
    homeDir,
  );
  const antigravityDir = expandHome(
    env.ANTIGRAVITY_BRAIN_DIR?.trim() ||
      path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    homeDir,
  );
  const geminiCliDir = expandHome(
    env.GEMINI_CLI_TMP_DIR?.trim() || path.join(homeDir, '.gemini', 'tmp'),
    homeDir,
  );
  const traeMemoryDirs = parsePathList(env.TRAE_MEMORY_DIRS, homeDir, [
    path.join(homeDir, '.trae-cn', 'memory', 'projects'),
    path.join(homeDir, '.trae', 'memory', 'projects'),
  ]);
  const workbuddyDir = expandHome(
    env.WORKBUDDY_PROJECTS_DIR?.trim() ||
      path.join(homeDir, '.workbuddy', 'projects'),
    homeDir,
  );

  const [codexSnap, geminiSnap, traeSnap, workbuddySnap] = await Promise.all([
    probeSingleAdapter(
      'codex',
      [{ root: codexDir, matcher: (p) => p.endsWith('.jsonl') }],
      homeDir,
    ),
    probeSingleAdapter(
      'gemini',
      [
        {
          root: antigravityDir,
          matcher: (p) =>
            p.endsWith(
              `${path.sep}.system_generated${path.sep}logs${path.sep}transcript.jsonl`,
            ),
        },
        {
          root: geminiCliDir,
          matcher: (p) => {
            const normalized = p.split(path.sep);
            const len = normalized.length;
            return (
              len >= 3 &&
              normalized[len - 2] === 'chats' &&
              normalized[len - 1]!.startsWith('session-') &&
              normalized[len - 1]!.endsWith('.json')
            );
          },
        },
      ],
      homeDir,
    ),
    probeSingleAdapter(
      'trae',
      traeMemoryDirs.map((dir) => ({
        root: dir,
        matcher: (p) => {
          const base = path.basename(p);
          const dateDir = path.basename(path.dirname(p));
          return (
            /^\d{8}$/.test(dateDir) &&
            base.startsWith('session_memory_') &&
            base.endsWith('.jsonl')
          );
        },
      })),
      homeDir,
    ),
    probeSingleAdapter(
      'workbuddy',
      [
        {
          root: workbuddyDir,
          matcher: (p) => {
            const base = path.basename(p);
            return (
              base.endsWith('.jsonl') && !base.endsWith('.file-rollback.ndjson')
            );
          },
        },
      ],
      homeDir,
    ),
  ]);

  return [codexSnap, geminiSnap, traeSnap, workbuddySnap];
}

/**
 * 聚合采集器在线状态、适配器磁盘探测结果与数据库入库计数，输出前端渲染所需的完整探测报告。
 */
export async function probeAgentConnections(params: {
  collector: CollectorStatus;
  segmentStats: Record<AgentSource, SourceSegmentStats>;
  localProbe?: () => Promise<AdapterProbeSnapshot[]>;
  now?: Date;
}): Promise<AgentProbeResponse> {
  const now = params.now ?? new Date();
  const collectorOnline = isCollectorHeartbeatFresh(
    params.collector.lastHeartbeatAt,
    now.getTime(),
  );

  const hasCollectorProbes =
    collectorOnline &&
    Array.isArray(params.collector.adapterProbes) &&
    params.collector.adapterProbes.length > 0;

  const probeOrigin = hasCollectorProbes ? 'collector' : 'server_local';
  const rawSnapshots = hasCollectorProbes
    ? params.collector.adapterProbes!
    : await (params.localProbe ?? probeLocalAgentDirectories)();

  const snapshotMap = new Map<AgentSource, AdapterProbeSnapshot>();
  for (const snap of rawSnapshots) {
    snapshotMap.set(snap.source, snap);
  }

  const agents: AgentConnectionProbeItem[] = AGENT_CATALOG.map(
    ({ source, label }) => {
      const snap = snapshotMap.get(source);
      const stats = params.segmentStats[source] ?? {
        pendingSegments: 0,
        doneSegments: 0,
        lastIngestedAt: null,
      };

      const adapterEnabled =
        collectorOnline && params.collector.activeAdapters.includes(source);
      const detectedOnHost = snap?.detected ?? false;
      const sessionFileCount = snap?.sessionFileCount ?? 0;
      const hasActivityOrFiles =
        sessionFileCount > 0 ||
        stats.pendingSegments + stats.doneSegments > 0;

      let status: AgentProbeStatus;
      if (adapterEnabled && hasActivityOrFiles) {
        status = 'connected';
      } else if (adapterEnabled && !hasActivityOrFiles) {
        status = 'watching_empty';
      } else if (!adapterEnabled && (detectedOnHost || hasActivityOrFiles)) {
        status = 'detected_unwatched';
      } else {
        status = 'not_found';
      }

      const paths =
        snap && snap.matchedPaths.length > 0
          ? snap.matchedPaths
          : (snap?.watchPaths ?? []);

      return {
        source,
        label,
        status,
        adapterEnabled,
        detectedOnHost,
        sessionFileCount,
        latestFileAt: snap?.latestFileAt ?? null,
        paths,
        pendingSegments: stats.pendingSegments,
        doneSegments: stats.doneSegments,
        lastIngestedAt: stats.lastIngestedAt,
      };
    },
  );

  return {
    probedAt: now.toISOString(),
    probeOrigin,
    collectorOnline,
    collector: params.collector,
    agents,
  };
}

interface RootProbeTarget {
  root: string;
  matcher: (fullPath: string) => boolean;
}

async function probeSingleAdapter(
  source: AgentSource,
  targets: RootProbeTarget[],
  homeDir: string,
): Promise<AdapterProbeSnapshot> {
  const watchPaths = targets.map((t) => shortenHomePath(t.root, homeDir));
  const matchedPaths: string[] = [];
  let sessionFileCount = 0;
  let latestMtimeMs = 0;

  for (const target of targets) {
    if (await pathExists(target.root)) {
      matchedPaths.push(shortenHomePath(target.root, homeDir));
      const walkRes = await walkBounded(target.root, target.matcher, 0);
      sessionFileCount += walkRes.fileCount;
      if (walkRes.latestMtimeMs > latestMtimeMs) {
        latestMtimeMs = walkRes.latestMtimeMs;
      }
    }
  }

  return {
    source,
    detected: matchedPaths.length > 0 || sessionFileCount > 0,
    watchPaths,
    matchedPaths,
    sessionFileCount,
    latestFileAt:
      latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
  };
}

async function walkBounded(
  dir: string,
  matcher: (fullPath: string) => boolean,
  depth: number,
): Promise<{ fileCount: number; latestMtimeMs: number }> {
  if (depth > MAX_PROBE_WALK_DEPTH) {
    return { fileCount: 0, latestMtimeMs: 0 };
  }

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { fileCount: 0, latestMtimeMs: 0 };
  }

  let fileCount = 0;
  let latestMtimeMs = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
      const sub = await walkBounded(fullPath, matcher, depth + 1);
      fileCount += sub.fileCount;
      if (sub.latestMtimeMs > latestMtimeMs) {
        latestMtimeMs = sub.latestMtimeMs;
      }
      continue;
    }

    if (entry.isFile() && matcher(fullPath)) {
      fileCount += 1;
      try {
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs > latestMtimeMs) {
          latestMtimeMs = stat.mtimeMs;
        }
      } catch {
        // 忽略瞬间被轮转或权限受限的文件
      }
    }
  }

  return { fileCount, latestMtimeMs };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function expandHome(targetPath: string, homeDir: string): string {
  if (targetPath === '~') return homeDir;
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return path.join(homeDir, targetPath.slice(2));
  }
  return path.resolve(targetPath);
}

function parsePathList(
  raw: string | undefined,
  homeDir: string,
  fallback: string[],
): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallback.map((p) => expandHome(p, homeDir));
  }
  return trimmed
    .split(path.delimiter === ';' ? /[;,]/ : /[:,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => expandHome(item, homeDir));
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
