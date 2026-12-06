/**
 * Gemini 生态本地会话日志适配器（GeminiAdapter）。
 * 同时支持两种本地形态：
 * 1. Antigravity 对话转录（~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl）：
 *    - 增量按字节读取，提取 USER_INPUT 中的 <USER_REQUEST> 正文与 PLANNER_RESPONSE 中的对用户回复；
 *    - 自动跳过模型内部 thinking 与冗长的工具原始输出（GENERIC），保证高信噪比。
 * 2. Gemini CLI 会话文件（~/.gemini/tmp/<project>/chats/session-*.json）：
 *    - 通过 lastMessageCount 游标增量切片读取新增的 user / gemini 消息。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SessionMessage } from '@devbrain/shared';
import {
  readJsonlIncremental,
  walkFiles,
  type AdapterReadResult,
  type CollectorAdapter,
  type FileCursor,
} from './types.js';

export class GeminiAdapter implements CollectorAdapter {
  readonly name = 'gemini';
  readonly source = 'gemini' as const;

  constructor(
    private readonly antigravityBrainDir: string,
    private readonly geminiCliTmpDir: string,
  ) {}

  watchPaths(): string[] {
    return [this.antigravityBrainDir, this.geminiCliTmpDir];
  }

  matchesFile(filePath: string): boolean {
    return this.isAntigravityTranscript(filePath) || this.isGeminiCliChat(filePath);
  }

  async discoverFiles(): Promise<string[]> {
    const [antigravityFiles, cliFiles] = await Promise.all([
      walkFiles(this.antigravityBrainDir, (p) =>
        this.isAntigravityTranscript(p),
      ),
      walkFiles(this.geminiCliTmpDir, (p) => this.isGeminiCliChat(p)),
    ]);
    return [...antigravityFiles, ...cliFiles].sort();
  }

  async readIncremental(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    if (this.isAntigravityTranscript(filePath)) {
      return this.readAntigravityTranscript(filePath, cursor);
    }
    return this.readGeminiCliSession(filePath, cursor);
  }

  private isAntigravityTranscript(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    const root = path.resolve(this.antigravityBrainDir);
    const suffix = `${path.sep}.system_generated${path.sep}logs${path.sep}transcript.jsonl`;
    return resolved.startsWith(`${root}${path.sep}`) && resolved.endsWith(suffix);
  }

  private isGeminiCliChat(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    const root = path.resolve(this.geminiCliTmpDir);
    const base = path.basename(resolved);
    return (
      resolved.startsWith(`${root}${path.sep}`) &&
      resolved.includes(`${path.sep}chats${path.sep}`) &&
      base.startsWith('session-') &&
      base.endsWith('.json')
    );
  }

  /** 读取 Antigravity transcript.jsonl 增量 */
  private async readAntigravityTranscript(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    const { lines, nextByteOffset, inode, reset } = await readJsonlIncremental(
      filePath,
      cursor,
    );

    const externalSessionId = extractAntigravitySessionId(
      filePath,
      this.antigravityBrainDir,
    );
    const messages: SessionMessage[] = [];

    for (const line of lines) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const timestamp = normalizeTimestamp(record.created_at);

      if (record.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT') {
        const raw = typeof record.content === 'string' ? record.content : '';
        const cleaned = extractUserRequestText(raw);
        if (cleaned) {
          messages.push({
            role: 'user',
            content: cleaned,
            ...(timestamp ? { timestamp } : {}),
          });
        }
        continue;
      }

      if (record.type === 'PLANNER_RESPONSE' && record.source === 'MODEL') {
        // 只保留面向用户的最终回复 content，跳过模型内部 thinking 与无文本的工具调度步
        const content =
          typeof record.content === 'string' ? record.content.trim() : '';
        if (content) {
          messages.push({
            role: 'assistant',
            content,
            ...(timestamp ? { timestamp } : {}),
          });
        }
      }
    }

    const prevSeq = reset ? 0 : (cursor?.seq ?? 0);
    const nextSeq = messages.length > 0 ? prevSeq + 1 : prevSeq;

    return {
      messages,
      externalSessionId,
      nextCursor: {
        inode,
        byteOffset: nextByteOffset,
        seq: nextSeq,
        externalSessionId,
      },
    };
  }

  /** 读取 Gemini CLI session-*.json 增量 */
  private async readGeminiCliSession(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    const stat = await fs.stat(filePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      sessionId?: string;
      messages?: Array<{
        type?: string;
        role?: string;
        content?: unknown;
        timestamp?: unknown;
      }>;
    };

    const allMsgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    const prevCount = cursor?.lastMessageCount ?? 0;
    const reset =
      !cursor || cursor.inode !== stat.ino || allMsgs.length < prevCount;
    const startIdx = reset ? 0 : prevCount;
    const slice = allMsgs.slice(startIdx);

    const messages: SessionMessage[] = [];
    for (const item of slice) {
      const roleToken = item.type ?? item.role;
      const role =
        roleToken === 'user'
          ? 'user'
          : roleToken === 'gemini' ||
              roleToken === 'model' ||
              roleToken === 'assistant'
            ? 'assistant'
            : null;
      if (!role) continue;

      const text =
        typeof item.content === 'string'
          ? item.content.trim()
          : Array.isArray(item.content)
            ? item.content
                .map((part) =>
                  typeof part === 'object' && part !== null && 'text' in part
                    ? String((part as { text?: unknown }).text ?? '')
                    : '',
                )
                .join('\n')
                .trim()
            : '';

      if (!text) continue;
      const timestamp = normalizeTimestamp(item.timestamp);
      messages.push({
        role,
        content: text,
        ...(timestamp ? { timestamp } : {}),
      });
    }

    const externalSessionId =
      (typeof parsed.sessionId === 'string' && parsed.sessionId.trim()) ||
      path.basename(filePath, '.json');

    const prevSeq = reset ? 0 : (cursor?.seq ?? 0);
    const nextSeq = messages.length > 0 ? prevSeq + 1 : prevSeq;

    return {
      messages,
      externalSessionId,
      nextCursor: {
        inode: stat.ino,
        byteOffset: stat.size,
        seq: nextSeq,
        externalSessionId,
        lastMessageCount: allMsgs.length,
      },
    };
  }
}

function extractAntigravitySessionId(
  filePath: string,
  brainDir: string,
): string {
  const rel = path.relative(path.resolve(brainDir), path.resolve(filePath));
  const firstSegment = rel.split(path.sep)[0];
  return firstSegment && firstSegment !== '..'
    ? firstSegment
    : path.basename(path.dirname(path.dirname(path.dirname(filePath))));
}

/** 从 Antigravity USER_INPUT 中剥离系统注入标签，仅提取用户真实输入文本 */
function extractUserRequestText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match && match[1]) {
    return match[1].trim();
  }

  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}
