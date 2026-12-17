/**
 * Wiki 知识库浏览与 Git 历史回滚页（WikiPage）。
 * 包含两个子标签（Linear 分段控件切换）：
 * 1. 词条浏览：桌面端采用一体化 Split-Pane（左侧筛选与词条目录 + 右侧纯净阅读区），手机端自动下钻全宽展示；
 *    支持按动态知识大目录过滤、关键词全文检索以及直接查看确定性生成的 index.md / log.md；
 * 2. 提交历史与回滚：查看每次编译提交的 Git Diff，支持二次确认一键 git revert。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowLeft,
  BookOpenText,
  Check,
  Copy,
  GitCommit,
  GitDiff,
  MagnifyingGlass,
  Warning,
  X,
} from '@phosphor-icons/react';
import type {
  CardCategory,
  KnowledgeCategoryConfig,
  WikiCommitRecord,
  WikiDiffResult,
  WikiPage as WikiPageModel,
  WikiSearchHit,
} from '@devbrain/shared';
import type { ToastNotice } from '../components/AppShell.js';
import { DreamingPanel } from '../components/DreamingPanel.js';
import { MarkdownView } from '../components/MarkdownView.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';
import { getCategoryMeta } from '../lib/categories.js';

interface WikiPageProps {
  client: DevBrainApiClient;
  categories: KnowledgeCategoryConfig[];
  onNotify: (notice: ToastNotice) => void;
}

type WikiSubTab = 'pages' | 'commits' | 'dreaming';
type CategoryFilter = 'all' | CardCategory;

type ReaderViewState =
  | { kind: 'page'; page: WikiPageModel }
  | { kind: 'system'; title: string; content: string }
  | null;

export function WikiPage({ client, categories, onNotify }: WikiPageProps) {
  const [subTab, setSubTab] = useState<WikiSubTab>('pages');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [pages, setPages] = useState<WikiPageModel[]>([]);
  const [searchHits, setSearchHits] = useState<WikiSearchHit[] | null>(null);
  const [reader, setReader] = useState<ReaderViewState>(null);
  const [loadingPages, setLoadingPages] = useState(true);

  const [commits, setCommits] = useState<WikiCommitRecord[]>([]);
  const [commitsHasMore, setCommitsHasMore] = useState(false);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [loadingMoreCommits, setLoadingMoreCommits] = useState(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);
  const [activeDiff, setActiveDiff] = useState<WikiDiffResult | null>(null);
  const [loadingDiffHash, setLoadingDiffHash] = useState<string | null>(null);
  const [confirmRevertHash, setConfirmRevertHash] = useState<string | null>(
    null,
  );
  const [revertingHash, setRevertingHash] = useState<string | null>(null);
  const [conflictAlert, setConflictAlert] = useState<{
    hash: string;
    files: string[];
    message: string;
  } | null>(null);

  const fetchPages = useCallback(
    async (cat: CategoryFilter, q: string) => {
      setLoadingPages(true);
      try {
        const res = await client.listWikiPages({
          category: cat === 'all' ? undefined : cat,
          q: q.trim() || undefined,
        });
        if (res.mode === 'search') {
          setSearchHits(res.hits);
        } else {
          setSearchHits(null);
          setPages(res.pages);
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message: err instanceof Error ? err.message : '加载 Wiki 列表失败',
          });
        }
      } finally {
        setLoadingPages(false);
      }
    },
    [client, onNotify],
  );

  const fetchCommits = useCallback(
    async (offset = 0, append = false) => {
      if (append) {
        setLoadingMoreCommits(true);
      } else {
        setLoadingCommits(true);
      }
      try {
        const res = await client.listWikiCommits({ limit: 20, offset });
        setCommits((prev) => (append ? [...prev, ...res.commits] : res.commits));
        setCommitsHasMore(Boolean(res.hasMore));
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message: err instanceof Error ? err.message : '加载提交历史失败',
          });
        }
      } finally {
        setLoadingCommits(false);
        setLoadingMoreCommits(false);
      }
    },
    [client, onNotify],
  );

  useEffect(() => {
    void fetchPages(category, query);
  }, [category, fetchPages, query]);

  useEffect(() => {
    if (subTab === 'commits') {
      void fetchCommits();
    }
  }, [subTab, fetchCommits]);

  async function handleOpenPage(pagePath: string) {
    try {
      const res = await client.getWikiPage(pagePath);
      setReader({ kind: 'page', page: res.page });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '读取词条失败',
      });
    }
  }

  async function handleOpenSystemFile(kind: 'index' | 'log') {
    try {
      const res =
        kind === 'index'
          ? await client.getWikiIndex()
          : await client.getWikiLog();
      setReader({
        kind: 'system',
        title: kind === 'index' ? 'index.md（全库索引）' : 'log.md（变更日志）',
        content: res.content,
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '读取系统文件失败',
      });
    }
  }

  async function handleOpenDiff(hash: string) {
    setLoadingDiffHash(hash);
    try {
      const diff = await client.getWikiCommitDiff(hash);
      setActiveDiff(diff);
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '获取 Git Diff 失败',
      });
    } finally {
      setLoadingDiffHash(null);
    }
  }

  async function handleConfirmRevert(hash: string) {
    setRevertingHash(hash);
    setConflictAlert(null);
    try {
      const result = await client.revertWikiCommit(hash);
      setConfirmRevertHash(null);
      onNotify({
        type: 'success',
        message: `已成功回滚提交 ${hash.slice(0, 7)}，${result.resetCardIds.length} 张卡片已重置回「待审阅」且保留备注。`,
      });
      await Promise.all([fetchCommits(), fetchPages(category, query)]);
    } catch (err) {
      setConfirmRevertHash(null);
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as
          | { conflictFiles?: string[]; message?: string }
          | undefined;
        setConflictAlert({
          hash,
          files: body?.conflictFiles ?? [],
          message:
            body?.message ??
            err.message ??
            '目标提交涉及的正文段落被后续提交修改，无法自动回滚。',
        });
      } else {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '回滚提交失败',
        });
      }
    } finally {
      setRevertingHash(null);
    }
  }

  async function handleCopyMarkdown() {
    if (!reader) return;
    const text =
      reader.kind === 'page'
        ? `# ${reader.page.frontmatter.title}\n\n${reader.page.contentMd}`
        : reader.content;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMarkdown(true);
      setTimeout(() => setCopiedMarkdown(false), 2000);
    } catch {
      onNotify({ type: 'error', message: '复制失败，请手动复制' });
    }
  }

  const showingMobileReader = Boolean(reader);
  const displayedCount =
    searchHits !== null ? searchHits.length : pages.length;

  return (
    <div className="space-y-6">
      {/* 顶部标题与 Linear 分段子标签切换 */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-950">
          Wiki 知识库
        </h1>

        <div className="inline-flex bg-zinc-100/85 rounded-lg p-1 self-start">
          <button
            type="button"
            onClick={() => setSubTab('pages')}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
              subTab === 'pages'
                ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            词条浏览
          </button>
          <button
            type="button"
            onClick={() => setSubTab('commits')}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
              subTab === 'commits'
                ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            提交历史与回滚
          </button>
          <button
            type="button"
            onClick={() => setSubTab('dreaming')}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
              subTab === 'dreaming'
                ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            反刍整理
          </button>
        </div>
      </div>

      {subTab === 'pages' ? (
        <div className="rounded-xl border border-zinc-200/80 bg-white overflow-hidden lg:grid lg:grid-cols-12 lg:divide-x lg:divide-zinc-200/80 min-h-[540px] lg:h-[calc(100dvh-10.5rem)]">
          {/* 左侧搜索与词条列表（顶部筛选固定吸顶，列表区独立滚动） */}
          <div
            className={`lg:col-span-5 bg-zinc-50/40 flex-col lg:h-full lg:overflow-hidden ${
              showingMobileReader ? 'hidden lg:flex' : 'flex'
            }`}
          >
            <div className="border-b border-zinc-200/80 p-3.5 space-y-3 bg-white/70 shrink-0">
              <div className="relative">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索标题、标签或正文关键词..."
                  className="w-full rounded-lg border border-zinc-200/90 bg-white pl-9 pr-3 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                />
                <MagnifyingGlass
                  size={16}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setCategory('all')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition ${
                      category === 'all'
                        ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/8'
                        : 'text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-950'
                    }`}
                  >
                    全部
                  </button>
                  {categories.map((cat) => (
                    <button
                      key={cat.slug}
                      type="button"
                      onClick={() => setCategory(cat.slug)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition ${
                        category === cat.slug
                          ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/8'
                          : 'text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-950'
                      }`}
                    >
                      {cat.name}
                      {cat.archived ? '（归档）' : ''}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-zinc-400 tabular-nums mr-1">
                    共 {displayedCount} 篇
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleOpenSystemFile('index')}
                    className="px-2 py-1 rounded-md border border-zinc-200/90 bg-white text-[11px] font-mono text-zinc-600 hover:bg-zinc-50 hover:text-zinc-950 cursor-pointer transition"
                  >
                    index.md
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenSystemFile('log')}
                    className="px-2 py-1 rounded-md border border-zinc-200/90 bg-white text-[11px] font-mono text-zinc-600 hover:bg-zinc-50 hover:text-zinc-950 cursor-pointer transition"
                  >
                    log.md
                  </button>
                </div>
              </div>
            </div>

            <div className="divide-y divide-zinc-200/60 flex-1 overflow-y-auto">
              {loadingPages ? (
                <div className="p-8 text-center text-xs text-zinc-400">
                  正在加载词条...
                </div>
              ) : searchHits !== null ? (
                searchHits.length === 0 ? (
                  <div className="p-8 text-center text-xs text-zinc-500">
                    未找到包含「{query}」的词条
                  </div>
                ) : (
                  searchHits.map((hit) => {
                    const isSelected =
                      reader?.kind === 'page' && reader.page.path === hit.path;
                    return (
                      <button
                        key={hit.path}
                        type="button"
                        onClick={() => void handleOpenPage(hit.path)}
                        className={`w-full text-left p-3.5 transition cursor-pointer ${
                          isSelected
                            ? 'bg-white shadow-[inset_2px_0_0_0_#047857]'
                            : 'hover:bg-white/80'
                        }`}
                      >
                        <div className="text-xs font-mono text-emerald-700 mb-0.5">
                          {hit.path}
                        </div>
                        <div className="text-sm font-semibold text-zinc-950">
                          {hit.title}
                        </div>
                        <p className="text-xs text-zinc-500 line-clamp-2 mt-1 leading-relaxed">
                          {hit.snippet}
                        </p>
                      </button>
                    );
                  })
                )
              ) : pages.length === 0 ? (
                <div className="p-8 text-center text-xs text-zinc-500 leading-relaxed">
                  Wiki 暂未沉淀词条，去「今日简报」审阅入库几张卡片吧。
                </div>
              ) : (
                pages.map((p) => {
                  const meta = getCategoryMeta(p.frontmatter.category, categories);
                  const isSelected =
                    reader?.kind === 'page' && reader.page.path === p.path;
                  return (
                    <button
                      key={p.path}
                      type="button"
                      onClick={() => setReader({ kind: 'page', page: p })}
                      className={`w-full text-left p-3.5 transition cursor-pointer ${
                        isSelected
                          ? 'bg-white shadow-[inset_2px_0_0_0_#047857]'
                          : 'hover:bg-white/80'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span
                          className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${meta.badgeClassName}`}
                        >
                          {meta.name}
                          {meta.archived ? '（归档）' : ''}
                        </span>
                        <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
                          {p.frontmatter.updated_at}
                        </span>
                      </div>
                      <div className="text-sm font-semibold text-zinc-950">
                        {p.frontmatter.title}
                      </div>
                      <p className="text-xs text-zinc-500 line-clamp-2 mt-1 leading-relaxed">
                        {p.frontmatter.summary}
                      </p>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* 右侧词条阅读器（独立滚动，元信息头部固定展示） */}
          <div
            className={`lg:col-span-7 bg-white p-5 sm:p-7 lg:h-full lg:overflow-y-auto ${
              showingMobileReader ? 'block' : 'hidden lg:block'
            }`}
          >
            {reader ? (
              <div className="animate-panel-in">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <button
                    type="button"
                    onClick={() => setReader(null)}
                    className="lg:hidden inline-flex items-center gap-1 text-xs font-medium text-emerald-700 cursor-pointer"
                  >
                    <ArrowLeft size={14} />
                    返回词条列表
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyMarkdown()}
                    className="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-zinc-200/90 bg-white text-xs text-zinc-600 hover:bg-zinc-50 hover:text-zinc-950 transition cursor-pointer"
                  >
                    {copiedMarkdown ? (
                      <>
                        <Check size={13} className="text-emerald-700" />
                        <span className="text-emerald-700">已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy size={13} />
                        <span>复制 Markdown</span>
                      </>
                    )}
                  </button>
                </div>

                {reader.kind === 'page' ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 mb-2 tabular-nums">
                      <span className="font-mono bg-zinc-100 px-2 py-0.5 rounded-md text-zinc-700">
                        {reader.page.path}
                      </span>
                      <span>更新于 {reader.page.frontmatter.updated_at}</span>
                    </div>
                    <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
                      {reader.page.frontmatter.title}
                    </h2>
                    <p className="mt-2.5 border-l-2 border-emerald-700 pl-3.5 py-0.5 text-sm text-zinc-600 leading-relaxed">
                      {reader.page.frontmatter.summary}
                    </p>
                    <div className="mt-3.5 flex flex-wrap gap-1.5 pb-4 border-b border-zinc-100">
                      {reader.page.frontmatter.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-600 text-xs"
                        >
                          #{tag}
                        </span>
                      ))}
                      {reader.page.frontmatter.sources.map((src) => (
                        <span
                          key={src}
                          className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200/75 text-xs"
                        >
                          {src}
                        </span>
                      ))}
                    </div>
                    <div className="mt-5">
                      <MarkdownView content={reader.page.contentMd} />
                    </div>
                  </>
                ) : (
                  <>
                    <h2 className="text-lg font-semibold tracking-tight text-zinc-950 pb-3 border-b border-zinc-100">
                      {reader.title}
                    </h2>
                    <div className="mt-5">
                      <MarkdownView content={reader.content} />
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="h-full min-h-[360px] flex flex-col items-center justify-center text-center text-sm text-zinc-500 gap-2.5">
                <BookOpenText size={28} className="text-zinc-300" />
                <span>从左侧选择任意词条，或打开 index.md / log.md 查看全文</span>
              </div>
            )}
          </div>
        </div>
      ) : subTab === 'dreaming' ? (
        <DreamingPanel
          client={client}
          onNotify={onNotify}
          onProposalsApplied={() => {
            void Promise.all([fetchPages(category, query), fetchCommits()]);
          }}
          onInspectCommitDiff={(hash) => void handleOpenDiff(hash)}
          onRevertCommit={(hash) => handleConfirmRevert(hash)}
        />
      ) : (
        /* 提交历史与一键回滚列表（按日期分组 + 分页加载） */
        <div className="space-y-4">
          {conflictAlert && (
            <div className="animate-panel-in rounded-xl border border-rose-200/90 bg-rose-50/80 p-4 text-sm text-rose-900 space-y-1.5">
              <div className="font-semibold flex items-center gap-1.5">
                <Warning size={18} className="text-rose-600" />
                回滚已安全中止（存在 Git 正文冲突）
              </div>
              <p className="text-xs text-rose-800">{conflictAlert.message}</p>
              {conflictAlert.files.length > 0 && (
                <div className="text-xs font-mono text-rose-700">
                  冲突文件：{conflictAlert.files.join(', ')}
                </div>
              )}
            </div>
          )}

          {loadingCommits ? (
            <div className="rounded-xl border border-zinc-200/80 bg-white p-8 text-center text-xs text-zinc-400">
              正在加载 Git 提交记录...
            </div>
          ) : commits.length === 0 ? (
            <div className="rounded-xl border border-zinc-200/80 bg-white p-9 text-center text-sm text-zinc-500">
              尚无 Wiki 编译提交记录。
            </div>
          ) : (
            <div className="space-y-4">
              {groupCommitsByDateBucket(commits).map((group) => (
                <div key={group.label} className="space-y-2">
                  <div className="text-xs font-semibold text-zinc-500 px-1">
                    {group.label} ({group.items.length})
                  </div>
                  <div className="rounded-xl border border-zinc-200/80 bg-white divide-y divide-zinc-100 overflow-hidden">
                    {group.items.map((commit) => {
                      const isReverted = Boolean(commit.revertedByHash);
                      const confirming = confirmRevertHash === commit.commitHash;
                      return (
                        <div
                          key={commit.id}
                          className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 hover:bg-zinc-50/50 transition"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex items-center gap-1 font-mono text-xs bg-zinc-100 text-zinc-700 px-2 py-0.5 rounded-md tabular-nums">
                                <GitCommit size={13} />
                                {commit.commitHash.slice(0, 7)}
                              </span>
                              {isReverted && (
                                <span className="text-xs px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200/80 font-mono tabular-nums">
                                  已回滚 ({commit.revertedByHash?.slice(0, 7)})
                                </span>
                              )}
                              <span className="text-xs text-zinc-400 tabular-nums">
                                {new Date(commit.createdAt).toLocaleString()}
                              </span>
                            </div>
                            <div className="text-sm font-medium text-zinc-950">
                              {commit.summary}
                            </div>
                            <div className="text-xs text-zinc-500 font-mono truncate">
                              {commit.changedFiles.join(', ')}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={loadingDiffHash === commit.commitHash}
                              onClick={() => void handleOpenDiff(commit.commitHash)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition"
                            >
                              <GitDiff size={15} />
                              {loadingDiffHash === commit.commitHash
                                ? '读取中...'
                                : '查看 Diff'}
                            </button>

                            {!isReverted &&
                              (confirming ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={revertingHash === commit.commitHash}
                                    onClick={() =>
                                      void handleConfirmRevert(commit.commitHash)
                                    }
                                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 cursor-pointer disabled:opacity-60 transition"
                                  >
                                    {revertingHash === commit.commitHash
                                      ? '回滚中...'
                                      : '确认回滚'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRevertHash(null)}
                                    className="rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-50 cursor-pointer transition"
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmRevertHash(commit.commitHash)
                                  }
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200/90 bg-rose-50/70 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100/80 cursor-pointer transition"
                                >
                                  <ArrowCounterClockwise size={14} />
                                  一键回滚
                                </button>
                              ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}

              {commitsHasMore && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    disabled={loadingMoreCommits}
                    onClick={() => void fetchCommits(commits.length, true)}
                    className="px-4 py-2 rounded-lg border border-zinc-200/90 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer transition"
                  >
                    {loadingMoreCommits ? '加载中…' : '加载更多提交记录'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Git Diff 弹窗 */}
      {activeDiff && (
        <div className="fixed inset-0 z-50 bg-zinc-950/40 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6">
          <div className="animate-modal-in w-full max-w-4xl max-h-[85dvh] rounded-xl bg-white border border-zinc-200/90 shadow-[0_20px_48px_-12px_rgba(9,9,11,0.18)] flex flex-col overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-zinc-200/80 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-mono text-zinc-500 tabular-nums">
                  Commit {activeDiff.commitHash.slice(0, 10)}
                </div>
                <div className="text-sm font-semibold tracking-tight text-zinc-950 truncate">
                  {activeDiff.summary}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveDiff(null)}
                aria-label="关闭 Diff 弹窗"
                className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 cursor-pointer transition"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4">
              {activeDiff.files.map((file) => (
                <div
                  key={file.path}
                  className="rounded-xl border border-zinc-200/80 overflow-hidden"
                >
                  <div className="bg-zinc-50 px-3.5 py-2 border-b border-zinc-200/80 flex items-center justify-between text-xs">
                    <span className="font-mono font-medium text-zinc-800">
                      {file.path}
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-white border border-zinc-200 text-zinc-600">
                      {file.status}
                    </span>
                  </div>
                  <pre className="p-3 text-xs font-mono overflow-x-auto bg-white leading-relaxed">
                    {file.diff.split('\n').map((line, idx) => {
                      const colorClass =
                        line.startsWith('+') && !line.startsWith('+++')
                          ? 'bg-emerald-50 text-emerald-800 block'
                          : line.startsWith('-') && !line.startsWith('---')
                            ? 'bg-rose-50 text-rose-800 block'
                            : line.startsWith('@@')
                              ? 'text-zinc-500 bg-zinc-50 block'
                              : 'text-zinc-700 block';
                      return (
                        <span key={idx} className={colorClass}>
                          {line || ' '}
                        </span>
                      );
                    })}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function groupCommitsByDateBucket(
  commits: WikiCommitRecord[],
): Array<{ label: string; items: WikiCommitRecord[] }> {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const weekAgoMs = now.getTime() - 7 * 86400_000;

  const today: WikiCommitRecord[] = [];
  const thisWeek: WikiCommitRecord[] = [];
  const older: WikiCommitRecord[] = [];

  for (const c of commits) {
    const dayStr = c.createdAt.slice(0, 10);
    const ts = Date.parse(c.createdAt);
    if (dayStr === todayStr) {
      today.push(c);
    } else if (!Number.isNaN(ts) && ts >= weekAgoMs) {
      thisWeek.push(c);
    } else {
      older.push(c);
    }
  }

  const groups: Array<{ label: string; items: WikiCommitRecord[] }> = [];
  if (today.length > 0) groups.push({ label: '今天', items: today });
  if (thisWeek.length > 0) groups.push({ label: '近 7 天', items: thisWeek });
  if (older.length > 0) groups.push({ label: '更早', items: older });
  return groups;
}
