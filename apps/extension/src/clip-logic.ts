/**
 * 浏览器划词扩展核心纯逻辑模块（供 background.ts、popup.ts 复用与 Vitest 单测覆盖）。
 * 负责连接配置规范化、鉴权头构造、选区文本清洗与截断、Canvas/飞书类文档识别及任务状态展示映射。
 */

export interface ExtensionSettings {
  serverUrl: string;
  webUrl: string;
  accessToken: string;
  capsuleEnabled: boolean;
  autoApprove: boolean;
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  serverUrl: 'http://127.0.0.1:3100',
  webUrl: 'http://localhost:5173',
  accessToken: '',
  capsuleEnabled: true,
  autoApprove: false,
};

export interface ClipPayload {
  text: string;
  url?: string;
  pageTitle?: string;
  hintTags?: string[];
  autoApprove?: boolean;
}

export interface ClipJobSummary {
  jobId: string;
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  briefingDate: string;
  pageTitle: string | null;
  url: string | null;
  snippet: string;
  autoApprove: boolean;
  cardId: string | null;
  cardTitle: string | null;
  category: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** 单次划词发送的最大字符上限（与服务端 ClipIngestRequestSchema 保持一致） */
export const MAX_CLIP_TEXT_CHARS = 30_000;

/** 悬浮胶囊触发所需的最小选区字符数，防止双击单个英文单词误弹窗 */
export const MIN_CAPSULE_SELECTION_CHARS = 12;

/** 规范化服务端地址：去除多余首尾空格与尾部斜杠，非法协议回退默认值 */
export function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return fallback;
  if (!/^https?:\/\//i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/** 合并并校验从 chrome.storage.sync 读出的扩展配置 */
export function resolveExtensionSettings(
  raw: Record<string, unknown> | undefined,
): ExtensionSettings {
  const src = raw ?? {};
  return {
    serverUrl: normalizeBaseUrl(
      typeof src.serverUrl === 'string' ? src.serverUrl : undefined,
      DEFAULT_EXTENSION_SETTINGS.serverUrl,
    ),
    webUrl: normalizeBaseUrl(
      typeof src.webUrl === 'string' ? src.webUrl : undefined,
      DEFAULT_EXTENSION_SETTINGS.webUrl,
    ),
    accessToken: typeof src.accessToken === 'string' ? src.accessToken.trim() : '',
    capsuleEnabled:
      typeof src.capsuleEnabled === 'boolean'
        ? src.capsuleEnabled
        : DEFAULT_EXTENSION_SETTINGS.capsuleEnabled,
    autoApprove:
      typeof src.autoApprove === 'boolean'
        ? src.autoApprove
        : DEFAULT_EXTENSION_SETTINGS.autoApprove,
  };
}

/** 构造带可选访问口令的请求头 */
export function buildAuthHeaders(accessToken: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const trimmed = accessToken.trim();
  if (trimmed) {
    headers.Authorization = `Bearer ${trimmed}`;
  }
  return headers;
}

/** 清洗并规范化划词文本，规整多余换行并按 30,000 字符上限安全截断 */
export function sanitizeClipText(rawText: string): string {
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= MAX_CLIP_TEXT_CHARS) {
    return normalized;
  }
  return normalized.slice(0, MAX_CLIP_TEXT_CHARS);
}

/** 构造发往 POST /api/ingest/clip 的合法请求体（自动过滤非 http/https URL） */
export function buildClipRequestBody(
  payload: ClipPayload,
  settings: ExtensionSettings,
): {
  text: string;
  url?: string;
  pageTitle?: string;
  hintTags: string[];
  autoApprove: boolean;
} {
  const text = sanitizeClipText(payload.text);
  const validUrl =
    payload.url && /^https?:\/\//i.test(payload.url.trim())
      ? payload.url.trim()
      : undefined;
  const pageTitle = payload.pageTitle?.trim().slice(0, 300) || undefined;
  const hintTags = (payload.hintTags ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 10);

  return {
    text,
    ...(validUrl ? { url: validUrl } : {}),
    ...(pageTitle ? { pageTitle } : {}),
    hintTags,
    autoApprove: payload.autoApprove ?? settings.autoApprove,
  };
}

/** 判断页面是否属于常见的 Canvas/自绘富文本站点（如飞书文档、腾讯文档、语雀画板） */
export function isCanvasRichTextHost(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
      hostname.endsWith('.feishu.cn') ||
      hostname === 'feishu.cn' ||
      hostname.endsWith('.larkoffice.com') ||
      hostname.endsWith('.larksuite.com') ||
      hostname === 'docs.qq.com'
    );
  } catch {
    return false;
  }
}

/** 将服务端任务状态映射为简洁中文标签 */
export function formatJobStatusLabel(status: ClipJobSummary['status']): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'processing':
      return '提炼中';
    case 'succeeded':
      return '已成卡';
    case 'failed':
      return '失败';
  }
}

/** 提取链接的主机名用于 Popup 紧凑展示 */
export function formatShortHost(url: string | null): string {
  if (!url) return '剪贴板';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '网页';
  }
}
