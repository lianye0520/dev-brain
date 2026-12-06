/**
 * 会话增量分块器（Distillation Step 1）。
 * 将来自不同 Coding Agent 或手动投喂的增量段按所属会话分组排序，
 * 并按照 Token 预算在「消息轮次边界」切分成适合大模型单次处理的片段（Chunk），
 * 同时对单条超长消息做安全截断，防止巨型日志打爆上下文窗口。
 */
import type { SessionMessage, SessionSource } from '@devbrain/shared';

/** 传入蒸馏流水线的单条会话增量段 */
export interface DistillSegmentInput {
  id: string;
  source: SessionSource;
  externalSessionId: string;
  seq: number;
  projectName: string | null;
  capturedAt: string;
  messages: SessionMessage[];
}

/** 切片后喂给降噪模型处理的上下文块 */
export interface SessionChunk {
  chunkId: string;
  source: SessionSource;
  externalSessionId: string;
  projectName: string | null;
  segmentIds: string[];
  capturedAtRange: {
    start: string;
    end: string;
  };
  formattedTranscript: string;
  estimatedTokens: number;
}

/**
 * 粗略估算中英混排与代码文本的 Token 数。
 * 按平均 2.5 个字符 ≈ 1 Token 的保守比例估算，宁可略高也不轻易超窗。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 2.5);
}

/**
 * 将未蒸馏的会话增量段按会话分组并切分为不超过 maxChunkTokens 的上下文块。
 */
export function chunkSessionSegments(
  segments: DistillSegmentInput[],
  maxChunkTokens = 6000,
): SessionChunk[] {
  if (segments.length === 0) {
    return [];
  }

  // 1. 按 (source, externalSessionId) 归组，保证同一对话的上下文连续
  const grouped = new Map<string, DistillSegmentInput[]>();
  for (const seg of segments) {
    const key = `${seg.source}::${seg.externalSessionId}`;
    const list = grouped.get(key) ?? [];
    list.push(seg);
    grouped.set(key, list);
  }

  const chunks: SessionChunk[] = [];
  const singleMsgMaxTokens = Math.max(200, Math.floor(maxChunkTokens * 0.8));

  for (const group of grouped.values()) {
    const sorted = [...group].sort((a, b) => {
      const timeCmp = a.capturedAt.localeCompare(b.capturedAt);
      return timeCmp !== 0 ? timeCmp : a.seq - b.seq;
    });

    const first = sorted[0]!;
    const projectName =
      sorted.find((s) => s.projectName)?.projectName ?? null;

    let partIndex = 0;
    let currentLines: string[] = [];
    let currentTokens = 0;
    let currentSegmentIds = new Set<string>();
    let rangeStart = first.capturedAt;
    let rangeEnd = first.capturedAt;

    const flushChunk = () => {
      if (currentLines.length === 0) return;
      const body = currentLines.join('\n\n');
      chunks.push({
        chunkId: `${first.source}:${first.externalSessionId}#${partIndex}`,
        source: first.source,
        externalSessionId: first.externalSessionId,
        projectName,
        segmentIds: [...currentSegmentIds],
        capturedAtRange: { start: rangeStart, end: rangeEnd },
        formattedTranscript: body,
        estimatedTokens: estimateTokens(body),
      });
      partIndex += 1;
      currentLines = [];
      currentTokens = 0;
      currentSegmentIds = new Set<string>();
    };

    for (const seg of sorted) {
      for (const msg of seg.messages) {
        const formattedMsg = formatMessage(msg, singleMsgMaxTokens);
        const msgTokens = estimateTokens(formattedMsg);

        // 在消息边界切分：如果加上这条消息会超出预算且当前块已有内容，先封存当前块
        if (currentLines.length > 0 && currentTokens + msgTokens > maxChunkTokens) {
          flushChunk();
          rangeStart = seg.capturedAt;
        }

        if (currentLines.length === 0) {
          rangeStart = seg.capturedAt;
        }
        rangeEnd = seg.capturedAt;

        currentLines.push(formattedMsg);
        currentTokens += msgTokens;
        currentSegmentIds.add(seg.id);
      }
    }

    flushChunk();
  }

  // 按时间起点排序返回，确保后续步骤的滚动处理顺序稳定
  return chunks.sort((a, b) =>
    a.capturedAtRange.start.localeCompare(b.capturedAtRange.start),
  );
}

function formatMessage(msg: SessionMessage, maxTokens: number): string {
  const roleTag = msg.toolName ? `${msg.role}:${msg.toolName}` : msg.role;
  const maxChars = Math.floor(maxTokens * 2.5);
  let content = msg.content.trim();
  if (content.length > maxChars) {
    const half = Math.floor(maxChars / 2) - 20;
    content = `${content.slice(0, half)}\n...[truncated ${content.length - maxChars} chars]...\n${content.slice(-half)}`;
  }
  return `[${roleTag}] ${content}`;
}
