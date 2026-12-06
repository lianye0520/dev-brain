/**
 * 采集器适配器公共接口与底层工具函数。
 * 包括：
 * - 统一适配器接口（CollectorAdapter）与游标结构（FileCursor）；
 * - 安全的 JSONL 字节偏移增量读取器（支持文件截断/轮转检测，且严格不读取末尾未写完的半行）；
 * - 超长工具输出头尾截断器（保留上下文并标记 truncated，防止海量构建日志浪费大模型 Token）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SessionMessage, SessionSource } from '@devbrain/shared';

/** 单个日志文件的增量读取游标，持久化在 ~/.devbrain/collector-state.json */
export interface FileCursor {
  inode: number;
  byteOffset: number;
  seq: number;
  externalSessionId?: string;
  projectName?: string;
  /** 专用于整文件 JSON（如 Gemini CLI session-*.json）的消息条数游标 */
  lastMessageCount?: number;
}

/** 适配器单次增量扫描返回结果 */
export interface AdapterReadResult {
  messages: SessionMessage[];
  externalSessionId: string;
  projectName?: string;
  nextCursor: FileCursor;
}

/** 可插拔采集适配器接口（后续扩展 Trae / WorkBuddy 等也实现此接口） */
export interface CollectorAdapter {
  readonly name: string;
  readonly source: SessionSource;
  watchPaths(): string[];
  matchesFile(filePath: string): boolean;
  discoverFiles(): Promise<string[]>;
  readIncremental(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult>;
}

/**
 * 截断超长工具输出，保留首尾最有价值的上下文并注明省略的字符数。
 */
export function truncateToolOutput(
  text: string,
  maxChars = 1200,
): { text: string; truncated: boolean } {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }

  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.max(0, maxChars - headLen);
  const omitted = normalized.length - headLen - tailLen;

  return {
    text: `${normalized.slice(0, headLen)}\n...[truncated ${omitted} chars]...\n${normalized.slice(-tailLen)}`,
    truncated: true,
  };
}

/**
 * 基于 inode + byteOffset 的安全 JSONL 增量读取器：
 * 1. 若文件 inode 改变或文件被截断变小（byteOffset > stat.size），自动从 0 重新读取；
 * 2. 若新增内容末尾尚未写入换行符 `\n`，说明写入方可能刚写到半行，主动挂起等待完整行，防止 JSON.parse 报错漏行。
 */
export async function readJsonlIncremental(
  filePath: string,
  cursor?: FileCursor,
): Promise<{
  lines: string[];
  nextByteOffset: number;
  inode: number;
  reset: boolean;
}> {
  const stat = await fs.stat(filePath);
  const inode = stat.ino;
  const isRotatedOrTruncated =
    !cursor || cursor.inode !== inode || cursor.byteOffset > stat.size;
  const startOffset = isRotatedOrTruncated ? 0 : cursor.byteOffset;

  if (startOffset >= stat.size) {
    return {
      lines: [],
      nextByteOffset: startOffset,
      inode,
      reset: isRotatedOrTruncated,
    };
  }

  const bytesToRead = stat.size - startOffset;
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, startOffset);
    const chunk = buffer.subarray(0, bytesRead);

    // 仅消费到最后一个换行符为止，不提前推进半行的 byteOffset
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      return {
        lines: [],
        nextByteOffset: startOffset,
        inode,
        reset: isRotatedOrTruncated,
      };
    }

    const completeChunk = chunk.subarray(0, lastNewline + 1);
    const lines = completeChunk
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    return {
      lines,
      nextByteOffset: startOffset + lastNewline + 1,
      inode,
      reset: isRotatedOrTruncated,
    };
  } finally {
    await handle.close();
  }
}

/**
 * 递归扫描目录下符合条件的文件列表（目标目录不存在时安全返回空数组）。
 */
export async function walkFiles(
  rootDir: string,
  predicate: (fullPath: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];

  async function visit(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile() && predicate(fullPath)) {
        results.push(fullPath);
      }
    }
  }

  await visit(rootDir);
  return results.sort();
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'ENOENT'
  );
}
