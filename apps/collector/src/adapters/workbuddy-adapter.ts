/**
 * WorkBuddy 本地会话日志适配器（WorkBuddyAdapter）。
 * 增量读取 `~/.workbuddy/projects/<projectDir>/<sessionId>.jsonl`：
 * - 显式忽略同目录下的 `.file-rollback.ndjson` 文件；
 * - 过滤 reasoning、function_call、function_call_result、file-history-snapshot、resend-fork-notice、ai-title 等高频过程噪音，
 *   以及自动压缩摘要 `<conversation_history_summary>`；
 * - 剥离用户消息里冗余的 `<system-reminder>...</system-reminder>` 上下文，仅保留 `<user_query>` 核心提问与助手 `output_text` 回复。
 */
import path from 'node:path';
import type { SessionMessage } from '@devbrain/shared';
import {
  readJsonlIncremental,
  walkFiles,
  type AdapterReadResult,
  type CollectorAdapter,
  type FileCursor,
} from './types.js';

export class WorkBuddyAdapter implements CollectorAdapter {
  readonly name = 'workbuddy';
  readonly source = 'workbuddy' as const;
  private readonly rootDir: string;

  constructor(projectsDir: string) {
    this.rootDir = path.resolve(projectsDir);
  }

  watchPaths(): string[] {
    return [this.rootDir];
  }

  matchesFile(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(`${this.rootDir}${path.sep}`)) {
      return false;
    }
    const rel = path.relative(this.rootDir, resolved);
    const parts = rel.split(path.sep);
    // 严格匹配 <projectDir>/<sessionId>.jsonl，自动排除 .file-rollback.ndjson 等附属文件
    if (parts.length !== 2) return false;
    const base = parts[1] ?? '';
    return base.endsWith('.jsonl') && !base.endsWith('.file-rollback.ndjson');
  }

  async discoverFiles(): Promise<string[]> {
    return walkFiles(this.rootDir, (filePath) => this.matchesFile(filePath));
  }

  async readIncremental(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    const { lines, nextByteOffset, inode, reset } = await readJsonlIncremental(
      filePath,
      cursor,
    );

    const fallbackSessionId = path.basename(filePath, '.jsonl');
    let externalSessionId = reset
      ? fallbackSessionId
      : (cursor?.externalSessionId ?? fallbackSessionId);
    let projectName = reset
      ? extractWorkBuddyProjectName(path.basename(path.dirname(filePath)))
      : (cursor?.projectName ??
        extractWorkBuddyProjectName(path.basename(path.dirname(filePath))));

    const messages: SessionMessage[] = [];

    for (const line of lines) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (
        typeof record.sessionId === 'string' &&
        record.sessionId.trim() &&
        externalSessionId === fallbackSessionId
      ) {
        externalSessionId = record.sessionId.trim();
      }

      if (typeof record.cwd === 'string' && record.cwd.trim()) {
        const fromCwd = projectNameFromCwd(record.cwd.trim());
        if (fromCwd) {
          projectName = fromCwd;
        }
      }

      if (record.type !== 'message') {
        continue;
      }

      const role = record.role;
      if (role !== 'user' && role !== 'assistant') {
        continue;
      }

      const rawText = extractWorkBuddyContentText(record.content);
      if (!rawText) continue;

      const text =
        role === 'user' ? extractWorkBuddyUserText(rawText) : rawText.trim();
      if (!text) continue;

      const timestamp = normalizeWorkBuddyTimestamp(record.timestamp);
      messages.push({
        role,
        content: text,
        ...(timestamp ? { timestamp } : {}),
      });
    }

    const prevSeq = reset ? 0 : (cursor?.seq ?? 0);
    const nextSeq = messages.length > 0 ? prevSeq + 1 : prevSeq;

    return {
      messages,
      externalSessionId,
      ...(projectName ? { projectName } : {}),
      nextCursor: {
        inode,
        byteOffset: nextByteOffset,
        seq: nextSeq,
        externalSessionId,
        ...(projectName ? { projectName } : {}),
      },
    };
  }
}

function extractWorkBuddyContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map((part) => {
      if (typeof part !== 'object' || part === null) return '';
      const obj = part as { type?: unknown; text?: unknown };
      if (typeof obj.text === 'string') {
        return obj.text;
      }
      return '';
    })
    .join('\n')
    .trim();
}

/**
 * 清洗 WorkBuddy 用户消息：
 * 1. 跳过上下文压缩生成的 <conversation_history_summary>；
 * 2. 若包含 <user_query>...</user_query>，精准抽取真实用户输入；
 * 3. 否则剥离 <system-reminder>...</system-reminder> 系统提示块后返回净文本。
 */
export function extractWorkBuddyUserText(raw: string): string {
  if (raw.includes('<conversation_history_summary>')) {
    return '';
  }

  const queryMatches = [
    ...raw.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/g),
  ]
    .map((m) => m[1]?.trim() ?? '')
    .filter(Boolean);

  if (queryMatches.length > 0) {
    return queryMatches.join('\n');
  }

  return raw
    .replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
}

function projectNameFromCwd(cwd: string): string | undefined {
  const normalized = path.resolve(cwd);
  // 忽略纯家目录路径（如 /Users/lianzitao）以及 WorkBuddy 自动生成的纯时间戳临时目录
  if (/^\/Users\/[^/]+$/.test(normalized) || normalized === '/') {
    return undefined;
  }
  const base = path.basename(normalized);
  if (!base || /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(base)) {
    return undefined;
  }
  return base;
}

export function extractWorkBuddyProjectName(
  parentDirName: string,
): string | undefined {
  let cleaned = parentDirName.replace(/^Users-[^-]+-?/, '');
  cleaned = cleaned.replace(/^(?:project|Desktop|WorkBuddy)-?/i, '');
  // 自动生成的时间戳临时目录（如 2026-10-13-21-19-52）不视作工程名
  if (/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(cleaned)) {
    return undefined;
  }
  cleaned = cleaned.trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeWorkBuddyTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) {
      const d = new Date(asNum);
      return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  return undefined;
}
