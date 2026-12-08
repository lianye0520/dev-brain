/**
 * Wiki 知识库浏览与 Git 历史回滚页（WikiPage）。
 * 包含两个子标签：
 * 1. 词条浏览：支持关键词搜索、按 career/knowledge 过滤、查看确定性生成的 index.md/log.md；
 *    桌面端为左右分栏（列表 + 阅读器），手机端为列表下钻（带返回列表按钮）。
 * 2. 提交历史与回滚：查看每次编译提交的 Git Diff，支持二次确认一键 git revert，
 *    若遇历史正文冲突则高亮展示冲突文件列表并保持 Git 工作区干净。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowLeft,
  BookOpenText,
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
import { MarkdownView } from '../components/MarkdownView.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';
import { getCategoryMeta } from '../lib/categories.js';

interface WikiPageProps {
  client: DevBrainApiClient;
  categories: KnowledgeCategoryConfig[];
  onNotify: (notice: ToastNotice) => void;
}

type WikiSubTab = 'pages' | 'commits';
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
  const [loadingCommits, setLoadingCommits] = useState(false);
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

  const fetchCommits = useCallback(async () => {
    setLoadingCommits(true);
    try {
      const res = await client.listWikiCommits();
      setCommits(res.commits);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '加载提交历史失败',
        });
      }
    } finally {
      setLoadingCommits(false);
    }
  }, [client, onNotify]);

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

  const showingMobileReader = Boolean(reader);

  return (
    <div className="space-y-5">
      {/* 顶部标题与子标签切换 */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
            LLM-Wiki 知识库
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            纯文本 Markdown + Git 原子版本管理，随时可浏览 Diff 或安全回滚。
          </p>
        </div>

        <div className="inline-flex rounded-xl border border-slate-200 bg-white p-1 self-start">
          <button
            type="button"
            onClick={() => setSubTab('pages')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
              subTab === 'pages'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            词条浏览
          </button>
          <button
            type="button"
            onClick={() => setSubTab('commits')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
              subTab === 'commits'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            提交历史与回滚
          </button>
        </div>
      </div>

      {subTab === 'pages' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* 左侧搜索与词条列表（手机端打开阅读器时自动隐藏，让阅读器全宽展示） */}
          <div
            className={`lg:col-span-5 space-y-3 ${
              showingMobileReader ? 'hidden lg:block' : 'block'
            }`}
          >
            <div className="rounded-2xl border border-slate-200 bg-white p-3.5 space-y-3">
              <div className="relative">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索标题、标签或正文关键词..."
                  className="w-full rounded-lg border border-slate-300 pl-9 pr-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                />
                <MagnifyingGlass
                  size={16}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCategory('all')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition ${
                      category === 'all'
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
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
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {cat.name}
                      {cat.archived ? '（归档）' : ''}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleOpenSystemFile('index')}
                    className="px-2 py-1 rounded border border-slate-200 text-[11px] font-mono text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    index.md
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenSystemFile('log')}
                    className="px-2 py-1 rounded border border-slate-200 text-[11px] font-mono text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    log.md
                  </button>
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100 overflow-hidden">
              {loadingPages ? (
                <div className="p-6 text-center text-xs text-slate-400">
                  正在加载词条...
                </div>
              ) : searchHits !== null ? (
                searchHits.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    未找到包含「{query}」的词条
                  </div>
                ) : (
                  searchHits.map((hit) => (
                    <button
                      key={hit.path}
                      type="button"
                      onClick={() => void handleOpenPage(hit.path)}
                      className={`w-full text-left p-3.5 hover:bg-slate-50 transition cursor-pointer ${
                        reader?.kind === 'page' && reader.page.path === hit.path
                          ? 'bg-emerald-50/70'
                          : ''
                      }`}
                    >
                      <div className="text-xs font-medium text-emerald-700 mb-0.5">
                        {hit.path}
                      </div>
                      <div className="text-sm font-semibold text-slate-900">
                        {hit.title}
                      </div>
                      <p className="text-xs text-slate-500 line-clamp-2 mt-1">
                        {hit.snippet}
                      </p>
                    </button>
                  ))
                )
              ) : pages.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  Wiki 暂未沉淀词条，去「今日简报」审阅入库几张卡片吧。
                </div>
              ) : (
                pages.map((p) => {
                  const meta = getCategoryMeta(p.frontmatter.category, categories);
                  return (
                    <button
                      key={p.path}
                      type="button"
                      onClick={() => setReader({ kind: 'page', page: p })}
                      className={`w-full text-left p-3.5 hover:bg-slate-50 transition cursor-pointer ${
                        reader?.kind === 'page' && reader.page.path === p.path
                          ? 'bg-emerald-50/70'
                          : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span
                          className={`text-[11px] font-medium px-2 py-0.5 rounded border ${meta.badgeClassName}`}
                        >
                          {meta.name}
                          {meta.archived ? '（归档）' : ''}
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {p.frontmatter.updated_at}
                        </span>
                      </div>
                      <div className="text-sm font-semibold text-slate-900">
                        {p.frontmatter.title}
                      </div>
                      <p className="text-xs text-slate-500 line-clamp-2 mt-1">
                        {p.frontmatter.summary}
                      </p>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* 右侧词条阅读器 */}
          <div
            className={`lg:col-span-7 ${
              showingMobileReader ? 'block' : 'hidden lg:block'
            }`}
          >
            {reader ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-6">
                <button
                  type="button"
                  onClick={() => setReader(null)}
                  className="lg:hidden inline-flex items-center gap-1 text-xs font-medium text-emerald-700 mb-3 cursor-pointer"
                >
                  <ArrowLeft size={14} />
                  返回词条列表
                </button>

                {reader.kind === 'page' ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mb-2">
                      <span className="font-mono bg-slate-100 px-2 py-0.5 rounded text-slate-700">
                        {reader.page.path}
                      </span>
                      <span>更新于 {reader.page.frontmatter.updated_at}</span>
                    </div>
                    <h2 className="text-xl font-semibold text-slate-900">
                      {reader.page.frontmatter.title}
                    </h2>
                    <p className="mt-1.5 text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5">
                      {reader.page.frontmatter.summary}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5 pb-4 border-b border-slate-100">
                      {reader.page.frontmatter.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 rounded bg-slate-100 text-slate-600 text-xs"
                        >
                          #{tag}
                        </span>
                      ))}
                      {reader.page.frontmatter.sources.map((src) => (
                        <span
                          key={src}
                          className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 text-xs"
                        >
                          {src}
                        </span>
                      ))}
                    </div>
                    <div className="mt-4">
                      <MarkdownView content={reader.page.contentMd} />
                    </div>
                  </>
                ) : (
                  <>
                    <h2 className="text-lg font-semibold text-slate-900 pb-3 border-b border-slate-100">
                      {reader.title}
                    </h2>
                    <div className="mt-4">
                      <MarkdownView content={reader.content} />
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500 flex flex-col items-center gap-2">
                <BookOpenText size={28} className="text-slate-300" />
                <span>从左侧选择任意词条，或打开 index.md / log.md 查看全文</span>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* 提交历史与一键回滚列表 */
        <div className="space-y-4">
          {conflictAlert && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900 space-y-1.5">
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

          <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
            {loadingCommits ? (
              <div className="p-6 text-center text-xs text-slate-400">
                正在加载 Git 提交记录...
              </div>
            ) : commits.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                尚无 Wiki 编译提交记录。
              </div>
            ) : (
              commits.map((commit) => {
                const isReverted = Boolean(commit.revertedByHash);
                const confirming = confirmRevertHash === commit.commitHash;
                return (
                  <div
                    key={commit.id}
                    className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1 font-mono text-xs bg-slate-100 text-slate-700 px-2 py-0.5 rounded">
                          <GitCommit size={13} />
                          {commit.commitHash.slice(0, 7)}
                        </span>
                        {isReverted && (
                          <span className="text-xs px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                            已回滚 ({commit.revertedByHash?.slice(0, 7)})
                          </span>
                        )}
                        <span className="text-xs text-slate-400">
                          {new Date(commit.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <div className="text-sm font-medium text-slate-900">
                        {commit.summary}
                      </div>
                      <div className="text-xs text-slate-500 font-mono truncate">
                        {commit.changedFiles.join(', ')}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={loadingDiffHash === commit.commitHash}
                        onClick={() => void handleOpenDiff(commit.commitHash)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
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
                              className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 cursor-pointer disabled:opacity-60"
                            >
                              {revertingHash === commit.commitHash
                                ? '回滚中...'
                                : '确认回滚'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRevertHash(null)}
                              className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 cursor-pointer"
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
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50/70 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer"
                          >
                            <ArrowCounterClockwise size={14} />
                            一键回滚
                          </button>
                        ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Git Diff 弹窗 */}
      {activeDiff && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-6">
          <div className="w-full max-w-4xl max-h-[85dvh] rounded-2xl bg-white border border-slate-200 shadow-xl flex flex-col overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-mono text-slate-500">
                  Commit {activeDiff.commitHash.slice(0, 10)}
                </div>
                <div className="text-sm font-semibold text-slate-900 truncate">
                  {activeDiff.summary}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveDiff(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4">
              {activeDiff.files.map((file) => (
                <div
                  key={file.path}
                  className="rounded-xl border border-slate-200 overflow-hidden"
                >
                  <div className="bg-slate-50 px-3.5 py-2 border-b border-slate-200 flex items-center justify-between text-xs">
                    <span className="font-mono font-medium text-slate-800">
                      {file.path}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-600">
                      {file.status}
                    </span>
                  </div>
                  <pre className="p-3 text-xs font-mono overflow-x-auto bg-white leading-relaxed">
                    {file.diff.split('\n').map((line, idx) => {
                      const colorClass = line.startsWith('+') &&
                        !line.startsWith('+++')
                        ? 'bg-emerald-50 text-emerald-800 block'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'bg-rose-50 text-rose-800 block'
                          : line.startsWith('@@')
                            ? 'text-slate-500 bg-slate-50 block'
                            : 'text-slate-700 block';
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
