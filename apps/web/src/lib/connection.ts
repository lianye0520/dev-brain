/**
 * 浏览器本地连接配置存储（Server URL 与访问口令 Token）。
 * 设计用于 Open-Core 演进：本机开发阶段留空 SERVER_URL 默认走同源 /api；
 * 日后将服务端迁上云服务器后，只需在手机或电脑浏览器里填入云端域名和口令即可无缝连接。
 */

const STORAGE_KEY_SERVER_URL = 'devbrain_server_url';
const STORAGE_KEY_ACCESS_TOKEN = 'devbrain_web_token';

/** 前端连接配置 */
export interface ConnectionConfig {
  serverUrl: string;
  accessToken: string;
}

/** 规范化服务端基地址，去掉末尾多余斜杠 */
export function normalizeServerUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

/** 从 localStorage 读取当前连接配置（在 Node 测试环境下安全降级为空配置） */
export function loadConnectionConfig(): ConnectionConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { serverUrl: '', accessToken: '' };
  }
  return {
    serverUrl: normalizeServerUrl(
      window.localStorage.getItem(STORAGE_KEY_SERVER_URL) ?? '',
    ),
    accessToken: (
      window.localStorage.getItem(STORAGE_KEY_ACCESS_TOKEN) ?? ''
    ).trim(),
  };
}

/** 持久化前端连接配置到 localStorage */
export function saveConnectionConfig(config: ConnectionConfig): ConnectionConfig {
  const normalized: ConnectionConfig = {
    serverUrl: normalizeServerUrl(config.serverUrl),
    accessToken: config.accessToken.trim(),
  };

  if (typeof window !== 'undefined' && window.localStorage) {
    if (normalized.serverUrl) {
      window.localStorage.setItem(STORAGE_KEY_SERVER_URL, normalized.serverUrl);
    } else {
      window.localStorage.removeItem(STORAGE_KEY_SERVER_URL);
    }

    if (normalized.accessToken) {
      window.localStorage.setItem(
        STORAGE_KEY_ACCESS_TOKEN,
        normalized.accessToken,
      );
    } else {
      window.localStorage.removeItem(STORAGE_KEY_ACCESS_TOKEN);
    }
  }

  return normalized;
}

/** 清除本地保存的访问口令（例如主动锁定或口令失效时） */
export function clearAccessToken(): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(STORAGE_KEY_ACCESS_TOKEN);
  }
}
