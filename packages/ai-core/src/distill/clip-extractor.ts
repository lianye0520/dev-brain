/**
 * 浏览器划词快车道智能提炼器（Clip Fast-Track Extractor，Phase 6G / v1.3 智能拆卡升级）。
 * 与聊天会话蒸馏流水线不同，划词文本已经经过用户主动筛选，因此直接跳过聊天降噪（Triage），
 * 单次调用大模型按现有知识大目录（Directory-as-Prompt）自动识别主题边界：
 * - 同主题内容聚合为 1 张结构化专题卡片；
 * - 明显无关的多个专题（例如一口气划选 Redis + MySQL + TCP 多道八股题）自动拆分为 2~8 张独立草稿卡片，
 *   各自匹配目录与规范化标签，供后续分簇编译准确落位到各自的 Wiki 词条。
 */
import { z } from 'zod';
import {
  CardCategorySchema,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type BriefingStyleConfig,
  type CardCategory,
  type KnowledgeCategoryConfig,
  type SourceRef,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import {
  formatBriefingStylePrompt,
  type DraftCardCandidate,
} from './abstractor.js';

const FALLBACK_CLIP_TEMPLATE =
  '## 核心结论\n\n## 关键原理与细节\n\n## 易错点与适用场景';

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

/** 根据当前活跃大目录动态构建单卡提炼 Zod 契约 */
export function createClipCardSchema(allowedSlugs: string[]) {
  const categorySchema =
    allowedSlugs.length > 0
      ? z.enum(allowedSlugs as [string, ...string[]])
      : CardCategorySchema;

  return z.object({
    category: categorySchema.describe(
      `最匹配的知识大目录 slug，只能从 [${allowedSlugs.join(', ')}] 中选择`,
    ),
    title: z
      .string()
      .min(1)
      .describe('简明有辨识度的中文标题（如为八股/问答，清晰点明核心考点）'),
    summary: z
      .string()
      .min(1)
      .describe('1~2 句话讲清核心结论或答题主干，便于手机快速扫读'),
    contentMd: z
      .string()
      .min(1)
      .describe('结构化 Markdown 正文，按目录模板或问答要点组织'),
    tags: z
      .array(z.string())
      .default([])
      .describe(
        '2~5 个规范化主题标签（优先小写英文技术名词如 redis、mysql、jvm、network，便于同类题目自动聚类合并到同一篇 Wiki）',
      ),
    redactionWarnings: z
      .array(z.string())
      .default([])
      .describe('如文本中疑似包含公司内部代号/内网域名/密钥，列出提醒词，无则留空'),
  });
}

/** 根据当前活跃大目录动态构建智能拆卡 Zod 契约（同主题聚合成 1 张，多无关主题拆分为多张，上限 8 张） */
export function createClipCardsSchema(allowedSlugs: string[]) {
  return z.object({
    cards: z
      .array(createClipCardSchema(allowedSlugs))
      .min(1)
      .max(8)
      .describe(
        '按主题边界整理出的 1~8 张结构化卡片：同一专题合并为 1 张，明显无关的不同技术主题拆分为多张独立卡片',
      ),
  });
}

/** 构建划词快车道系统提示词（按 Directory-as-Prompt 动态生成） */
export function buildClipExtractorSystemPrompt(
  categories: KnowledgeCategoryConfig[],
  briefingStyle?: BriefingStyleConfig,
): string {
  const active = resolveActiveCategories(categories);
  const categorySpecs = active
    .map((cat) => {
      const tmpl = cat.templateHint?.trim() || FALLBACK_CLIP_TEMPLATE;
      const indentedTmpl = tmpl
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n');
      return `- category = "${cat.slug}"（${cat.name}）：${cat.description}\n  推荐正文骨架：\n${indentedTmpl}`;
    })
    .join('\n\n');

  const styleGuide = formatBriefingStylePrompt(briefingStyle);

  return `你是 DevBrain 的划词知识整理专家。
用户正在浏览技术博客、面试八股或飞书文档，并主动划选了一段高价值学习内容，希望立刻沉淀为结构清晰、便于复盘和后续聚合编译进 Wiki 的草稿卡片。

【智能拆卡与主题聚合铁律】
1. **同主题聚合为 1 张**：如果划选内容围绕同一个技术专题（例如多道同属 Redis 缓存/持久化/集群的八股题，或一篇完整文章的多个小节），请整理合并为 **1 张** 体系化卡片，不要过度拆碎。
2. **跨无关主题自动拆多卡**：如果用户一次性划选了多个明显不相关的知识点或面试题（例如同时包含 Redis 缓存雪崩、MySQL 索引下推、TCP 三次握手），**务必按独立主题拆分为多张卡片（最多 8 张）**，每张卡片各自选择最匹配的 category 和专属 tags，避免大杂烩污染知识分类。
3. 每张卡片都必须完整保留对应原文的核心事实、原理细节与结论，不要因为拆卡而丢弃要点。

【脱敏与抽象铁律（最高优先级）】
1. 绝不原样输出疑似公司内部项目代号、私有业务表名、内网地址或密钥；若文本中出现可疑敏感信息，请抽象替换并将可疑词条填入 redactionWarnings。
2. 忠实保留原划词内容的核心技术事实、原理细节、对比维度与踩坑结论，不要编造原文未提及的数据或结论。

【目录分类与正文组织规范】
请根据以下活跃知识大目录的说明，全自动选择最合适的 category：

${categorySpecs}

【八股 / 学习摘录整理要求】
1. 若划词内容是面试题/八股问答（包含问题与解答），标题应清晰点明主题与考点，正文使用清晰的二级/三级标题与要点列表呈现：核心答案、底层原理、对比取舍或面试追问要点，去除网页复制带来的多余序号、广告语与杂乱空行。
2. tags 请提炼 2~5 个稳定、规范的领域/主题标签（优先统一的小写英文技术栈词，例如 redis、mysql、innodb、java-concurrency、jvm、tcp、http、k8s、react、llm），以支持后续把同专题的多道八股自动聚合进同一篇 Wiki 文档。
3. summary 用 1~2 句话概括核心结论，适合手机 10 秒快速复核。
4. 全部使用自然专业的中文输出。

【用户简报写作偏好】
${styleGuide}`;
}

export interface ExtractClipCardParams {
  text: string;
  url?: string;
  pageTitle?: string;
  hintTags?: string[];
  categoryHint?: CardCategory;
  briefingDate: string;
  sourceRef: SourceRef;
  categories?: KnowledgeCategoryConfig[];
  briefingStyle?: BriefingStyleConfig;
  gateway: LlmGateway;
  trace: TraceRecorder;
}

export interface ExtractClipCardsResult {
  cards: DraftCardCandidate[];
  usage: TokenUsage;
  modelId: string;
}

export interface ExtractClipCardResult {
  card: DraftCardCandidate;
  cards: DraftCardCandidate[];
  usage: TokenUsage;
  modelId: string;
}

/**
 * 跳过 Triage 直接将用户划选文本智能提炼为 1~8 张结构化 DraftCardCandidate：
 * 同主题自动合并为 1 张，多无关主题自动拆分为多张独立卡片。
 */
export async function extractClipCards(
  params: ExtractClipCardParams,
): Promise<ExtractClipCardsResult> {
  const {
    text,
    url,
    pageTitle,
    hintTags = [],
    categoryHint,
    briefingDate,
    sourceRef,
    briefingStyle,
    gateway,
    trace,
  } = params;

  const activeCategories = resolveActiveCategories(params.categories);
  const allowedSlugs = activeCategories.map((c) => c.slug);
  const startedAt = Date.now();

  const metaLines = [
    `收录日期：${briefingDate}`,
    pageTitle ? `来源页面标题：${pageTitle}` : null,
    url ? `来源 URL：${url}` : null,
    hintTags.length > 0 ? `用户提示标签：${hintTags.join(', ')}` : null,
    categoryHint && allowedSlugs.includes(categoryHint)
      ? `用户偏好目录提示：${categoryHint}（若内容明显匹配请优先采纳）`
      : null,
  ].filter(Boolean);

  const prompt = `${metaLines.join('\n')}\n\n---\n【用户划选原文】\n${text}`;

  try {
    const { object, usage, modelId } = await gateway.generateStructured({
      role: 'smart',
      system: buildClipExtractorSystemPrompt(activeCategories, briefingStyle),
      prompt,
      schema: createClipCardsSchema(allowedSlugs),
      schemaName: 'WebClipDraftCards',
    });

    const cards: DraftCardCandidate[] = object.cards.map((rawCard) => {
      const normalizedTags = deduplicateTags([...rawCard.tags, ...hintTags]);

      let contentMd = rawCard.contentMd.trim();
      if (url && !contentMd.includes(url)) {
        const sourceLabel = pageTitle?.trim() || url;
        contentMd = `${contentMd}\n\n> 来源：[${sourceLabel}](${url})`;
      }

      return {
        category: rawCard.category,
        title: rawCard.title.trim(),
        summary: rawCard.summary.trim(),
        contentMd,
        tags: normalizedTags,
        sourceRefs: [sourceRef],
        redactionWarnings: rawCard.redactionWarnings
          .map((w) => w.trim())
          .filter(Boolean),
      };
    });

    const summaryList = cards
      .map((c) => `[${c.category}] ${c.title}`)
      .join('；');

    await trace.recordStep({
      stepName: 'clip.extract',
      toolName: modelId,
      inputSummary: summarizeText(
        `${pageTitle ? `[${pageTitle}] ` : ''}${text.slice(0, 140)}`,
      ),
      outputSummary: summarizeText(
        `共拆解提炼 ${cards.length} 张卡片：${summaryList}`,
      ),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs: Date.now() - startedAt,
      status: 'succeeded',
    });

    return { cards, usage, modelId };
  } catch (error) {
    await trace.recordStep({
      stepName: 'clip.extract',
      toolName: null,
      inputSummary: summarizeText(text.slice(0, 140)),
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

/**
 * 兼容包装：返回首张卡片同时透出完整 cards 列表。
 */
export async function extractClipCard(
  params: ExtractClipCardParams,
): Promise<ExtractClipCardResult> {
  const result = await extractClipCards(params);
  return {
    card: result.cards[0]!,
    cards: result.cards,
    usage: result.usage,
    modelId: result.modelId,
  };
}

function deduplicateTags(rawTags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const cleaned = raw.trim().replace(/^#+/, '').toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}
