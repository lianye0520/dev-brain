/**
 * Trae CN / Trae 国际版会话记忆适配器（TraeAdapter）。
 * 说明：Trae 桌面端原生 `ModularData/ai-agent/database.db` 为本地加密库，本适配器严禁碰触加密库或系统钥匙串，
 * 而是直接增量读取 Trae 官方在 `~/.trae-cn/memory/projects/<project>/<YYYYMMDD>/session_memory_<id>.jsonl`
 * （及国际版 `~/.trae/memory/projects`）落盘的明文追加式会话记忆摘要：
 * - 每行包含 intent（用户诉求）、actions（关键动作）、outcome（阶段结果）、learned（沉淀知识点）与时间戳；
 * - 同一个 sessionId 可能跨自然日出现在多个日期目录中，因此以 `${sessionId}-${dateDir}` 作为 externalSessionId 隔离递增 seq。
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

const TRAE_SESSION_FILE_RE = /^session_memory_([a-zA-Z0-9_-]+)\.jsonl$/;
const DATE_DIR_RE = /^\d{8}$/;

export class TraeAdapter implements CollectorAdapter {
  readonly name = 'trae';
  readonly source = 'trae' as const;
  private readonly roots: string[];

  constructor(memoryProjectDirs: string[]) {
    this.roots = [
      ...new Set(
        memoryProjectDirs
          .map((d) => d.trim())
          .filter(Boolean)
          .map((d) => path.resolve(d)),
      ),
    ];
  }

  watchPaths(): string[] {
    return [...this.roots];
  }

  matchesFile(filePath: string): boolean {
    return this.parsePathInfo(filePath) !== null;
  }

  async discoverFiles(): Promise<string[]> {
    const batches = await Promise.all(
      this.roots.map((root) =>
        walkFiles(root, (filePath) => this.matchesFile(filePath)),
      ),
    );
    return [...new Set(batches.flat())].sort();
  }

  async readIncremental(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    const pathInfo = this.parsePathInfo(filePath);
    const { lines, nextByteOffset, inode, reset } = await readJsonlIncremental(
      filePath,
      cursor,
    );

    const externalSessionId = pathInfo
      ? `${pathInfo.sessionId}-${pathInfo.dateDir}`
      : path.basename(filePath, '.jsonl');
    const projectName = pathInfo
      ? extractTraeProjectName(pathInfo.projectDir)
      : undefined;

    const messages: SessionMessage[] = [];

    for (const line of lines) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const timestamp = normalizeTraeTimestamp(record.message_summary_time);
      const intent =
        typeof record.intent === 'string' ? record.intent.trim() : '';
      if (intent) {
        messages.push({
          role: 'user',
          content: intent,
          ...(timestamp ? { timestamp } : {}),
        });
      }

      const summary = formatTraeMemorySummary(record);
      if (summary) {
        messages.push({
          role: 'assistant',
          content: summary,
          ...(timestamp ? { timestamp } : {}),
        });
      }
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

  private parsePathInfo(
    filePath: string,
  ): { projectDir: string; dateDir: string; sessionId: string } | null {
    const resolved = path.resolve(filePath);
    for (const root of this.roots) {
      if (!resolved.startsWith(`${root}${path.sep}`)) continue;
      const rel = path.relative(root, resolved);
      const parts = rel.split(path.sep);
      // 仅匹配 <projectDir>/<YYYYMMDD>/session_memory_<sessionId>.jsonl（忽略 topics.md / project_memory.md）
      if (parts.length !== 3) continue;
      const [projectDir, dateDir, fileName] = parts;
      if (!projectDir || !dateDir || !fileName) continue;
      if (!DATE_DIR_RE.test(dateDir)) continue;
      const fileMatch = fileName.match(TRAE_SESSION_FILE_RE);
      if (!fileMatch?.[1]) continue;
      return {
        projectDir,
        dateDir,
        sessionId: fileMatch[1],
      };
    }
    return null;
  }
}

/** 将 Trae session_memory 行里的 outcome / actions / learned 组织为紧凑的高信噪比文本 */
function formatTraeMemorySummary(record: Record<string, unknown>): string {
  const sections: string[] = [];

  const outcome =
    typeof record.outcome === 'string' ? record.outcome.trim() : '';
  if (outcome) {
    sections.push(`结论：${outcome}`);
  }

  const actions = toCleanStringList(record.actions);
  if (actions.length > 0) {
    sections.push(`关键动作：\n${actions.map((a) => `- ${a}`).join('\n')}`);
  }

  const learned = toCleanStringList(record.learned);
  if (learned.length > 0) {
    sections.push(`沉淀要点：\n${learned.map((l) => `- ${l}`).join('\n')}`);
  }

  return sections.join('\n\n').trim();
}

function toCleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 从 Trae 目录名（如 -Users-lianzitao-project-invest-cockpit--p2-e3a6...）提取工程名；
 * 若目录原名全为中文而被 Trae 编码成连续短横线，则安全回退为 undefined。
 */
export function extractTraeProjectName(dirName: string): string | undefined {
  let cleaned = dirName.replace(/--p2-[0-9a-f]+$/i, '');
  cleaned = cleaned.replace(
    /^-Users-[^-]+-(?:project|Documents-Trae-CN|Documents)?-?/i,
    '',
  );
  cleaned = cleaned.replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeTraeTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // 兼容 "YYYY-MM-DD HH:mm:ss" 与标准 ISO 字符串
  const normalizedInput = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : trimmed;
  const parsed = Date.parse(normalizedInput);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}
