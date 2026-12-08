/**
 * Git 管理的 LLM-Wiki 存储引擎（WikiStore）。
 * 负责维护本地纯文本 Markdown 知识库目录（career/、knowledge/、index.md、log.md），
 * 并提供以下核心能力与安全护栏：
 * 1. 路径白名单与防穿越校验，禁止删页或越权修改系统索引文件；
 * 2. index.md 与 log.md 由代码确定性重建，杜绝大模型改乱目录与历史提交冲突；
 * 3. 原子化 Git Commit、Diff 查看，以及对冲突安全中止的 一键 git revert 回滚；
 * 4. 可选异步推送到私有远端 Git 仓库，确保个人知识资产不锁死在本机。
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';
import {
  createWikiPathSchema,
  DEFAULT_KNOWLEDGE_CATEGORIES,
  WikiSlugSchema,
  type CardCategory,
  type GitRemoteConfig,
  type KnowledgeCategoryConfig,
  type WikiCommitRecord,
  type WikiDiffFile,
  type WikiDiffResult,
  type WikiFrontmatter,
  type WikiPage,
  type WikiPath,
  type WikiSearchHit,
} from '@devbrain/shared';
import { parseWikiMarkdown, serializeWikiMarkdown } from './frontmatter.js';

/** 提交前传入的待写入变更日志条目（用于在本次 commit 内同步生成最新 log.md） */
export interface PendingLogEntry {
  createdAt: string;
  summary: string;
  changedFiles: string[];
  commitLabel?: string;
}

/**
 * 封装对本地 Markdown Wiki 仓库与 Git 历史的所有读写操作。
 */
export class WikiStore {
  private readonly resolvedRoot: string;
  private gitInstance: SimpleGit | undefined;
  private categories: KnowledgeCategoryConfig[];

  constructor(
    private readonly wikiDir: string,
    initialCategories: KnowledgeCategoryConfig[] = DEFAULT_KNOWLEDGE_CATEGORIES,
  ) {
    this.resolvedRoot = path.resolve(wikiDir);
    this.categories = normalizeCategories(initialCategories);
  }

  /**
   * 同步更新当前允许的知识大目录列表（由服务启动或 PUT /api/settings 热更新触发）。
   */
  setCategories(categories: KnowledgeCategoryConfig[]): void {
    this.categories = normalizeCategories(categories);
  }

  /** 获取当前配置的大目录列表副本 */
  getCategories(): KnowledgeCategoryConfig[] {
    return this.categories.map((c) => ({ ...c }));
  }

  /**
   * 确保所有未归档的活跃大目录在磁盘上存在（Git 不会保存空目录，新建或回滚后需补齐）。
   */
  async ensureCategoryDirs(): Promise<void> {
    for (const cat of this.categories) {
      if (!cat.archived) {
        await fs.mkdir(path.join(this.resolvedRoot, cat.slug), {
          recursive: true,
        });
      }
    }
  }

  /**
   * 延迟初始化 simpleGit 实例：
   * 首次运行服务时 wikiDir 尚未创建，若在 constructor 里直接调 simpleGit() 会报错，
   * 因此在首次访问时确保目录存在后再实例化。
   */
  private get git(): SimpleGit {
    if (!this.gitInstance) {
      fsSync.mkdirSync(this.resolvedRoot, { recursive: true });
      this.gitInstance = simpleGit(this.resolvedRoot);
    }
    return this.gitInstance;
  }

  /**
   * 初始化 Wiki 仓库目录与 Git 历史。
   * 首次启动时自动创建 career/、knowledge/、初始 index.md 与 log.md 并完成首次提交；
   * 同时设置仓库级 Git 作者身份，保证在 Docker 等全新环境里也能稳定执行 commit/revert。
   */
  async init(): Promise<void> {
    await this.ensureCategoryDirs();

    const gitDirExists = await this.pathExists(path.join(this.resolvedRoot, '.git'));
    if (!gitDirExists) {
      await this.git.init(['-b', 'main']);
      await this.git.addConfig('user.name', 'DevBrain');
      await this.git.addConfig('user.email', 'devbrain@local');

      await this.rebuildIndexAndLog([]);
      await this.git.add(['index.md', 'log.md']);
      await this.git.commit('chore(wiki): initialize wiki repository');
      return;
    }

    // 即使 .git 已存在，也确保仓库级作者身份与基础目录完整
    await this.git.addConfig('user.name', 'DevBrain');
    await this.git.addConfig('user.email', 'devbrain@local');
  }

  /**
   * 路径安全护栏：
   * 强制校验相对路径符合已配置大目录下的 `<categorySlug>/<wikiSlug>.md`，
   * 且解析后的物理路径严格落在 wikiDir 根目录内部，防止路径穿越和直接改写 index.md / log.md。
   */
  assertSafeContentPath(relPath: string): WikiPath {
    const allowedSlugs = this.categories.map((c) => c.slug);
    const validated = createWikiPathSchema(allowedSlugs).parse(relPath);
    const absPath = path.resolve(this.resolvedRoot, validated);
    const rootWithSep = this.resolvedRoot.endsWith(path.sep)
      ? this.resolvedRoot
      : `${this.resolvedRoot}${path.sep}`;

    if (!absPath.startsWith(rootWithSep)) {
      throw new Error(`Unsafe wiki path outside repository root: ${relPath}`);
    }

    return validated;
  }

  /** 列出指定板块（或全部已配置板块）下的所有 Wiki 词条 */
  async listPages(category?: CardCategory): Promise<WikiPage[]> {
    const categories: CardCategory[] = category
      ? [category]
      : this.categories.map((c) => c.slug);
    const pages: WikiPage[] = [];

    for (const cat of categories) {
      const dirPath = path.join(this.resolvedRoot, cat);
      let entries;
      try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
      } catch (error) {
        // Git 不会保留空目录；当某板块下最后一篇词条被 revert 删除时，目录可能暂时不存在
        if (isEnoent(error)) {
          continue;
        }
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) {
          continue;
        }
        const relPath = `${cat}/${entry.name}`;
        const page = await this.readPage(relPath);
        if (page) {
          pages.push(page);
        }
      }
    }

    return pages.sort((a, b) => a.frontmatter.id.localeCompare(b.frontmatter.id));
  }

  /** 读取单个词条；若文件不存在返回 null */
  async readPage(relPath: string): Promise<WikiPage | null> {
    const safePath = this.assertSafeContentPath(relPath);
    const absPath = path.join(this.resolvedRoot, safePath);

    try {
      const raw = await fs.readFile(absPath, 'utf8');
      const parsed = parseWikiMarkdown(raw);
      return {
        path: safePath,
        frontmatter: parsed.frontmatter,
        contentMd: parsed.contentMd,
      };
    } catch (error) {
      if (isEnoent(error)) {
        return null;
      }
      throw error;
    }
  }

  /** 读取系统生成的全库目录 index.md */
  async readIndex(): Promise<string> {
    try {
      return await fs.readFile(path.join(this.resolvedRoot, 'index.md'), 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        return '';
      }
      throw error;
    }
  }

  /** 读取系统生成的变更流水 log.md */
  async readLog(): Promise<string> {
    try {
      return await fs.readFile(path.join(this.resolvedRoot, 'log.md'), 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        return '';
      }
      throw error;
    }
  }

  /**
   * 新建词条页。
   * 校验 slug 合法、与 frontmatter 一致且目标文件尚不存在，防止意外覆盖已有知识。
   */
  async createPage(
    category: CardCategory,
    slug: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage> {
    const catConfig = this.categories.find((c) => c.slug === category);
    if (!catConfig) {
      throw new Error(`Unknown wiki category: "${category}"`);
    }
    if (catConfig.archived) {
      throw new Error(
        `Cannot create new page in archived wiki category: "${category}"`,
      );
    }

    const safeSlug = WikiSlugSchema.parse(slug);
    if (frontmatter.id !== safeSlug) {
      throw new Error(
        `Frontmatter id "${frontmatter.id}" must match slug "${safeSlug}"`,
      );
    }
    if (frontmatter.category !== category) {
      throw new Error(
        `Frontmatter category "${frontmatter.category}" must match directory "${category}"`,
      );
    }

    const relPath = this.assertSafeContentPath(`${category}/${safeSlug}.md`);
    const absPath = path.join(this.resolvedRoot, relPath);
    if (await this.pathExists(absPath)) {
      throw new Error(`Wiki page already exists: ${relPath}`);
    }

    await fs.mkdir(path.dirname(absPath), { recursive: true });
    const serialized = serializeWikiMarkdown(frontmatter, contentMd);
    await fs.writeFile(absPath, serialized, 'utf8');

    return {
      path: relPath,
      frontmatter,
      contentMd: contentMd.trim(),
    };
  }

  /**
   * 增量更新已有词条页。
   * 要求文件已存在且路径与 frontmatter 中的 category/id 一致。
   */
  async updatePage(
    relPath: string,
    frontmatter: WikiFrontmatter,
    contentMd: string,
  ): Promise<WikiPage> {
    const safePath = this.assertSafeContentPath(relPath);
    const expectedPath = `${frontmatter.category}/${frontmatter.id}.md`;
    if (safePath !== expectedPath) {
      throw new Error(
        `Frontmatter "${expectedPath}" does not match target path "${safePath}"`,
      );
    }

    const absPath = path.join(this.resolvedRoot, safePath);
    if (!(await this.pathExists(absPath))) {
      throw new Error(`Wiki page does not exist: ${safePath}`);
    }

    const serialized = serializeWikiMarkdown(frontmatter, contentMd);
    await fs.writeFile(absPath, serialized, 'utf8');

    return {
      path: safePath,
      frontmatter,
      contentMd: contentMd.trim(),
    };
  }

  /**
   * 在 career/ 与 knowledge/ 全部词条中执行关键词检索。
   * 按标题、标签、摘要与正文的命中加权排序，返回带上下文片段的命中列表。
   */
  async searchWiki(query: string, limit = 10): Promise<WikiSearchHit[]> {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    if (tokens.length === 0) {
      return [];
    }

    const pages = await this.listPages();
    const scored: Array<{ score: number; hit: WikiSearchHit }> = [];

    for (const page of pages) {
      const titleLower = page.frontmatter.title.toLowerCase();
      const summaryLower = page.frontmatter.summary.toLowerCase();
      const tagsLower = page.frontmatter.tags.join(' ').toLowerCase();
      const bodyLower = page.contentMd.toLowerCase();

      let score = 0;
      let firstMatchIndex = -1;

      for (const token of tokens) {
        if (titleLower.includes(token)) score += 5;
        if (tagsLower.includes(token)) score += 3;
        if (summaryLower.includes(token)) score += 2;
        const bodyIdx = bodyLower.indexOf(token);
        if (bodyIdx >= 0) {
          score += 1;
          if (firstMatchIndex === -1 || bodyIdx < firstMatchIndex) {
            firstMatchIndex = bodyIdx;
          }
        }
      }

      if (score === 0) {
        continue;
      }

      const snippet = buildSnippet(
        page.contentMd,
        page.frontmatter.summary,
        firstMatchIndex,
      );

      scored.push({
        score,
        hit: {
          path: page.path,
          title: page.frontmatter.title,
          category: page.frontmatter.category,
          summary: page.frontmatter.summary,
          snippet,
        },
      });
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.hit);
  }

  /**
   * 确定性重建 index.md 与 log.md。
   * 索引和日志不交由大模型直接编辑，而是每次提交/回滚前由程序根据现有页面 Frontmatter 与提交历史重建，
   * 既彻底消除索引幻觉，也防止历史回滚时在索引文件上发生 Git 合并冲突。
   */
  async rebuildIndexAndLog(
    commitRecords: WikiCommitRecord[],
    pendingEntry?: PendingLogEntry,
  ): Promise<void> {
    const pages = await this.listPages();

    const formatPageLine = (p: WikiPage) => {
      const tagsText =
        p.frontmatter.tags.length > 0
          ? ` \`[${p.frontmatter.tags.join(', ')}]\``
          : '';
      return `- [${p.frontmatter.title}](./${p.path})${tagsText} — ${p.frontmatter.summary} *(更新于 ${p.frontmatter.updated_at})*`;
    };

    const indexLines = [
      '# DevBrain LLM-Wiki 索引',
      '',
      '> 本文件由系统根据词条 Frontmatter 自动生成，请勿手动编辑。',
      '',
    ];

    // 按配置顺序确定性输出每个活跃大目录分区；已归档目录仅在仍有历史词条时展示
    for (const cat of this.categories) {
      const catPages = pages.filter((p) => p.frontmatter.category === cat.slug);
      if (cat.archived && catPages.length === 0) {
        continue;
      }
      const titleSuffix = cat.archived ? '（已归档）' : '';
      indexLines.push(`## ${cat.name}${titleSuffix} (${catPages.length})`);
      indexLines.push('');
      if (catPages.length > 0) {
        indexLines.push(...catPages.map(formatPageLine));
      } else {
        indexLines.push('*暂无词条*');
      }
      indexLines.push('');
    }

    await fs.writeFile(
      path.join(this.resolvedRoot, 'index.md'),
      indexLines.join('\n'),
      'utf8',
    );

    const logLines = [
      '# DevBrain Wiki 变更日志',
      '',
      '> 按时间倒序记录每次入库编译与回滚操作（系统自动生成）。',
      '',
    ];

    if (pendingEntry) {
      const datePart = pendingEntry.createdAt.slice(0, 10);
      const label = pendingEntry.commitLabel ?? 'pending';
      const filesPart =
        pendingEntry.changedFiles.length > 0
          ? ` | 文件: ${pendingEntry.changedFiles.join(', ')}`
          : '';
      logLines.push(
        `- **${datePart}** (\`${label}\`) — ${pendingEntry.summary}${filesPart}`,
      );
    }

    const sortedRecords = [...commitRecords].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    for (const rec of sortedRecords) {
      const datePart = rec.createdAt.slice(0, 10);
      const shortHash = rec.commitHash.slice(0, 7);
      const revertedTag = rec.revertedByHash
        ? ` **[已回滚: \`${rec.revertedByHash.slice(0, 7)}\`]**`
        : '';
      const filesPart =
        rec.changedFiles.length > 0
          ? ` | 文件: ${rec.changedFiles.join(', ')}`
          : '';
      logLines.push(
        `- **${datePart}** (\`${shortHash}\`)${revertedTag} — ${rec.summary}${filesPart}`,
      );
    }

    if (!pendingEntry && sortedRecords.length === 0) {
      logLines.push('*尚无编译入库记录*');
    }

    logLines.push('');
    await fs.writeFile(
      path.join(this.resolvedRoot, 'log.md'),
      logLines.join('\n'),
      'utf8',
    );
  }

  /** 校验 Git 工作区是否干净；若存在未提交改动则拒绝开始新一轮编译或回滚 */
  async ensureCleanWorkspace(): Promise<void> {
    const status = await this.git.status();
    if (status.files.length > 0) {
      throw new Error(
        `Wiki repository workspace is not clean: ${status.files.map((f) => f.path).join(', ')}`,
      );
    }
  }

  /** 将工作区强制还原到最近一次提交状态（用于编译异常或冲突中止时清理半成品） */
  async resetWorkspace(): Promise<void> {
    await this.git.raw(['checkout', '--', '.']);
    await this.git.raw(['clean', '-fd']);
  }

  /**
   * 原子提交本轮 Wiki 内容改动。
   * 1. 检查 career/ 与 knowledge/ 下确实存在新增或修改的文件；
   * 2. 自动重建确定性 index.md 与 log.md；
   * 3. 统一暂存并生成一条清晰的 Git Commit。
   */
  async commitChanges(params: {
    summary: string;
    existingCommits: WikiCommitRecord[];
  }): Promise<{ commitHash: string; changedFiles: string[] }> {
    const knownPrefixes = this.categories.map((c) => `${c.slug}/`);
    const porcelain = await this.git.raw(['status', '--porcelain', '-uall']);
    const changedFiles = porcelain
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, ''))
      .filter((filePath) =>
        knownPrefixes.some((prefix) => filePath.startsWith(prefix)),
      );

    if (changedFiles.length === 0) {
      throw new Error(
        `No content changes in configured Wiki directories (${knownPrefixes.join(', ')}) to commit`,
      );
    }

    await this.rebuildIndexAndLog(params.existingCommits, {
      createdAt: new Date().toISOString(),
      summary: params.summary,
      changedFiles,
      commitLabel: 'new',
    });

    await this.git.add(['-A']);
    await this.git.commit(`feat(wiki): ${params.summary}`);
    const commitHash = (await this.git.revparse(['HEAD'])).trim();

    return { commitHash, changedFiles };
  }

  /**
   * 查询指定历史 Commit 的文件变更清单与逐文件 Unified Diff。
   */
  async getCommitDiff(commitHash: string): Promise<WikiDiffResult> {
    await this.git.revparse(['--verify', `${commitHash}^{commit}`]);

    const summary = (
      await this.git.raw(['show', '-s', '--format=%s', commitHash])
    ).trim();

    const nameStatusRaw = await this.git.raw([
      'show',
      '--first-parent',
      '--root',
      '--name-status',
      '--format=',
      commitHash,
    ]);

    const files: WikiDiffFile[] = [];
    for (const line of nameStatusRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const parts = trimmed.split('\t');
      const code = parts[0] ?? 'M';
      const filePath = parts[parts.length - 1];
      if (!filePath) continue;

      const status = mapGitFileStatus(code);
      const diff = await this.git.raw([
        'show',
        '--first-parent',
        '--root',
        '--format=',
        commitHash,
        '--',
        filePath,
      ]);

      files.push({ path: filePath, status, diff });
    }

    return {
      commitHash,
      summary,
      files,
    };
  }

  /**
   * 一键回滚指定的 Wiki 编译提交。
   * - 因 index.md / log.md 为程序确定性生成，回滚时忽略这两个文件可能产生的伪冲突并直接重建；
   * - 若 career/ 或 knowledge/ 正文被后续提交改过同一段落导致真实合并冲突，
   *   立即执行 git revert --abort 并还原工作区，绝不把冲突标记留在仓库里。
   */
  async revertCommit(
    commitHash: string,
    existingCommits: WikiCommitRecord[],
  ): Promise<{
    reverted: boolean;
    revertCommitHash?: string;
    conflictFiles?: string[];
    message?: string;
  }> {
    await this.ensureCleanWorkspace();
    await this.git.revparse(['--verify', `${commitHash}^{commit}`]);

    let revertErrored = false;
    try {
      await this.git.raw(['revert', '--no-commit', commitHash]);
    } catch {
      revertErrored = true;
    }

    const unmergedRaw = await this.git.raw([
      'diff',
      '--name-only',
      '--diff-filter=U',
    ]);
    const unmergedFiles = unmergedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const realContentConflicts = unmergedFiles.filter(
      (f) => f !== 'index.md' && f !== 'log.md',
    );

    if (realContentConflicts.length > 0 || (revertErrored && unmergedFiles.length === 0)) {
      try {
        await this.git.raw(['revert', '--abort']);
      } catch {
        // 如果尚未进入 CHERRY_PICK/REVERT 状态则忽略 abort 异常，交由下面统一清理
      }
      await this.resetWorkspace();

      return {
        reverted: false,
        conflictFiles: realContentConflicts,
        message:
          realContentConflicts.length > 0
            ? `Cannot auto-revert due to conflicts in: ${realContentConflicts.join(', ')}`
            : 'Git revert failed before producing merge conflicts',
      };
    }

    const updatedHistory = existingCommits.map((rec) =>
      rec.commitHash === commitHash
        ? { ...rec, revertedByHash: 'reverted' }
        : rec,
    );

    // 若本次回滚删掉了某个板块下的最后一篇词条，Git 会顺带删掉空目录，这里补建全部活跃目录以保持结构稳定
    await this.ensureCategoryDirs();

    await this.rebuildIndexAndLog(updatedHistory, {
      createdAt: new Date().toISOString(),
      summary: `回滚编译提交 ${commitHash.slice(0, 7)}`,
      changedFiles: [],
      commitLabel: 'revert',
    });

    await this.git.add(['-A']);
    await this.git.commit(`revert(wiki): revert ${commitHash.slice(0, 7)}`);
    const revertCommitHash = (await this.git.revparse(['HEAD'])).trim();

    return {
      reverted: true,
      revertCommitHash,
    };
  }

  /**
   * 若配置了私有 Git 远端备份，则尝试推送当前分支；网络或认证失败仅返回错误不阻断主流程。
   */
  async pushToRemote(
    gitRemote: GitRemoteConfig,
  ): Promise<{ pushed: boolean; error?: string }> {
    if (!gitRemote.enabled || !gitRemote.remoteUrl) {
      return { pushed: false };
    }

    try {
      const remotes = await this.git.getRemotes(true);
      const hasOrigin = remotes.some((r) => r.name === 'origin');
      if (hasOrigin) {
        await this.git.remote(['set-url', 'origin', gitRemote.remoteUrl]);
      } else {
        await this.git.addRemote('origin', gitRemote.remoteUrl);
      }

      await this.git.push('origin', gitRemote.branch || 'main');
      return { pushed: true };
    } catch (error) {
      return {
        pushed: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'ENOENT'
  );
}

function mapGitFileStatus(
  code: string,
): 'added' | 'modified' | 'deleted' | 'renamed' {
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('D')) return 'deleted';
  if (code.startsWith('R')) return 'renamed';
  return 'modified';
}

function normalizeCategories(
  categories: KnowledgeCategoryConfig[],
): KnowledgeCategoryConfig[] {
  const base =
    categories.length > 0 ? categories : DEFAULT_KNOWLEDGE_CATEGORIES;
  return base.map((c) => ({ ...c }));
}

function buildSnippet(
  contentMd: string,
  fallbackSummary: string,
  matchIndex: number,
): string {
  if (matchIndex < 0 || !contentMd) {
    return fallbackSummary;
  }
  const start = Math.max(0, matchIndex - 40);
  const end = Math.min(contentMd.length, matchIndex + 120);
  const slice = contentMd.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '...' : ''}${slice}${end < contentMd.length ? '...' : ''}`;
}
