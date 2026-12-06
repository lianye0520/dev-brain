/**
 * Wiki 编译 Agent 受限白名单工具集（Tools & Dispatcher）。
 * 关键安全护栏：
 * 1. 只开放 read_index / search_wiki / read_page / create_page / update_page 五个白名单工具；
 * 2. 禁止暴露 shell、删除文件、以及直接修改 index.md / log.md 的能力（索引与日志由代码确定性重建）；
 * 3. 在 tool() 声明中故意不绑定 execute，而是由手写 Agent 循环显式调用 dispatchWikiTool 执行，
 *    以便对每次调用做 Zod 参数校验、记录 Trace 并把校验报错反馈给大模型自纠。
 */
import { tool, type CoreTool } from 'ai';
import { z } from 'zod';
import {
  CardCategorySchema,
  WikiFrontmatterSchema,
  WikiPathSchema,
  WikiSlugSchema,
  type CardCategory,
  type WikiFrontmatter,
  type WikiPage,
  type WikiSearchHit,
} from '@devbrain/shared';

/**
 * Wiki 存储后端抽象接口（在 apps/server 中由 WikiStore 直接实现）。
 * 让 @devbrain/ai-core 保持纯逻辑不耦合磁盘/Git，方便单元测试注入内存替身。
 */
export interface WikiToolBackend {
  readIndex(): Promise<string>;
  searchWiki(query: string, limit?: number): Promise<WikiSearchHit[]>;
  readPage(path: string): Promise<WikiPage | null>;
  createPage(
    category: CardCategory,
    slug: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage>;
  updatePage(
    path: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage>;
}

const ReadIndexArgsSchema = z.object({});

const SearchWikiArgsSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).optional(),
});

const ReadPageArgsSchema = z.object({
  path: WikiPathSchema,
});

const CreatePageArgsSchema = z.object({
  category: CardCategorySchema,
  slug: WikiSlugSchema,
  frontmatter: WikiFrontmatterSchema,
  contentMd: z.string().min(1),
});

const UpdatePageArgsSchema = z.object({
  path: WikiPathSchema,
  frontmatter: WikiFrontmatterSchema,
  contentMd: z.string().min(1),
  changeSummary: z.string().min(1),
});

/**
 * 构造传给 Vercel AI SDK generateText 的受限工具定义表。
 */
export function createWikiAiTools(): Record<string, CoreTool> {
  return {
    read_index: tool({
      description:
        '读取当前全库索引 index.md，查看已有词条分类、标题、路径与一句话摘要。',
      parameters: ReadIndexArgsSchema,
    }),
    search_wiki: tool({
      description:
        '按关键词在已有 Wiki 词条的标题、标签、摘要和正文中搜索相关页面。',
      parameters: SearchWikiArgsSchema,
    }),
    read_page: tool({
      description:
        '读取指定 Wiki 词条全文（包含 YAML Frontmatter 与 Markdown 正文），以便做增量合并。',
      parameters: ReadPageArgsSchema,
    }),
    create_page: tool({
      description:
        '当没有相近主题的已有词条时，创建一篇全新的 Wiki 词条（不可覆盖已存在页面）。',
      parameters: CreatePageArgsSchema,
    }),
    update_page: tool({
      description:
        '将新卡片内容增量融合到已有词条中；务必保留旧有有效内容、更新 updated_at 并追加 sources。',
      parameters: UpdatePageArgsSchema,
    }),
  };
}

/**
 * 显式工具执行分发器：对白名单工具执行 Zod 校验与后端调用，并返回变更文件路径供编译结果追踪。
 */
export async function dispatchWikiTool(
  toolName: string,
  rawArgs: unknown,
  backend: WikiToolBackend,
): Promise<{ result: unknown; mutatedPath?: string }> {
  switch (toolName) {
    case 'read_index': {
      ReadIndexArgsSchema.parse(rawArgs ?? {});
      const indexContent = await backend.readIndex();
      return { result: { indexContent } };
    }
    case 'search_wiki': {
      const args = SearchWikiArgsSchema.parse(rawArgs);
      const hits = await backend.searchWiki(args.query, args.limit ?? 8);
      return { result: { hits } };
    }
    case 'read_page': {
      const args = ReadPageArgsSchema.parse(rawArgs);
      const page = await backend.readPage(args.path);
      if (!page) {
        throw new Error(`Wiki page not found: ${args.path}`);
      }
      return { result: { page } };
    }
    case 'create_page': {
      const args = CreatePageArgsSchema.parse(rawArgs);
      const created = await backend.createPage(
        args.category,
        args.slug,
        args.frontmatter,
        args.contentMd,
      );
      return {
        result: { createdPath: created.path, title: created.frontmatter.title },
        mutatedPath: created.path,
      };
    }
    case 'update_page': {
      const args = UpdatePageArgsSchema.parse(rawArgs);
      const updated = await backend.updatePage(
        args.path,
        args.frontmatter,
        args.contentMd,
      );
      return {
        result: {
          updatedPath: updated.path,
          title: updated.frontmatter.title,
          changeSummary: args.changeSummary,
        },
        mutatedPath: updated.path,
      };
    }
    default:
      throw new Error(
        `Tool "${toolName}" is not in the Wiki compiler whitelist`,
      );
  }
}
