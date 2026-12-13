/**
 * Wiki 编译主题簇聚类与预算缩放器（Phase 6G）。
 * 当用户一次性批量批准多张卡片（例如晚上集中复核白天划词收录的 10~20 道八股题）时：
 * 1. 先按知识大目录（category）切分，避免跨大目录混批；
 * 2. 在同一大目录内，基于共享规范化标签（tags）与标题核心技术关键词构建相似连通分量（主题簇）；
 * 3. 超大主题簇按 maxClusterSize 拆分为连续子批，零散孤立卡片按小批合并避免过多零碎 LLM 轮次；
 * 4. 根据每簇卡片数量动态放宽 WikiCompilerAgent 的步数（maxSteps）与 Token 预算上限，防止触顶失败。
 */
import type { CardCategory } from '@devbrain/shared';
import type { CompileCardInput } from './compiler-agent.js';

/** 单个待编译主题簇 */
export interface CardCompilationCluster {
  /** 簇序号（从 1 开始） */
  index: number;
  /** 所属知识大目录 */
  category: CardCategory;
  /** 便于日志、Trace 与 Prompt 展示的主题簇标签 */
  topicLabel: string;
  /** 本簇共享的高频主题标签 */
  sharedTags: string[];
  /** 属于本簇的待编译卡片 */
  cards: CompileCardInput[];
}

export interface ClusterCardsOptions {
  /** 单个主题簇最多包含的卡片数，超过则拆批（默认 8） */
  maxClusterSize?: number;
  /** 同一目录内互不共享标签的孤立单卡，每批最多合并张数（默认 4） */
  maxSingletonBatchSize?: number;
}

export interface DynamicCompilerBudget {
  maxSteps: number;
  maxTotalTokens: number;
}

/**
 * 过于宽泛、不适合作为主题聚合连接键的通用标签。
 * 设计意图：如果不过滤「八股」「面试」「note」这类泛化词，并查集会把 Redis 八股和 MySQL 八股误连成同一个超大簇，
 * 导致上下文隔离（Isolate）失效。
 */
const GENERIC_TAGS = new Set([
  'note',
  'notes',
  'study',
  'learning',
  'interview',
  'bagu',
  'web',
  'clip',
  'web-clip',
  'summary',
  'summary-note',
  'knowledge',
  'career',
  'engineering',
  'backend',
  'frontend',
  '八股',
  '面试',
  '面试题',
  '学习笔记',
  '笔记',
  '总结',
]);

/** 从标题中提取可用于弱关联匹配的技术词元（如 redis、mysql、mvcc、jvm、tcp 等） */
const TITLE_ASCII_TOKEN_RE = /[a-z][a-z0-9.+#-]{1,24}/gi;
const TITLE_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'how',
  'what',
  'why',
  'vs',
  'api',
  'sdk',
  'app',
  'web',
  'doc',
  'docs',
]);

function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase();
}

function extractSpecificTags(card: CompileCardInput): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of card.tags) {
    const tag = normalizeTag(raw);
    if (!tag || GENERIC_TAGS.has(tag) || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

function extractTitleTokens(title: string): string[] {
  const matches = title.match(TITLE_ASCII_TOKEN_RE) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const token = m.toLowerCase();
    if (token.length < 2 || TITLE_STOPWORDS.has(token) || seen.has(token)) {
      continue;
    }
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * 将待编译卡片按「大目录 + 共享主题标签/技术关键词」划分为主题簇。
 * 保证每张输入卡片只出现一次，且单张或少量卡片的开销极低。
 */
export function clusterCardsForCompilation(
  cards: CompileCardInput[],
  options: ClusterCardsOptions = {},
): CardCompilationCluster[] {
  if (cards.length === 0) {
    return [];
  }

  const maxClusterSize = Math.max(1, options.maxClusterSize ?? 8);
  const maxSingletonBatchSize = Math.max(
    1,
    options.maxSingletonBatchSize ?? 4,
  );

  // 1. 按大目录分组（保持原目录首次出现的顺序）
  const byCategory = new Map<CardCategory, CompileCardInput[]>();
  for (const card of cards) {
    const list = byCategory.get(card.category);
    if (list) {
      list.push(card);
    } else {
      byCategory.set(card.category, [card]);
    }
  }

  const rawClusters: Array<{
    category: CardCategory;
    topicLabel: string;
    sharedTags: string[];
    cards: CompileCardInput[];
  }> = [];

  for (const [category, catCards] of byCategory.entries()) {
    if (catCards.length === 1) {
      const only = catCards[0]!;
      const tags = extractSpecificTags(only);
      rawClusters.push({
        category,
        topicLabel: tags[0] ?? only.title.slice(0, 24),
        sharedTags: tags.slice(0, 3),
        cards: [only],
      });
      continue;
    }

    // 2. 构建并查集（Union-Find）：同大目录内，只要两张卡共享任一具体主题标签或标题技术词（如 redis/mvcc），就归入同一主题簇。
    //    相比简单按「首个标签」分组，连通分量能把「[redis, cache] + [cache, bloom-filter]」自然聚到一起。
    const n = catCards.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        parent[rb] = ra;
      }
    };

    const cardTags = catCards.map((c) => extractSpecificTags(c));
    const cardTitleTokens = catCards.map((c) => extractTitleTokens(c.title));

    const firstByKey = new Map<string, number>();
    for (let i = 0; i < n; i += 1) {
      const keys = new Set<string>([
        ...cardTags[i]!.map((t) => `tag:${t}`),
        ...cardTitleTokens[i]!.map((t) => `tok:${t}`),
      ]);
      for (const key of keys) {
        const prev = firstByKey.get(key);
        if (prev !== undefined) {
          union(prev, i);
        } else {
          firstByKey.set(key, i);
        }
      }
    }

    // 3. 收集连通分量，区分多卡主题簇与孤立单卡
    const components = new Map<number, number[]>();
    for (let i = 0; i < n; i += 1) {
      const root = find(i);
      const list = components.get(root);
      if (list) {
        list.push(i);
      } else {
        components.set(root, [i]);
      }
    }

    const singletons: CompileCardInput[] = [];
    for (const indices of components.values()) {
      if (indices.length === 1) {
        singletons.push(catCards[indices[0]!]!);
        continue;
      }

      const compCards = indices.map((idx) => catCards[idx]!);
      const sharedTags = computeTopSharedTags(compCards);
      const baseLabel =
        sharedTags.slice(0, 2).join(' / ') || `${category} 专题`;

      // 超大主题簇按 maxClusterSize 切分，尽量保持同主标签相邻
      if (compCards.length <= maxClusterSize) {
        rawClusters.push({
          category,
          topicLabel: baseLabel,
          sharedTags,
          cards: compCards,
        });
      } else {
        const sorted = [...compCards].sort((a, b) => {
          const ka = extractSpecificTags(a)[0] ?? a.title;
          const kb = extractSpecificTags(b)[0] ?? b.title;
          return ka.localeCompare(kb);
        });
        const totalParts = Math.ceil(sorted.length / maxClusterSize);
        for (let part = 0; part < totalParts; part += 1) {
          const slice = sorted.slice(
            part * maxClusterSize,
            (part + 1) * maxClusterSize,
          );
          const sliceShared = computeTopSharedTags(slice);
          rawClusters.push({
            category,
            topicLabel: `${baseLabel} (${part + 1}/${totalParts})`,
            sharedTags: sliceShared.length > 0 ? sliceShared : sharedTags,
            cards: slice,
          });
        }
      }
    }

    // 4. 孤立单卡按小批合编，避免提交 N 张互不相关卡片时拆分过多独立 Agent 循环
    for (let i = 0; i < singletons.length; i += maxSingletonBatchSize) {
      const batch = singletons.slice(i, i + maxSingletonBatchSize);
      const batchTags = Array.from(
        new Set(batch.flatMap((c) => extractSpecificTags(c))),
      ).slice(0, 4);
      rawClusters.push({
        category,
        topicLabel:
          batch.length === 1
            ? (batchTags[0] ?? batch[0]!.title.slice(0, 24))
            : `${category} 独立卡片批`,
        sharedTags: batchTags,
        cards: batch,
      });
    }
  }

  return rawClusters.map((cluster, idx) => ({
    index: idx + 1,
    ...cluster,
  }));
}

/**
 * 根据单簇卡片数量动态计算 WikiCompilerAgent 的步数与 Token 预算上限。
 * - 1 张卡保持默认基线（12 步 / 80,000 tokens），兼容旧有单卡契约；
 * - 多张关联卡适当放宽上限，避免多轮 search/read_page/update_page 时触发 12 步误杀。
 */
export function computeCompilerBudget(
  cardCount: number,
): DynamicCompilerBudget {
  const safeCount = Math.max(1, Math.trunc(cardCount));
  if (safeCount <= 1) {
    return {
      maxSteps: 12,
      maxTotalTokens: 80_000,
    };
  }
  return {
    maxSteps: Math.min(36, Math.max(12, 8 + safeCount * 3)),
    maxTotalTokens: Math.min(240_000, Math.max(80_000, 48_000 + safeCount * 24_000)),
  };
}

function computeTopSharedTags(cards: CompileCardInput[]): string[] {
  const freq = new Map<string, number>();
  for (const card of cards) {
    for (const tag of extractSpecificTags(card)) {
      freq.set(tag, (freq.get(tag) ?? 0) + 1);
    }
  }
  const shared = [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag]) => tag);

  if (shared.length > 0) {
    return shared.slice(0, 5);
  }
  // 若通过标题技术词聚合但标签未重叠，返回最高频标题词或首张卡标签
  const tokenFreq = new Map<string, number>();
  for (const card of cards) {
    for (const tok of extractTitleTokens(card.title)) {
      tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
    }
  }
  return [...tokenFreq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tok]) => tok)
    .slice(0, 3);
}
