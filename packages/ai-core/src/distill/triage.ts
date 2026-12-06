/**
 * 价值过滤与降噪阶段（Distillation Step 2，使用高性价比 FAST_MODEL）。
 * 负责识别并剔除 Coding Agent 对话里的寒暄、简单查语法和未收敛的报错试错，
 * 只提取真正值得沉淀的业务难题、方案取舍、架构认知或新学知识点，
 * 同时为跨批次/跨天续聊的会话维护压缩后的滚动摘要（rollingSummary）。
 */
import { z } from 'zod';
import { CardCategorySchema } from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import type { SessionChunk } from './chunker.js';

/** 降噪阶段提取出的单条高价值素材 */
export const ValuableHighlightSchema = z.object({
  topic: z.string().min(1),
  categoryHint: CardCategorySchema,
  keyPoints: z.array(z.string()),
  evidenceSummary: z.string().min(1),
});
export type ValuableHighlight = z.infer<typeof ValuableHighlightSchema>;

/** 降噪阶段结构化输出契约 */
export const TriageResultSchema = z.object({
  hasValue: z.boolean(),
  discardReason: z.string().optional(),
  valuableHighlights: z.array(ValuableHighlightSchema),
  updatedRollingSummary: z.string(),
});
export type TriageResult = z.infer<typeof TriageResultSchema>;

const TRIAGE_SYSTEM_PROMPT = `你是 DevBrain 的研发信息降噪助手。
你的任务是阅读一段编码 Agent 会话或技术学习记录，判断其中是否包含值得长期沉淀的内容，并过滤噪音。

【应丢弃的噪音（hasValue = false）】
- 寒暄、确认收到、简单的命令/语法查询（如“ls 怎么按时间排序”）
- 尚未收敛、没有得出有效结论的纯报错贴图或盲目试错过程

【应保留的高价值内容（hasValue = true）】
- 经过多轮排查或讨论才收敛的疑难 Bug 根因与解决思路
- 真实业务需求中的架构设计、技术选型与权衡（归为 career）
- 复盘可复用的工程方案、踩坑总结、或系统学习的后端/全栈知识点（归为 knowledge）

请同时输出一份不超过 300 字的 updatedRollingSummary，总结本会话到目前为止的背景与核心进展，供后续续聊批次衔接上下文。
全部输出使用简洁准确的中文。`;

/**
 * 对单个上下文块执行降噪与价值筛选，并将耗时与 Token 写入 TraceRecorder。
 */
export async function runChunkTriage(params: {
  chunk: SessionChunk;
  priorRollingSummary?: string;
  gateway: LlmGateway;
  trace: TraceRecorder;
}): Promise<{ result: TriageResult; usage: TokenUsage; modelId: string }> {
  const { chunk, priorRollingSummary, gateway, trace } = params;
  const startedAt = Date.now();

  const promptParts = [
    `来源: ${chunk.source} | 会话ID: ${chunk.externalSessionId} | 项目: ${chunk.projectName ?? '未知'}`,
    `时间范围: ${chunk.capturedAtRange.start} ~ ${chunk.capturedAtRange.end}`,
    priorRollingSummary
      ? `前序上下文摘要（同一会话上一批进展）:\n${priorRollingSummary}`
      : null,
    `本批对话内容:\n${chunk.formattedTranscript}`,
  ].filter(Boolean);

  const prompt = promptParts.join('\n\n');

  try {
    const { object, usage, modelId } = await gateway.generateStructured({
      role: 'fast',
      system: TRIAGE_SYSTEM_PROMPT,
      prompt,
      schema: TriageResultSchema,
      schemaName: 'SessionChunkTriage',
    });

    await trace.recordStep({
      stepName: 'distill.triage',
      toolName: chunk.source,
      inputSummary: summarizeText(
        `${chunk.chunkId} (${chunk.estimatedTokens} est tokens)`,
      ),
      outputSummary: summarizeText(
        object.hasValue
          ? `保留 ${object.valuableHighlights.length} 条高价值亮点: ${object.valuableHighlights.map((h) => h.topic).join(' / ')}`
          : `判定为噪音跳过: ${object.discardReason ?? '无有效结论'}`,
      ),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });

    return { result: object, usage, modelId };
  } catch (error) {
    await trace.recordStep({
      stepName: 'distill.triage',
      toolName: chunk.source,
      inputSummary: summarizeText(chunk.chunkId),
      outputSummary: summarizeText(
        error instanceof Error ? error.message : String(error),
      ),
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - startedAt,
      status: 'failed',
    });
    throw error;
  }
}
