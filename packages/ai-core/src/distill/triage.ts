/**
 * 价值过滤与降噪阶段（Distillation Step 2，使用高性价比 FAST_MODEL）。
 * 负责识别并剔除 Coding Agent 对话里的寒暄、简单查语法和未收敛的报错试错，
 * 只提取真正值得沉淀的业务难题、方案取舍、架构认知或新学知识点，
 * 同时为跨批次/跨天续聊的会话维护压缩后的滚动摘要（rollingSummary）。
 */
import { z } from 'zod';
import {
  CardCategorySchema,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type KnowledgeCategoryConfig,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import type { SessionChunk } from './chunker.js';

/** 解析当前有效（未归档）的分类目录列表 */
function resolveActiveCategories(
  categories?: KnowledgeCategoryConfig[],
): KnowledgeCategoryConfig[] {
  const active = (categories ?? DEFAULT_KNOWLEDGE_CATEGORIES).filter(
    (c) => !c.archived,
  );
  return active.length > 0
    ? active
    : DEFAULT_KNOWLEDGE_CATEGORIES.filter((c) => !c.archived);
}

/** 根据有效目录构造带 z.enum 约束的 category 字段校验器（供结构化输出强制选值） */
function createAllowedSlugSchema(allowedSlugs: string[]) {
  if (allowedSlugs.length === 0) {
    return CardCategorySchema;
  }
  return z.enum(allowedSlugs as [string, ...string[]]);
}

/**
 * 降噪阶段提取出的单条高价值素材。
 * 工程护栏：对 OpenAI-Compatible 推理/轻量模型（如 DeepSeek 系列），模型有时会省略嵌套子字段或返回空数组，
 * 因此对可由上下文兜底的字段提供 `.default(...)`，避免合法语义输出因局部缺字段被 Zod 拒绝。
 */
export const ValuableHighlightSchema = z.object({
  topic: z.string().min(1).describe('高价值主题标题'),
  categoryHint: CardCategorySchema.describe('建议分类目录 slug'),
  keyPoints: z.array(z.string()).default([]).describe('核心要点列表'),
  evidenceSummary: z
    .string()
    .default('')
    .describe('来自原文的事实依据简述，可留空由要点兜底'),
});
export type ValuableHighlight = z.infer<typeof ValuableHighlightSchema>;

/** 降噪阶段结构化输出契约（discardReason 与 matchedAutoExcludedRule 允许 null/undefined 以兼容不同模型） */
export const TriageResultSchema = z.object({
  hasValue: z.boolean(),
  discardReason: z.string().nullish(),
  matchedAutoExcludedRule: z.string().nullish(),
  valuableHighlights: z.array(ValuableHighlightSchema).default([]),
  updatedRollingSummary: z.string().default(''),
});
export type TriageResult = z.infer<typeof TriageResultSchema>;

/**
 * 按当前有效大目录构造动态降噪结构化契约，把 categoryHint 收敛到用户配置目录内。
 */
export function createTriageResultSchema(allowedSlugs: string[]) {
  const slugEnum = createAllowedSlugSchema(allowedSlugs);
  const dynamicHighlight = z.object({
    topic: z.string().min(1).describe('高价值主题标题'),
    categoryHint: slugEnum.describe(
      `建议分类目录，只能从 [${allowedSlugs.join(', ')}] 中选一个`,
    ),
    keyPoints: z.array(z.string()).default([]).describe('核心要点列表'),
    evidenceSummary: z
      .string()
      .default('')
      .describe('来自原文的事实依据简述，可留空由要点兜底'),
  });
  return z.object({
    hasValue: z.boolean(),
    discardReason: z.string().nullish(),
    matchedAutoExcludedRule: z
      .string()
      .nullish()
      .describe('若因命中【AI 自进化排除主题】而被跳过，填对应的规则原文；否则留空/null'),
    valuableHighlights: z.array(dynamicHighlight).default([]),
    updatedRollingSummary: z.string().default(''),
  });
}

/**
 * 基于用户自定义「目录即提示词（Directory-as-Prompt）」与语义排除主题列表（区分手动与 AI 自进化）动态生成降噪系统提示词。
 */
export function buildTriageSystemPrompt(
  categories: KnowledgeCategoryConfig[],
  excludedTopics: string[] = [],
  autoLearnedExcludedTopics: string[] = [],
): string {
  const active = resolveActiveCategories(categories);
  const categoryGuide = active
    .map((cat) => `- \`${cat.slug}\`（${cat.name}）：${cat.description}`)
    .join('\n');

  const cleanExcluded = excludedTopics.map((t) => t.trim()).filter(Boolean);
  const cleanAutoExcluded = autoLearnedExcludedTopics
    .map((t) => t.trim())
    .filter(Boolean);

  const exclusionLines: string[] = [];
  if (cleanExcluded.length > 0) {
    exclusionLines.push(
      ...cleanExcluded.map((topic) => `- [手动排除] ${topic}`),
    );
  }
  if (cleanAutoExcluded.length > 0) {
    exclusionLines.push(
      ...cleanAutoExcluded.map((topic) => `- [AI 自进化排除] ${topic}`),
    );
  }

  const exclusionSection =
    exclusionLines.length > 0
      ? `\n【用户明确排除的主题（最高优先级，命中即跳过）】\n以下主题不参与蒸馏进日常简报与知识库（即使技术质量很高也不得提取）：\n${exclusionLines.join('\n')}\n规则：\n- 若整段对话主要属于上述任一排除主题，必须直接判定 hasValue = false，valuableHighlights = []，并在 discardReason 中写明「命中排除主题：<对应主题>」；\n- 若命中的是带 [AI 自进化排除] 标记的规则，务必同时把对应规则原文填入 matchedAutoExcludedRule 字段，方便用户在运行追踪中审计纠偏；\n- 若同一长会话中混有排除主题与无关的常规工程讨论，只提取与排除主题无关的常规工程亮点，严禁提取任何属于排除主题的内容。\n`
      : '';

  return `你是 DevBrain 的研发信息降噪助手。
你的任务是阅读一段编码 Agent 会话或技术学习记录，判断其中是否包含值得长期沉淀的内容，并过滤噪音。

【应丢弃的噪音（hasValue = false）】
- 寒暄、确认收到、简单的命令/语法查询（如“ls 怎么按时间排序”）
- 尚未收敛、没有得出有效结论的纯报错贴图或盲目试错过程
${exclusionSection}
【应保留的高价值内容与推荐大目录（hasValue = true）】
请根据以下用户定义的大目录职责说明，为每条亮点选择最匹配的 categoryHint（只能从列出的英文 slug 中选取）：
${categoryGuide}

请同时输出一份不超过 300 字的 updatedRollingSummary，总结本会话到目前为止的背景与核心进展，供后续续聊批次衔接上下文。
全部输出使用简洁准确的中文。`;
}

/**
 * 对单个上下文块执行降噪与价值筛选，并将耗时与 Token 写入 TraceRecorder。
 */
export async function runChunkTriage(params: {
  chunk: SessionChunk;
  priorRollingSummary?: string;
  categories?: KnowledgeCategoryConfig[];
  excludedTopics?: string[];
  autoLearnedExcludedTopics?: string[];
  gateway: LlmGateway;
  trace: TraceRecorder;
}): Promise<{ result: TriageResult; usage: TokenUsage; modelId: string }> {
  const {
    chunk,
    priorRollingSummary,
    excludedTopics,
    autoLearnedExcludedTopics = [],
    gateway,
    trace,
  } = params;
  const activeCategories = resolveActiveCategories(params.categories);
  const allowedSlugs = activeCategories.map((c) => c.slug);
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
      system: buildTriageSystemPrompt(
        activeCategories,
        excludedTopics,
        autoLearnedExcludedTopics,
      ),
      prompt,
      schema: createTriageResultSchema(allowedSlugs),
      schemaName: 'SessionChunkTriage',
    });

    // 兜底归一化：若外部兼容模型省略了 evidenceSummary，自动用 keyPoints 或 topic 补齐供后续抽象阶段引用
    const normalizedResult: TriageResult = {
      ...object,
      valuableHighlights: object.valuableHighlights.map((h) => ({
        ...h,
        evidenceSummary:
          h.evidenceSummary.trim() || h.keyPoints.join('；') || h.topic,
      })),
    };

    // 识别是否因「AI 自进化排除规则」被跳过，若是则以专用 stepName 透明记入追踪，方便防误杀回看
    const matchedAutoRule = resolveMatchedAutoRule(
      normalizedResult,
      autoLearnedExcludedTopics,
    );
    const isAutoIntercepted =
      !normalizedResult.hasValue && Boolean(matchedAutoRule);
    const transcriptPreview = chunk.formattedTranscript
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    await trace.recordStep({
      stepName: isAutoIntercepted
        ? 'distill.triage.auto_intercepted'
        : 'distill.triage',
      toolName: chunk.source,
      inputSummary: summarizeText(
        isAutoIntercepted
          ? `${chunk.chunkId} | 摘要: ${transcriptPreview}`
          : `${chunk.chunkId} (${chunk.estimatedTokens} est tokens)`,
      ),
      outputSummary: summarizeText(
        normalizedResult.hasValue
          ? `保留 ${normalizedResult.valuableHighlights.length} 条高价值亮点: ${normalizedResult.valuableHighlights.map((h) => h.topic).join(' / ')}`
          : isAutoIntercepted
            ? `[自进化规则拦截: ${matchedAutoRule}] ${normalizedResult.discardReason ?? '命中自进化排除主题'}`
            : `判定为噪音跳过: ${normalizedResult.discardReason ?? '无有效结论'}`,
      ),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });

    return { result: normalizedResult, usage, modelId };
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

function resolveMatchedAutoRule(
  result: TriageResult,
  autoLearnedExcludedTopics: string[],
): string | null {
  const cleanRules = autoLearnedExcludedTopics.map((r) => r.trim()).filter(Boolean);
  if (cleanRules.length === 0) return null;

  const explicit = result.matchedAutoExcludedRule?.trim();
  if (explicit) {
    return explicit;
  }
  const reason = result.discardReason?.trim() ?? '';
  if (!reason) return null;
  for (const rule of cleanRules) {
    if (reason.toLowerCase().includes(rule.toLowerCase())) {
      return rule;
    }
  }
  return null;
}
