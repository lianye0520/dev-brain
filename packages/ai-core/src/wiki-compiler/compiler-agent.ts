/**
 * 手写 Tool-Use Wiki 编译 Agent 循环（WikiCompilerAgent）。
 * 负责将人工审阅通过（approved）的草稿卡片和用户的补充备注（userNote），
 * 通过显式的「检索旧库 -> 阅读判断 -> 新建或增量合并词条」多轮工具调用循环写入 Wiki 仓库。
 *
 * 工程护栏：
 * - 最大步数限制（默认 12 步）与总 Token 预算上限（默认 80,000 tokens），防止模型死循环烧钱；
 * - 工具校验或参数出错时不直接崩溃，而是把错误信息回传给模型让其在下一轮自我修正；
 * - 若模型未写入任何页面就企图结束，自动给出一次纠偏提示；
 * - 任一不可恢复异常都会向上抛出，由服务端触发 WikiStore.resetWorkspace() 清理脏工作区。
 */
import type { CoreMessage, ToolResultPart } from 'ai';
import {
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type CardCategory,
  type KnowledgeCategoryConfig,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import { summarizeText, type TokenUsage, type TraceRecorder } from '../trace.js';
import {
  createWikiAiTools,
  dispatchWikiTool,
  type WikiToolBackend,
  type WikiToolScopeOptions,
} from './tools.js';

/** 传入编译 Agent 的单张已审阅卡片 */
export interface CompileCardInput {
  id: string;
  category: CardCategory;
  title: string;
  summary: string;
  contentMd: string;
  tags: string[];
  userNote: string | null;
  briefingDate: string;
}

/** Wiki 编译循环运行配置 */
export interface WikiCompilerOptions {
  maxSteps?: number;
  maxTotalTokens?: number;
}

/** 分簇编译上下文（由服务端按目录与共享标签聚类后透传，引导 Agent 聚合沉淀） */
export interface WikiCompileClusterContext {
  clusterIndex: number;
  totalClusters: number;
  topicLabel: string;
  sharedTags: string[];
}

/** 编译完成输出 */
export interface WikiCompileResult {
  commitSummary: string;
  mutatedPaths: string[];
  totalUsage: TokenUsage;
  stepsExecuted: number;
}

/** 达到最大循环步数仍未收敛时抛出 */
export class WikiCompilerMaxStepsError extends Error {
  constructor(maxSteps: number) {
    super(`WikiCompilerAgent exceeded maximum steps (${maxSteps})`);
    this.name = 'WikiCompilerMaxStepsError';
  }
}

/** 超出单次编译 Token 预算时抛出 */
export class WikiCompilerBudgetError extends Error {
  constructor(totalTokens: number, maxTotalTokens: number) {
    super(
      `WikiCompilerAgent exceeded token budget (${totalTokens} > ${maxTotalTokens})`,
    );
    this.name = 'WikiCompilerBudgetError';
  }
}

/**
 * 基于用户当前配置的大目录列表动态生成 Wiki 编译系统提示词。
 * 区分活跃目录（允许 create_page 新建）与已归档目录（只可读/更新旧页，禁止新建）。
 */
export function buildCompilerSystemPrompt(
  categories: KnowledgeCategoryConfig[],
): string {
  const effective =
    categories.length > 0 ? categories : DEFAULT_KNOWLEDGE_CATEGORIES;
  const active = effective.filter((c) => !c.archived);
  const archived = effective.filter((c) => c.archived);

  const activeDirList = (active.length > 0 ? active : effective)
    .map((c) => `- \`${c.slug}/<slug>.md\`（${c.name}）：${c.description}`)
    .join('\n');

  const archivedNote =
    archived.length > 0
      ? `\n已归档目录（只可 read_page / update_page 历史词条，禁止 create_page 新建）：${archived.map((c) => `\`${c.slug}/\``).join('、')}`
      : '';

  return `你是 DevBrain LLM-Wiki 的知识库编译 Agent。
你的职责是把用户已经审阅拍板的卡片沉淀进结构化 Markdown 知识库中。

【允许写入的知识大目录】
${activeDirList}${archivedNote}

【同类知识点聚合与体系化沉淀铁律（核心要求）】
- **禁止碎片化散落文件**：如果本批有多张卡片属于同一技术专题或关联知识点（例如多道 Redis 缓存/持久化/集群八股题、多道 MySQL 索引/MVCC/锁机制问答、多篇同一框架的实践笔记），**必须优先聚合成 1 篇体系化专题文档**（例如 \`knowledge/redis-core-mechanisms.md\`），在文档内用清晰的 \`##\` / \`###\` 分节组织每道核心问答与原理对比，绝不要为每道小题单独建一个零碎文件。
- **跨天增量融合既有词条**：调用 read_index / search_wiki 发现已有同专题文档时，务必先 read_page 阅读全文，再通过 update_page 将今天的新问答/新细节有机融入对应章节（合并去重、理顺层级），让专题 Wiki 越积越系统。
- **独立主题才建新页**：仅当卡片主题与既有词条以及同批其他卡片都明显独立时，才调用 create_page 创建新文档。
- **规范化 tags**：保持 frontmatter.tags 简洁稳定（如 \`redis\`、\`mysql\`、\`jvm\`），确保后续跨天搜索能够命中同一份专题文档。

【工作流程（务必遵守）】
1. 先调用 read_index 和/或 search_wiki 检查知识库里是否已有相同或高度相关的专题词条。
2. 若发现高度相关的已有词条，先调用 read_page 阅读全文，再决定是调用 update_page 将新知识增量合并进去，还是主题足够独立时调用 create_page 新建词条。
3. 执行 update_page 时：
   - 必须保留原有有价值的历史细节、踩坑结论、原文出处链接与来源；
   - 更新 frontmatter.updated_at 为本次简报日期，并将本次 sources（例如 "briefing-2026-12-06"）去重追加进 frontmatter.sources；
   - 保持 frontmatter.id 与文件路径 slug 完全一致。
4. 如果卡片附带了【用户最高优先级补充备注（userNote）】，其权重高于草稿正文，务必重点融入最终词条的成果或结论中。
5. 你只能通过 create_page / update_page 写入上述配置内大目录下的 \`<category>/<slug>.md\`；严禁尝试修改 index.md 或 log.md（系统会在你完成后自动确定性重建）。
6. 所有卡片均已妥善入库后，停止调用工具，直接用一句简短的中文概括本次入库/更新了哪些内容作为 Git Commit 摘要。`;
}

/**
 * 显式手写的 Tool-Use Wiki 编译 Agent。
 */
export class WikiCompilerAgent {
  private readonly maxSteps: number;
  private readonly maxTotalTokens: number;

  constructor(
    private readonly gateway: LlmGateway,
    options: WikiCompilerOptions = {},
  ) {
    this.maxSteps = options.maxSteps ?? 12;
    this.maxTotalTokens = options.maxTotalTokens ?? 80_000;
  }

  /**
   * 执行多轮编译循环，直到模型完成全部卡片入库或触发步数/Token 保护阈值。
   */
  async compile(params: {
    cards: CompileCardInput[];
    backend: WikiToolBackend;
    categories?: KnowledgeCategoryConfig[];
    trace: TraceRecorder;
    maxSteps?: number;
    maxTotalTokens?: number;
    clusterContext?: WikiCompileClusterContext;
  }): Promise<WikiCompileResult> {
    const { cards, backend, trace } = params;
    if (cards.length === 0) {
      throw new Error('WikiCompilerAgent requires at least one approved card');
    }

    const effectiveMaxSteps = params.maxSteps ?? this.maxSteps;
    const effectiveMaxTokens = params.maxTotalTokens ?? this.maxTotalTokens;

    const configured =
      params.categories && params.categories.length > 0
        ? params.categories
        : DEFAULT_KNOWLEDGE_CATEGORIES;
    const activeSlugs = configured
      .filter((c) => !c.archived)
      .map((c) => c.slug);
    const readableSlugs = Array.from(
      new Set([
        ...configured.map((c) => c.slug),
        ...cards.map((c) => c.category),
      ]),
    );
    const toolScope: WikiToolScopeOptions = {
      activeCategorySlugs:
        activeSlugs.length > 0 ? activeSlugs : readableSlugs,
      readableCategorySlugs: readableSlugs,
    };

    const systemPrompt = buildCompilerSystemPrompt(configured);
    const tools = createWikiAiTools(toolScope);
    const mutatedPaths = new Set<string>();
    const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let nudgedForEmptyWrite = false;

    const messages: CoreMessage[] = [
      {
        role: 'user',
        content: buildCompileUserPrompt(cards, params.clusterContext),
      },
    ];

    // 手写 ReAct / Tool-Use 主循环（核心学习点）：
    // 1) messages 数组承载多轮完整对话轨迹：[user(待入库卡片)] -> [assistant(tool-call)] -> [tool(执行结果或校验报错)] -> ...
    // 2) 每轮通过 gateway.generateToolTurn 仅执行 1 次推理（maxSteps=1），控制权完全掌握在代码手里；
    // 3) 内置四道护栏：Token 预算熔断、空写入纠偏（Nudge）、工具报错回传自纠、最大步数熔断。
    for (let step = 0; step < effectiveMaxSteps; step += 1) {
      const turnStart = Date.now();
      const turn = await this.gateway.generateToolTurn({
        role: 'smart',
        system: systemPrompt,
        messages,
        tools,
      });

      totalUsage.inputTokens += turn.usage.inputTokens;
      totalUsage.outputTokens += turn.usage.outputTokens;

      const combinedTokens = totalUsage.inputTokens + totalUsage.outputTokens;
      await trace.recordStep({
        stepName: 'wiki_compile.llm_turn',
        toolName: turn.modelId,
        inputSummary: summarizeText(
          `${params.clusterContext ? `[簇 ${params.clusterContext.clusterIndex}/${params.clusterContext.totalClusters}: ${params.clusterContext.topicLabel}] ` : ''}turn ${step + 1}/${effectiveMaxSteps}, messages=${messages.length}`,
        ),
        outputSummary: summarizeText(
          turn.toolCalls.length > 0
            ? `请求调用工具: ${turn.toolCalls.map((t) => t.toolName).join(', ')}`
            : `结束循环: ${turn.text || '(empty summary)'}`,
        ),
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
        durationMs: Date.now() - turnStart,
        status: 'succeeded',
      });

      // 护栏 1（成本熔断）：累计 Token 超出预算立即中止，触发上层 resetWorkspace() 回滚半成品
      if (combinedTokens > effectiveMaxTokens) {
        throw new WikiCompilerBudgetError(combinedTokens, effectiveMaxTokens);
      }

      // 终止条件：模型不再请求任何工具调用，说明它认为已经完成全部入库
      if (turn.toolCalls.length === 0) {
        // 护栏 2（空写入纠偏 / Nudge）：防止模型只 read_index / search_wiki 聊了一圈就宣称“完成”却没写盘
        if (mutatedPaths.size === 0) {
          if (!nudgedForEmptyWrite && step + 1 < effectiveMaxSteps) {
            nudgedForEmptyWrite = true;
            if (turn.text) {
              messages.push({ role: 'assistant', content: turn.text });
            }
            messages.push({
              role: 'user',
              content: `你还没有调用 create_page 或 update_page 写入任何词条。请务必先把上述已批准的卡片写入目标大目录（${(toolScope.activeCategorySlugs ?? []).map((s) => `${s}/`).join(' 或 ')}）后再结束。`,
            });
            continue;
          }
          throw new Error(
            'WikiCompilerAgent finished without writing any Wiki page',
          );
        }

        const defaultSummary = `编译入库 ${cards.length} 张卡片 (${[...mutatedPaths].join(', ')})`;
        return {
          commitSummary: turn.text.trim() || defaultSummary,
          mutatedPaths: [...mutatedPaths],
          totalUsage,
          stepsExecuted: step + 1,
        };
      }

      // 将本轮模型产出的文本与 tool-call 消息追加进对话历史，供下一轮与 tool-result 配对
      const assistantParts: Array<
        | { type: 'text'; text: string }
        | {
            type: 'tool-call';
            toolCallId: string;
            toolName: string;
            args: unknown;
          }
      > = [];
      if (turn.text) {
        assistantParts.push({ type: 'text', text: turn.text });
      }
      for (const tc of turn.toolCalls) {
        assistantParts.push({
          type: 'tool-call',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args: tc.args,
        });
      }
      messages.push({ role: 'assistant', content: assistantParts });

      // 护栏 3（报错回传自纠）：逐个执行工具；若发生 Zod 校验错误/路径非法/页面已存在等业务报错，
      // 并不直接 crash 整轮编译，而是把 { ok: false, error } 包装成 tool-result 回喂模型，让它在下一轮自行修正参数。
      const toolResults: ToolResultPart[] = [];
      for (const tc of turn.toolCalls) {
        const toolStart = Date.now();
        try {
          const { result, mutatedPath } = await dispatchWikiTool(
            tc.toolName,
            tc.args,
            backend,
            toolScope,
          );
          if (mutatedPath) {
            mutatedPaths.add(mutatedPath);
          }

          await trace.recordStep({
            stepName: 'wiki_compile.tool_call',
            toolName: tc.toolName,
            inputSummary: summarizeText(JSON.stringify(tc.args ?? {})),
            outputSummary: summarizeText(JSON.stringify(result)),
            inputTokens: 0,
            outputTokens: 0,
            durationMs: Date.now() - toolStart,
            status: 'succeeded',
          });

          toolResults.push({
            type: 'tool-result',
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            result: { ok: true, data: result },
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          await trace.recordStep({
            stepName: 'wiki_compile.tool_call',
            toolName: tc.toolName,
            inputSummary: summarizeText(JSON.stringify(tc.args ?? {})),
            outputSummary: summarizeText(`ERROR: ${errMsg}`),
            inputTokens: 0,
            outputTokens: 0,
            durationMs: Date.now() - toolStart,
            status: 'failed',
          });

          toolResults.push({
            type: 'tool-result',
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            result: { ok: false, error: errMsg },
            isError: true,
          });
        }
      }

      messages.push({ role: 'tool', content: toolResults });
    }

    throw new WikiCompilerMaxStepsError(effectiveMaxSteps);
  }
}

function buildCompileUserPrompt(
  cards: CompileCardInput[],
  clusterContext?: WikiCompileClusterContext,
): string {
  const blocks = cards.map((card, idx) => {
    const lines = [
      `## 卡片 ${idx + 1}: ${card.title}`,
      `- cardId: ${card.id}`,
      `- 分类建议: ${card.category}`,
      `- 简报日期: ${card.briefingDate} (source 标识建议: briefing-${card.briefingDate})`,
      `- 标签: ${card.tags.length > 0 ? card.tags.join(', ') : '无'}`,
      `- 摘要: ${card.summary}`,
      card.userNote
        ? `- 【用户最高优先级补充备注】: ${card.userNote}`
        : null,
      '',
      '### 卡片正文',
      card.contentMd,
    ].filter((line): line is string => line !== null);

    return lines.join('\n');
  });

  const clusterHeader = clusterContext
    ? `【主题簇提示】这是分批编译的第 ${clusterContext.clusterIndex}/${clusterContext.totalClusters} 组（主题：${clusterContext.topicLabel}${clusterContext.sharedTags.length > 0 ? `；共享标签：${clusterContext.sharedTags.join(', ')}` : ''}）。${cards.length >= 2 ? '本组卡片高度相关，请优先聚合写入同一份体系化专题 Wiki 文档（或增量合并进既有同专题文档），切勿拆成零碎单题文件。' : ''}\n\n`
    : '';

  return `${clusterHeader}本次共有 ${cards.length} 张人工已批准入库的卡片，请先检索现有 Wiki 目录后完成新建或增量合并：\n\n${blocks.join('\n\n---\n\n')}`;
}
