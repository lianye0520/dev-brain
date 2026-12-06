/**
 * Codex 本地会话日志适配器（CodexAdapter）。
 * 对应 ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl 明文日志：
 * - 从 session_meta 提取真实 session_id 与工作目录名作为 projectName；
 * - 从 response_item 提取 user / assistant 对话与截断后的 function_call_output 工具输出；
 * - 主动跳过冗长的 developer 系统提示词与冗余事件，若无 response_item 则降级读取 event_msg。
 */
import path from 'node:path';
import type { SessionMessage } from '@devbrain/shared';
import {
  readJsonlIncremental,
  truncateToolOutput,
  walkFiles,
  type AdapterReadResult,
  type CollectorAdapter,
  type FileCursor,
} from './types.js';

export class CodexAdapter implements CollectorAdapter {
  readonly name = 'codex';
  readonly source = 'codex' as const;

  constructor(
    private readonly sessionsDir: string,
    private readonly maxToolOutputChars = 1200,
  ) {}

  watchPaths(): string[] {
    return [this.sessionsDir];
  }

  matchesFile(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    const root = path.resolve(this.sessionsDir);
    return (
      resolved.startsWith(`${root}${path.sep}`) &&
      resolved.endsWith('.jsonl')
    );
  }

  async discoverFiles(): Promise<string[]> {
    return walkFiles(this.sessionsDir, (fullPath) =>
      fullPath.endsWith('.jsonl'),
    );
  }

  async readIncremental(
    filePath: string,
    cursor?: FileCursor,
  ): Promise<AdapterReadResult> {
    const { lines, nextByteOffset, inode, reset } = await readJsonlIncremental(
      filePath,
      cursor,
    );

    let externalSessionId =
      (!reset && cursor?.externalSessionId) ||
      deriveFallbackSessionId(filePath);
    let projectName = !reset ? cursor?.projectName : undefined;

    const responseMessages: SessionMessage[] = [];
    const fallbackEventMessages: SessionMessage[] = [];

    for (const line of lines) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const timestamp = normalizeTimestamp(record.timestamp);
      const recordType = record.type;
      const payload = asRecord(record.payload);
      if (!payload) continue;

      if (recordType === 'session_meta') {
        const metaId =
          asNonEmptyString(payload.session_id) ?? asNonEmptyString(payload.id);
        if (metaId) {
          externalSessionId = metaId;
        }
        const cwd = asNonEmptyString(payload.cwd);
        if (cwd) {
          const base = path.basename(cwd);
          if (base && base !== '/') {
            projectName = base;
          }
        }
        continue;
      }

      if (recordType === 'response_item') {
        const payloadType = payload.type;

        if (payloadType === 'message') {
          const role = payload.role;
          // 跳过 developer / system 指令噪音，只保留真实问答与工具输出
          if (role !== 'user' && role !== 'assistant') {
            continue;
          }
          const text = extractCodexContentText(payload.content);
          if (text) {
            responseMessages.push({
              role,
              content: text,
              ...(timestamp ? { timestamp } : {}),
            });
          }
          continue;
        }

        if (payloadType === 'function_call_output') {
          const rawOutput =
            typeof payload.output === 'string'
              ? payload.output
              : payload.output != null
                ? JSON.stringify(payload.output)
                : '';
          if (rawOutput.trim()) {
            const { text, truncated } = truncateToolOutput(
              rawOutput,
              this.maxToolOutputChars,
            );
            responseMessages.push({
              role: 'tool',
              content: text,
              toolName: asNonEmptyString(payload.name) ?? 'codex_tool',
              ...(truncated ? { truncated: true } : {}),
              ...(timestamp ? { timestamp } : {}),
            });
          }
          continue;
        }
      }

      if (recordType === 'event_msg') {
        const evtType = payload.type;
        if (evtType === 'user_message' || evtType === 'agent_message') {
          const text = asNonEmptyString(payload.message);
          if (text) {
            fallbackEventMessages.push({
              role: evtType === 'user_message' ? 'user' : 'assistant',
              content: text,
              ...(timestamp ? { timestamp } : {}),
            });
          }
        }
      }
    }

    // 优先采用 response_item，避免与同一轮次的 event_msg 重复采集
    const messages =
      responseMessages.length > 0 ? responseMessages : fallbackEventMessages;

    const prevSeq = reset ? 0 : (cursor?.seq ?? 0);
    const nextSeq = messages.length > 0 ? prevSeq + 1 : prevSeq;

    return {
      messages,
      externalSessionId,
      projectName,
      nextCursor: {
        inode,
        byteOffset: nextByteOffset,
        seq: nextSeq,
        externalSessionId,
        projectName,
      },
    };
  }
}

function deriveFallbackSessionId(filePath: string): string {
  return path.basename(filePath, '.jsonl');
}

function extractCodexContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item.trim());
      continue;
    }
    const obj = asRecord(item);
    if (!obj) continue;
    const text = asNonEmptyString(obj.text);
    if (text) {
      parts.push(text);
    }
  }
  return parts.join('\n').trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}
