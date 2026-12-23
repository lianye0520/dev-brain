/**
 * 服务端配置加载与安全绑定校验模块。
 * 负责解析端口、监听地址、本地数据目录（SQLite + Wiki Git 仓库）以及鉴权 Token，
 * 并在绑定到非本机回环地址（如 0.0.0.0 暴露公网）时强制校验鉴权配置是否就绪。
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * 自动从当前工作目录及 Monorepo 根目录加载 `.env` 文件（使用 Node 24 内置 `process.loadEnvFile`）。
 * 说明：按 `[cwd/.env, cwd/../../.env]` 顺序检测并去重；已显式注入到 `process.env` 的外部环境变量不会被覆盖。
 */
export function loadServerEnvFiles(cwd: string = process.cwd()): string[] {
  const candidates = [
    path.resolve(cwd, '.env'),
    path.resolve(cwd, '..', '..', '.env'),
  ];
  const seen = new Set<string>();
  const loaded: string[] = [];

  for (const filePath of candidates) {
    if (seen.has(filePath)) {
      continue;
    }
    seen.add(filePath);
    if (fs.existsSync(filePath)) {
      process.loadEnvFile(filePath);
      loaded.push(filePath);
    }
  }

  return loaded;
}

/** 服务端运行时配置结构 */
export interface ServerConfig {
  /** HTTP 服务监听端口，默认 3100 */
  port: number;
  /** HTTP 服务绑定地址，默认 127.0.0.1（仅本机可访问） */
  host: string;
  /** 持久化数据根目录，包含 SQLite 数据库文件与 Markdown Wiki 仓库 */
  dataDir: string;
  /** SQLite 数据库文件路径 */
  dbPath: string;
  /** 本地 Git 管理的 LLM-Wiki 仓库目录 */
  wikiDir: string;
  /** 可选前端静态产物目录（配置且含 index.html 时启用单端口 SPA 静态托管） */
  webDistDir?: string | undefined;
  /** 采集器上报接口（/api/ingest/*、/api/collector/*）使用的 Bearer Token */
  apiToken: string | undefined;
  /** Web 管理端与 Wiki/配置接口使用的访问口令 */
  webAccessToken: string | undefined;
  /** v1 单用户默认标识，预留用于后续多租户扩展 */
  defaultUserId: string;
}

function resolveWebDistDir(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.WEB_DIST_DIR?.trim();
  if (raw) {
    if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'false') {
      return undefined;
    }
    return path.resolve(raw);
  }
  const candidates = [
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'apps/web/dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return undefined;
}

/**
 * 从环境变量加载服务端配置，并把相对路径统一解析为绝对路径。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : 3100;
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }

  const host = env.HOST?.trim() || '127.0.0.1';
  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');
  const apiToken = env.API_TOKEN?.trim() || undefined;
  const webAccessToken = env.WEB_ACCESS_TOKEN?.trim() || undefined;
  const webDistDir = resolveWebDistDir(env);

  return {
    port: parsedPort,
    host,
    dataDir,
    dbPath: path.join(dataDir, 'devbrain.db'),
    wikiDir: path.join(dataDir, 'wiki-repo'),
    webDistDir,
    apiToken,
    webAccessToken,
    defaultUserId: 'local',
  };
}

/**
 * 判断绑定地址是否为本机回环地址（127.0.0.1 / localhost / ::1）。
 * 只有回环地址才允许在本地开发阶段免密启动。
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

/**
 * 启动安全护栏：
 * 若服务端绑定到非回环地址（例如 Docker 容器内绑定 0.0.0.0 或公网部署），
 * 必须同时配置 API_TOKEN 和 WEB_ACCESS_TOKEN，否则拒绝启动，防止数据与 Wiki 接口裸奔。
 */
export function assertSafeBindConfig(config: ServerConfig): void {
  if (isLoopbackHost(config.host)) {
    return;
  }

  const missing: string[] = [];
  if (!config.apiToken) {
    missing.push('API_TOKEN');
  }
  if (!config.webAccessToken) {
    missing.push('WEB_ACCESS_TOKEN');
  }

  if (missing.length > 0) {
    throw new Error(
      `Refusing to bind non-loopback host "${config.host}" without authentication secrets: missing ${missing.join(', ')}`,
    );
  }
}
