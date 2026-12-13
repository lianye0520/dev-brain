/**
 * Phase 8：周期性 Wiki「反刍 / 整理（Dreaming / Maintenance）」巡检 Agent。
 * 架构亮点（Two-Stage Read-Only Inspection + Human-in-the-Loop）：
 * 1. 静态图谱预扫描（零 LLM 成本）：扫描全部 Wiki 词条的标签、标题词元与内部互链，找出疑似重复对、孤立无互链词条与近期实战亮点；
 * 2. 只读 Tool-Use 巡检循环（DreamingInspectorAgent）：工具白名单严格收敛为 read_index / search_wiki / read_page，
 *    从工具权限层面物理杜绝后台静默改写或删除用户已审阅词条；
 * 3. 结构化提案生成 + 路径真实验证：产出 merge_pages / add_cross_links / career_milestone 三类提案，
 *    自动剔除模型幻觉出的不存在路径，交由用户勾选确认后再由 WikiCompilerAgent 执行原子 Git 编译。
 */
import type { CoreMessage, CoreTool, ToolResultPart } from 'ai';
import { z } from 'zod';
import {
  DEFAULT_KNOWLEDGE_CATEGORIES,
  DreamingMilestoneDraftSchema,
  DreamingProposalKindSchema,
  type CardCategory,
  type DreamingMilestoneDraft,
  type DreamingProposal,
  type DreamingProposalKind,
  type KnowledgeCategoryConfig,
  type WikiPage,
} from '@devbrain/shared';
import type { LlmGateway } from '../providers.js';
import {
  summarizeText,
  type TokenUsage,
  type TraceRecorder,
} from '../trace.js';
import type { CompileCardInput } from '../wiki-compiler/compiler-agent.js';
import {
  createWikiAiTools,
  dispatchWikiTool,
  type WikiToolBackend,
  type WikiToolScopeOptions,
} from '../wiki-compiler/tools.js';

/** 巡检 Agent 产出的单条候选整理提案（待服务端落库） */
export interface DreamingProposalCandidate {
  kind: DreamingProposalKind;
  title: string;
  rationale: string;
  targetPaths: string[];
  primaryPath: string | null;
  suggestedAction: string;
  draftCardPayload: DreamingMilestoneDraft | null;
}

/** 静态图谱预扫描摘要（供巡检 Agent 快速定位候选目标，避免全量灌正文爆上下文） */
export interface WikiGraphDigest {
  totalPages: number;
  candidateDuplicatePairs: Array<{
    pathA: string;
    pathB: string;
    reason: string;
  }>;
  candidateCrossLinkPairs: Array<{
    pathA: string;
    pathB: string;
    sharedTags: string[];
  }>;
  orphanPaths: string[];
  recentCareerPaths: string[];
}

export interface DreamingRunOutput {
  summary: string;
  graphDigest: WikiGraphDigest;
  proposals: DreamingProposalCandidate[];
  totalUsage: TokenUsage;
  inspectionSteps: number;
}

const GENERIC_WIKI_TAGS = new Set([
  'note',
  'notes',
  'study',
  'summary',
  'knowledge',
  'career',
  'merged-redirect',
  '八股',
  '面试',
  '笔记',
  '总结',
]);

const ASCII_TOKEN_RE = /[a-z][a-z0-9.+#-]{1,24}/gi;
const INTERNAL_MD_LINK_RE = /\]\((?:\.\.?\/)?([a-z0-9-]+\/[a-z0-9-]+\.md)(?:#[^)]+)?\)/gi;

function normalizeTags(tags: string[]): string[] {
  const out = new Set<string>();
  for (const raw of tags) {
    const t = raw.trim().replace(/^#+/, '').toLowerCase();
    if (t && !GENERIC_WIKI_TAGS.has(t)) {
      out.add(t);
    }
  }
  return [...out];
}

function extractTitleTokens(title: string): Set<string> {
  const matches = title.match(ASCII_TOKEN_RE) ?? [];
  return new Set(matches.map((m) => m.toLowerCase()));
}

function extractInternalLinks(contentMd: string): Set<string> {
  const links = new Set<string>();
  for (const match of contentMd.matchAll(INTERNAL_MD_LINK_RE)) {
    if (match[1]) {
      links.add(match[1].toLowerCase());
    }
  }
  return links;
}

/**
 * 确定性静态图谱预扫描（零 LLM 消耗，上下文工程 Select 策略的典型落地）：
 * - 在调大模型前先用纯代码扫描全部活跃词条的标签、标题词元与内部互链，找出最可疑的候选对；
 * - 避免把全库几十上百篇正文直接灌进 Prompt（既烧 Token 又引发 Context Rot 注意力稀释）。
 */
export function analyzeWikiGraph(pages: WikiPage[]): WikiGraphDigest {
  // 排除已被软重定向归档的合并存根页（merged-redirect），避免历史已合并旧页反复触发重复告警
  const activePages = pages.filter(
    (p) => !p.frontmatter.tags.some((t) => t.toLowerCase() === 'merged-redirect'),
  );

  const outboundByPath = new Map<string, Set<string>>();
  const inboundCount = new Map<string, number>();
  const tagsByPath = new Map<string, string[]>();
  const tokensByPath = new Map<string, Set<string>>();

  for (const page of activePages) {
    const out = extractInternalLinks(page.contentMd);
    outboundByPath.set(page.path, out);
    tagsByPath.set(page.path, normalizeTags(page.frontmatter.tags));
    tokensByPath.set(page.path, extractTitleTokens(page.frontmatter.title));
    if (!inboundCount.has(page.path)) {
      inboundCount.set(page.path, 0);
    }
    for (const target of out) {
      inboundCount.set(target, (inboundCount.get(target) ?? 0) + 1);
    }
  }

  const candidateDuplicatePairs: WikiGraphDigest['candidateDuplicatePairs'] = [];
  const candidateCrossLinkPairs: WikiGraphDigest['candidateCrossLinkPairs'] = [];

  for (let i = 0; i < activePages.length; i += 1) {
    for (let j = i + 1; j < activePages.length; j += 1) {
      const a = activePages[i]!;
      const b = activePages[j]!;
      const tagsA = tagsByPath.get(a.path) ?? [];
      const tagsBSet = new Set(tagsByPath.get(b.path) ?? []);
      const sharedTags = tagsA.filter((t) => tagsBSet.has(t));

      const tokA = tokensByPath.get(a.path) ?? new Set<string>();
      const tokB = tokensByPath.get(b.path) ?? new Set<string>();
      const sharedTokens = [...tokA].filter((t) => tokB.has(t));

      const linkedAtoB = outboundByPath.get(a.path)?.has(b.path.toLowerCase()) ?? false;
      const linkedBtoA = outboundByPath.get(b.path)?.has(a.path.toLowerCase()) ?? false;

      if (a.frontmatter.category === b.frontmatter.category) {
        if (sharedTags.length >= 2 || (sharedTags.length >= 1 && sharedTokens.length >= 1)) {
          candidateDuplicatePairs.push({
            pathA: a.path,
            pathB: b.path,
            reason: `同目录(${a.frontmatter.category})且共享标签 [${sharedTags.join(', ')}]${sharedTokens.length > 0 ? ` / 标题词 [${sharedTokens.join(', ')}]` : ''}`,
          });
        }
      }

      if (sharedTags.length >= 1 && !(linkedAtoB && linkedBtoA)) {
        candidateCrossLinkPairs.push({
          pathA: a.path,
          pathB: b.path,
          sharedTags,
        });
      }
    }
  }

  const orphanPaths = activePages
    .filter((p) => {
      const outSize = outboundByPath.get(p.path)?.size ?? 0;
      const inSize = inboundCount.get(p.path.toLowerCase()) ?? 0;
      return outSize === 0 && inSize === 0;
    })
    .map((p) => p.path);

  const recentCareerPaths = [...activePages]
    .filter((p) => p.frontmatter.category === 'career')
    .sort((a, b) => b.frontmatter.updated_at.localeCompare(a.frontmatter.updated_at))
    .slice(0, 8)
    .map((p) => p.path);

  return {
    totalPages: activePages.length,
    candidateDuplicatePairs: candidateDuplicatePairs.slice(0, 12),
    candidateCrossLinkPairs: candidateCrossLinkPairs.slice(0, 12),
    orphanPaths: orphanPaths.slice(0, 20),
    recentCareerPaths,
  };
}

/** 构造只读巡检工具子集（物理移除 create_page / update_page，保证巡检零写入） */
function createReadOnlyDreamingTools(
  scope: WikiToolScopeOptions,
): Record<string, CoreTool> {
  const all = createWikiAiTools(scope);
  return {
    read_index: all.read_index!,
    search_wiki: all.search_wiki!,
    read_page: all.read_page!,
  };
}

const READ_ONLY_TOOL_NAMES = new Set(['read_index', 'search_wiki', 'read_page']);

function createDreamingReportSchema(allowedCategories: string[]) {
  const categoryEnum =
    allowedCategories.length > 0
      ? z.enum(allowedCategories as [string, ...string[]])
      : z.string().min(1);

  return z.object({
    summary: z.string().default('已完成 Wiki 周期性反刍巡检。'),
    proposals: z
      .array(
        z.object({
          kind: DreamingProposalKindSchema,
          title: z.string().min(1),
          rationale: z.string().min(1),
          targetPaths: z.array(z.string()).default([]),
          primaryPath: z.string().nullish(),
          suggestedAction: z.string().min(1),
          draftCardPayload: DreamingMilestoneDraftSchema.extend({
            category: categoryEnum,
          }).nullish(),
        }),
      )
      .default([]),
  });
}

const DREAMING_INSPECTOR_SYSTEM_PROMPT = `你是 DevBrain 的周期性 Wiki 反刍整理巡检 Agent（Dreaming Inspector）。
你的任务是只读巡检当前个人知识库，发现高价值的整理机会，但【绝不直接修改任何文件】，只做证据核实并输出简明巡检笔记。

【巡检目标（聚焦三类高价值提案）】
1. merge_pages（近义/碎片重复词条合并）：先用 read_page 核实疑似重复的两篇正文，确认内容确实高度重叠或属于同一专题碎片时，才建议将次页合并入主词条（primaryPath）。
2. add_cross_links（跨主题双向关联）：发现实战履历（career）与原理知识（knowledge）或相关专题之间共享核心技术但缺少互链时，建议补充「## 相关词条」双向 Markdown 链接。
3. career_milestone（阶段性履历亮点提炼）：若近期积累了多篇有量化成果或架构深度的实战词条，可读取后提炼 1 张可直接写入简历/周报的阶段性亮点草稿。

【节制原则】
- 最多调用几轮 read_page 核实最值得合并或关联的页面即可停止，不要把全库每页都读一遍；
- 若知识库当前已经很整洁、没有明显合并或关联价值，直接总结无需整理即可，宁缺毋滥。`;

/**
 * 周期性 Wiki 反刍整理巡检 Agent。
 */
export class DreamingInspectorAgent {
  private readonly maxInspectionSteps: number;
  private readonly maxTotalTokens: number;

  constructor(
    private readonly gateway: LlmGateway,
    options: { maxInspectionSteps?: number; maxTotalTokens?: number } = {},
  ) {
    this.maxInspectionSteps = options.maxInspectionSteps ?? 6;
    this.maxTotalTokens = options.maxTotalTokens ?? 60_000;
  }

  async inspect(params: {
    pages: WikiPage[];
    backend: WikiToolBackend;
    categories?: KnowledgeCategoryConfig[];
    briefingDate: string;
    recentHighlightsText?: string;
    trace: TraceRecorder;
  }): Promise<DreamingRunOutput> {
    const { pages, backend, briefingDate, recentHighlightsText, trace } = params;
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
        ...pages.map((p) => p.frontmatter.category),
      ]),
    );
    const toolScope: WikiToolScopeOptions = {
      activeCategorySlugs:
        activeSlugs.length > 0 ? activeSlugs : readableSlugs,
      readableCategorySlugs: readableSlugs,
    };

    // Step 1: 零成本静态图谱预扫描
    const scanStart = Date.now();
    const graphDigest = analyzeWikiGraph(pages);
    await trace.recordStep({
      stepName: 'dreaming.graph_scan',
      toolName: 'analyzeWikiGraph',
      inputSummary: summarizeText(`扫描 ${pages.length} 篇 Wiki 词条`),
      outputSummary: summarizeText(
        `疑似重复对=${graphDigest.candidateDuplicatePairs.length}, 候选互链对=${graphDigest.candidateCrossLinkPairs.length}, 孤立页=${graphDigest.orphanPaths.length}, 近期履历页=${graphDigest.recentCareerPaths.length}`,
      ),
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - scanStart,
      status: 'succeeded',
    });

    if (graphDigest.totalPages === 0) {
      return {
        summary: '当前 Wiki 知识库为空，暂无需要反刍整理的内容。',
        graphDigest,
        proposals: [],
        totalUsage: { inputTokens: 0, outputTokens: 0 },
        inspectionSteps: 0,
      };
    }

    // Step 2: 只读 Tool-Use 自主核实循环
    const tools = createReadOnlyDreamingTools(toolScope);
    const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    const existingPathSet = new Set(pages.map((p) => p.path));

    const indexContent = await backend.readIndex();
    const initialUserPrompt = buildDreamingInspectionPrompt({
      briefingDate,
      indexContent,
      graphDigest,
      recentHighlightsText,
    });

    const messages: CoreMessage[] = [{ role: 'user', content: initialUserPrompt }];
    let inspectionNotes = '';
    let stepsExecuted = 0;

    for (let step = 0; step < this.maxInspectionSteps; step += 1) {
      stepsExecuted = step + 1;
      const turnStart = Date.now();
      const turn = await this.gateway.generateToolTurn({
        role: 'smart',
        system: DREAMING_INSPECTOR_SYSTEM_PROMPT,
        messages,
        tools,
      });

      totalUsage.inputTokens += turn.usage.inputTokens;
      totalUsage.outputTokens += turn.usage.outputTokens;

      await trace.recordStep({
        stepName: 'dreaming.inspect_turn',
        toolName: turn.modelId,
        inputSummary: summarizeText(
          `只读巡检 turn ${step + 1}/${this.maxInspectionSteps}`,
        ),
        outputSummary: summarizeText(
          turn.toolCalls.length > 0
            ? `调用只读工具: ${turn.toolCalls.map((t) => t.toolName).join(', ')}`
            : `完成巡检核实: ${turn.text || '(ready to synthesize)'}`,
        ),
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
        durationMs: Date.now() - turnStart,
        status: 'succeeded',
      });

      if (turn.toolCalls.length === 0) {
        inspectionNotes = turn.text.trim();
        break;
      }

      if (totalUsage.inputTokens + totalUsage.outputTokens > this.maxTotalTokens) {
        inspectionNotes =
          turn.text.trim() || '达到巡检 Token 预算上限，基于已核实线索直接汇总提案。';
        break;
      }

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

      const toolResults: ToolResultPart[] = [];
      for (const tc of turn.toolCalls) {
        const toolStart = Date.now();
        try {
          // 纵深防御（Defense-in-Depth）：除了在工具 Schema 层面不暴露写工具外，
          // 运行时分发前再次校验 READ_ONLY_TOOL_NAMES，即使模型强行幻觉出 create_page/update_page 也会被物理拦截。
          if (!READ_ONLY_TOOL_NAMES.has(tc.toolName)) {
            throw new Error(
              `Dreaming inspector is strictly read-only; tool "${tc.toolName}" is forbidden`,
            );
          }
          const { result } = await dispatchWikiTool(
            tc.toolName,
            tc.args,
            backend,
            toolScope,
          );
          await trace.recordStep({
            stepName: 'dreaming.tool_call',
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
            stepName: 'dreaming.tool_call',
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

    // Step 3: 结构化输出整理提案，并用确定性代码校验所有引用的 Wiki 路径真实存在
    const synthStart = Date.now();
    const synthRes = await this.gateway.generateStructured({
      role: 'smart',
      system: `你是 DevBrain 的 Wiki 整理提案生成器。请基于前面的只读巡检结果，输出 0~6 条真正高价值、证据确凿的结构化整理提案（宁缺毋滥）。
规则：
1. merge_pages：targetPaths 必须至少包含 2 个真实存在的路径，且 primaryPath 必须位于 targetPaths 中；
2. add_cross_links：targetPaths 必须至少包含 2 个真实存在的路径，在 suggestedAction 中说明互链理由与锚点；
3. career_milestone：必须提供完整的 draftCardPayload（面向简历/述职的阶段性亮点草稿，严守脱敏铁律，不含内部表名/源码），category 只能从 [${toolScope.activeCategorySlugs?.join(', ') ?? 'career, knowledge'}] 中选择。`,
      prompt: `${initialUserPrompt}\n\n---\n【只读巡检核实笔记】\n${inspectionNotes || '（模型直接完成图谱分析，未补充额外笔记）'}`,
      schema: createDreamingReportSchema(
        toolScope.activeCategorySlugs ?? ['career', 'knowledge'],
      ),
      schemaName: 'DreamingMaintenanceReport',
    });

    totalUsage.inputTokens += synthRes.usage.inputTokens;
    totalUsage.outputTokens += synthRes.usage.outputTokens;

    // 确定性反幻觉护栏：大模型偶尔会拼错或编造 Wiki 文件路径；
    // 在落库提案前按磁盘真实路径集合 existingPathSet 逐条过滤，杜绝下游点击执行时才报“文件不存在”。
    const validatedProposals: DreamingProposalCandidate[] = [];
    for (const raw of synthRes.object.proposals) {
      const validPaths = Array.from(
        new Set(raw.targetPaths.map((p) => p.trim()).filter((p) => existingPathSet.has(p))),
      );

      if (raw.kind === 'merge_pages') {
        if (validPaths.length < 2) continue;
        const primary =
          raw.primaryPath && validPaths.includes(raw.primaryPath.trim())
            ? raw.primaryPath.trim()
            : validPaths[0]!;
        validatedProposals.push({
          kind: 'merge_pages',
          title: raw.title.trim(),
          rationale: raw.rationale.trim(),
          targetPaths: validPaths,
          primaryPath: primary,
          suggestedAction: raw.suggestedAction.trim(),
          draftCardPayload: null,
        });
      } else if (raw.kind === 'add_cross_links') {
        if (validPaths.length < 2) continue;
        validatedProposals.push({
          kind: 'add_cross_links',
          title: raw.title.trim(),
          rationale: raw.rationale.trim(),
          targetPaths: validPaths,
          primaryPath: null,
          suggestedAction: raw.suggestedAction.trim(),
          draftCardPayload: null,
        });
      } else if (raw.kind === 'career_milestone') {
        if (!raw.draftCardPayload) continue;
        validatedProposals.push({
          kind: 'career_milestone',
          title: raw.title.trim(),
          rationale: raw.rationale.trim(),
          targetPaths: validPaths,
          primaryPath: null,
          suggestedAction: raw.suggestedAction.trim(),
          draftCardPayload: {
            category: raw.draftCardPayload.category as CardCategory,
            title: raw.draftCardPayload.title.trim(),
            summary: raw.draftCardPayload.summary.trim(),
            contentMd: raw.draftCardPayload.contentMd.trim(),
            tags: raw.draftCardPayload.tags
              .map((t) => t.trim())
              .filter(Boolean),
          },
        });
      }
    }

    await trace.recordStep({
      stepName: 'dreaming.synthesize_proposals',
      toolName: synthRes.modelId,
      inputSummary: summarizeText(
        `原始建议 ${synthRes.object.proposals.length} 条`,
      ),
      outputSummary: summarizeText(
        `通过路径校验的提案 ${validatedProposals.length} 条: ${validatedProposals.map((p) => `[${p.kind}] ${p.title}`).join(' / ') || '无'}`,
      ),
      inputTokens: synthRes.usage.inputTokens,
      outputTokens: synthRes.usage.outputTokens,
      durationMs: Date.now() - synthStart,
      status: 'succeeded',
    });

    return {
      summary:
        synthRes.object.summary.trim() ||
        `已完成反刍巡检，生成 ${validatedProposals.length} 条整理建议。`,
      graphDigest,
      proposals: validatedProposals,
      totalUsage,
      inspectionSteps: stepsExecuted,
    };
  }
}

/**
 * 将用户勾选确认的 Wiki 维护提案（merge_pages / add_cross_links）转换为 CompileCardInput，
 * 交由现有 WikiCompilerAgent + WikiStore 护栏安全编译并原子提交 Git。
 * 注：对 merge_pages 采用「主词条完整融合 + 次词条软重定向存根（tags 追加 merged-redirect）」策略，
 * 严格遵守 WikiStore 禁止删页护栏，同时保持历史外链不断裂且支持 100% 干净 git revert。
 */
export function buildDreamingMaintenanceCards(
  proposals: DreamingProposal[],
  briefingDate: string,
): CompileCardInput[] {
  const cards: CompileCardInput[] = [];

  for (const prop of proposals) {
    if (prop.kind !== 'merge_pages' && prop.kind !== 'add_cross_links') {
      continue;
    }
    const primary = prop.primaryPath ?? prop.targetPaths[0];
    const primaryCategory = (primary?.split('/')[0] ?? 'knowledge') as CardCategory;

    if (prop.kind === 'merge_pages') {
      const secondaryPaths = prop.targetPaths.filter((p) => p !== primary);
      cards.push({
        id: `dream-${prop.id}`,
        category: primaryCategory,
        title: `[Wiki 整理 · 合并词条] ${prop.title}`,
        summary: prop.rationale,
        tags: ['wiki-maintenance', 'merge'],
        briefingDate,
        userNote: `请严格按已批准的整理指令执行：先用 read_page 读取 ${prop.targetPaths.join('、')}，将所有高价值细节去重融合更新进主词条 ${primary}；再将次词条（${secondaryPaths.join('、')}）用 update_page 改为精简合并重定向页（正文保留指向 ${primary} 的相对链接，并在 frontmatter.tags 中追加 "merged-redirect"），严禁删除文件。`,
        contentMd: [
          `## 整理目标（合并重复词条）`,
          `- 主词条（保留并融合全文）：\`${primary}\``,
          `- 次词条（融合后改为合并重定向存根）：${secondaryPaths.map((p) => `\`${p}\``).join('、')}`,
          `- 合并理由：${prop.rationale}`,
          `- 具体操作建议：${prop.suggestedAction}`,
        ].join('\n'),
      });
    } else {
      cards.push({
        id: `dream-${prop.id}`,
        category: primaryCategory,
        title: `[Wiki 整理 · 补充双向关联] ${prop.title}`,
        summary: prop.rationale,
        tags: ['wiki-maintenance', 'cross-link'],
        briefingDate,
        userNote: `请先用 read_page 读取 ${prop.targetPaths.join('、')}，在不破坏原有正文的前提下，为相关词条末尾补充或更新「## 相关词条」双向 Markdown 相对链接。`,
        contentMd: [
          `## 整理目标（补充双向关联）`,
          `- 涉及词条：${prop.targetPaths.map((p) => `\`${p}\``).join(' ↔ ')}`,
          `- 关联理由：${prop.rationale}`,
          `- 具体操作建议：${prop.suggestedAction}`,
        ].join('\n'),
      });
    }
  }

  return cards;
}

function buildDreamingInspectionPrompt(params: {
  briefingDate: string;
  indexContent: string;
  graphDigest: WikiGraphDigest;
  recentHighlightsText?: string;
}): string {
  const { briefingDate, indexContent, graphDigest, recentHighlightsText } =
    params;

  const dupSection =
    graphDigest.candidateDuplicatePairs.length > 0
      ? graphDigest.candidateDuplicatePairs
          .map((d) => `- \`${d.pathA}\` ↔ \`${d.pathB}\`（${d.reason}）`)
          .join('\n')
      : '- （静态扫描未发现高重叠同目录词条对）';

  const linkSection =
    graphDigest.candidateCrossLinkPairs.length > 0
      ? graphDigest.candidateCrossLinkPairs
          .map(
            (l) =>
              `- \`${l.pathA}\` ↔ \`${l.pathB}\`（共享标签：${l.sharedTags.join(', ')}）`,
          )
          .join('\n')
      : '- （静态扫描未发现待补互链对）';

  const orphanSection =
    graphDigest.orphanPaths.length > 0
      ? graphDigest.orphanPaths.map((p) => `\`${p}\``).join('、')
      : '无';

  return [
    `巡检日期：${briefingDate}`,
    `当前活跃词条总数：${graphDigest.totalPages}`,
    '',
    '### 静态图谱线索：疑似重复词条对',
    dupSection,
    '',
    '### 静态图谱线索：候选双向关联对',
    linkSection,
    '',
    `### 孤立无互链词条：${orphanSection}`,
    '',
    '### 全库索引（index.md）',
    indexContent || '（空索引）',
    recentHighlightsText
      ? `\n### 近期高价值已入库实战卡片摘录（可用于判断是否提炼 career_milestone）\n${recentHighlightsText}`
      : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}
