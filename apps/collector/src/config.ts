/**
 * 本地采集器配置加载模块。
 * 负责读取服务端上报地址、API Token、本机游标/离线队列路径、
 * 纯本地脱敏黑名单路径以及 Codex / Gemini / Trae / WorkBuddy 日志探测目录与冷启动回溯窗口。
 */
import os from 'node:os';
import path from 'node:path';

/** 本地采集守护进程运行时配置 */
export interface CollectorConfig {
  /** DevBrain 服务端 HTTP/HTTPS 基地址（本机阶段为 http://127.0.0.1:3100，上云后改域名） */
  serverUrl: string;
  /** 服务端采集接口 Bearer Token */
  apiToken: string | undefined;
  /** 文件增量游标持久化文件路径 */
  stateFile: string;
  /** 断网/服务端离线时的本地缓存队列文件路径 */
  queueFile: string;
  /** 纯本地脱敏黑名单文件路径（不上云） */
  sanitizeRulesFile: string;
  /** Codex CLI 会话日志目录 */
  codexDir: string;
  /** Antigravity（Gemini）会话日志目录 */
  antigravityDir: string;
  /** Gemini CLI 会话日志目录 */
  geminiCliDir: string;
  /** Trae CN / 国际版 session_memory 根目录列表 */
  traeMemoryDirs: string[];
  /** WorkBuddy 会话项目目录 */
  workbuddyDir: string;
  /** 冷启动时仅回溯最近 N 天的未记录文件（0 或未设表示不限制），防止首次接管海量历史会话 */
  initialLookbackDays?: number;
  /** 文件变更后的防抖等待毫秒数，避免 AI 输出半截频繁上报 */
  debounceMs: number;
  /** 定时全目录轮询兜底间隔毫秒数 */
  pollIntervalMs: number;
  /** 心跳上报间隔毫秒数 */
  heartbeatIntervalMs: number;
  /** 单条工具输出最大保留字符数，超长自动头尾截断以节省 Token */
  maxToolOutputChars: number;
  /** 采集器版本号 */
  collectorVersion: string;
}

/**
 * 从环境变量加载采集器配置，支持用 ~ 或环境变量覆盖默认本机路径。
 */
export function loadCollectorConfig(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): CollectorConfig {
  const devbrainHome = expandHome(
    env.DEVBRAIN_HOME?.trim() || path.join(homeDir, '.devbrain'),
    homeDir,
  );

  const serverUrl = (
    env.COLLECTOR_SERVER_URL?.trim() || 'http://127.0.0.1:3100'
  ).replace(/\/+$/, '');

  const apiToken =
    env.COLLECTOR_API_TOKEN?.trim() || env.API_TOKEN?.trim() || undefined;

  return {
    serverUrl,
    apiToken,
    stateFile: expandHome(
      env.COLLECTOR_STATE_FILE?.trim() ||
        path.join(devbrainHome, 'collector-state.json'),
      homeDir,
    ),
    queueFile: expandHome(
      env.COLLECTOR_QUEUE_FILE?.trim() ||
        path.join(devbrainHome, 'collector-queue.json'),
      homeDir,
    ),
    sanitizeRulesFile: expandHome(
      env.COLLECTOR_SANITIZE_RULES_FILE?.trim() ||
        path.join(devbrainHome, 'sanitize-rules.json'),
      homeDir,
    ),
    codexDir: expandHome(
      env.CODEX_SESSIONS_DIR?.trim() || path.join(homeDir, '.codex', 'sessions'),
      homeDir,
    ),
    antigravityDir: expandHome(
      env.ANTIGRAVITY_BRAIN_DIR?.trim() ||
        path.join(homeDir, '.gemini', 'antigravity', 'brain'),
      homeDir,
    ),
    geminiCliDir: expandHome(
      env.GEMINI_CLI_TMP_DIR?.trim() || path.join(homeDir, '.gemini', 'tmp'),
      homeDir,
    ),
    traeMemoryDirs: parsePathList(env.TRAE_MEMORY_DIRS, homeDir, [
      path.join(homeDir, '.trae-cn', 'memory', 'projects'),
      path.join(homeDir, '.trae', 'memory', 'projects'),
    ]),
    workbuddyDir: expandHome(
      env.WORKBUDDY_PROJECTS_DIR?.trim() ||
        path.join(homeDir, '.workbuddy', 'projects'),
      homeDir,
    ),
    initialLookbackDays: parseNonNegativeInt(env.COLLECTOR_LOOKBACK_DAYS, 2),
    debounceMs: parsePositiveInt(env.COLLECTOR_DEBOUNCE_MS, 15_000),
    pollIntervalMs: parsePositiveInt(env.COLLECTOR_POLL_INTERVAL_MS, 60_000),
    heartbeatIntervalMs: parsePositiveInt(
      env.COLLECTOR_HEARTBEAT_INTERVAL_MS,
      60_000,
    ),
    maxToolOutputChars: parsePositiveInt(
      env.COLLECTOR_MAX_TOOL_OUTPUT_CHARS,
      1200,
    ),
    collectorVersion: '0.1.0',
  };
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
  if (!raw || !raw.trim()) return fallback;
  const items = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => expandHome(p, homeDir));
  return items.length > 0 ? items : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
