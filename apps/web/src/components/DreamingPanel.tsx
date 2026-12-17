/**
 * Phase 8 / 10A：周期性 Wiki「自动反刍与事后审计（Auto-Dreaming）」面板。
 * 默认自治运行：巡检发现的重复词条合并与双向关联直接自动编译并生成独立 Git Commit，
 * 用户在此处进行事后审计——查看自动整理战报、一键看逐行 Diff 或一键 git revert 撤销；
 * 若并发锁占用导致部分提案留存 pending，也保留兜底勾选执行入口。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  Check,
  GitCommit,
  GitDiff,
  GitMerge,
  LinkSimple,
  Sparkle,
  Trophy,
  X,
} from '@phosphor-icons/react';
import type { DreamingProposal, WikiCommitRecord } from '@devbrain/shared';
import type { ToastNotice } from './AppShell.js';
import type { DevBrainApiClient } from '../lib/api-client.js';

interface DreamingPanelProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
  onProposalsApplied: () => void;
  onInspectCommitDiff?: (hash: string) => void;
  onRevertCommit?: (hash: string) => Promise<void>;
}

const KIND_META: Record<
  DreamingProposal['kind'],
  { label: string; className: string; icon: typeof GitMerge }
> = {
  merge_pages: {
    label: '合并重复词条',
    className: 'bg-amber-50 text-amber-800 border-amber-200/80',
    icon: GitMerge,
  },
  add_cross_links: {
    label: '补充双向关联',
    className: 'bg-sky-50 text-sky-800 border-sky-200/80',
    icon: LinkSimple,
  },
  career_milestone: {
    label: '阶段性履历亮点',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200/80',
    icon: Trophy,
  },
};

export function DreamingPanel({
  client,
  onNotify,
  onProposalsApplied,
  onInspectCommitDiff,
  onRevertCommit,
}: DreamingPanelProps) {
  const [proposals, setProposals] = useState<DreamingProposal[]>([]);
  const [autoCommits, setAutoCommits] = useState<WikiCommitRecord[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [revertingHash, setRevertingHash] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [propRes, commitsRes] = await Promise.all([
        client.listDreamingProposals(),
        client.listWikiCommits({ limit: 30, offset: 0 }),
      ]);
      setProposals(propRes.proposals);
      setAutoCommits(
        commitsRes.commits.filter(
          (c) =>
            c.summary.startsWith('[自动反刍]') ||
            c.summary.startsWith('[反刍整理]'),
        ),
      );
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '加载反刍记录失败',
      });
    } finally {
      setLoading(false);
    }
  }, [client, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleRunDreaming() {
    setRunning(true);
    try {
      const res = await client.runDreaming();
      const commitHash = res.autoApplied?.commitHash;
      const createdCards = res.autoApplied?.createdCardIds.length ?? 0;

      const outcomeParts: string[] = [
        `扫描 ${res.graphDigest.totalPages} 篇词条`,
      ];
      if (commitHash) {
        outcomeParts.push(
          `已自动合并/补链并提交 ${commitHash.slice(0, 7)}（变更 ${res.autoApplied?.changedFiles.length ?? 0} 个文件）`,
        );
      }
      if (createdCards > 0) {
        outcomeParts.push(`已生成 ${createdCards} 张履历亮点草稿卡至今日简报`);
      }
      if (!commitHash && createdCards === 0) {
        outcomeParts.push('当前知识库结构已很整洁，无需调整');
      }

      setLastSummary(`${res.summary}（${outcomeParts.join('；')}）`);
      onNotify({
        type: 'success',
        message:
          commitHash || createdCards > 0
            ? `自动反刍完成：${outcomeParts.slice(1).join('；')}`
            : '自动反刍巡检完成，当前知识库结构已很整洁。',
      });
      await loadData();
      if (commitHash) {
        onProposalsApplied();
      }
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '执行 Wiki 自动反刍失败',
      });
    } finally {
      setRunning(false);
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handleApplySelected() {
    if (selectedIds.length === 0) return;
    setApplying(true);
    try {
      const res = await client.applyDreamingProposals(selectedIds);
      setSelectedIds([]);
      const parts: string[] = [];
      if (res.commitHash) {
        parts.push(
          `已提交 Git ${res.commitHash.slice(0, 7)}（变更 ${res.changedFiles.length} 个文件）`,
        );
      }
      if (res.createdCardIds.length > 0) {
        parts.push(`已生成 ${res.createdCardIds.length} 张阶段性履历草稿卡`);
      }
      onNotify({
        type: 'success',
        message: parts.join('；') || '已执行所选反刍整理。',
      });
      await loadData();
      onProposalsApplied();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '执行反刍整理失败',
      });
    } finally {
      setApplying(false);
    }
  }

  async function handleDismiss(id: string) {
    try {
      await client.dismissDreamingProposal(id);
      setSelectedIds((prev) => prev.filter((item) => item !== id));
      await loadData();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '忽略提案失败',
      });
    }
  }

  async function handleQuickRevert(hash: string) {
    if (!onRevertCommit) return;
    setRevertingHash(hash);
    try {
      await onRevertCommit(hash);
      await loadData();
    } finally {
      setRevertingHash(null);
    }
  }

  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const historyProposals = proposals.filter((p) => p.status !== 'pending');

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
            <Sparkle size={17} className="text-emerald-700" weight="duotone" />
            <span>周期性 Wiki 自动反刍与事后审计（Auto-Dreaming）</span>
          </div>
          <p className="text-xs text-zinc-500 leading-relaxed max-w-2xl">
            巡检发现的重复词条合并与双向关联会
            <strong className="text-zinc-700">直接自动编译并生成独立 Git Commit</strong>
            ，阶段性履历亮点自动进入今日简报；你只需在事后抽查 Diff 或一键回滚，无需每次手动审批。
          </p>
          {lastSummary && (
            <p className="text-xs text-emerald-800 bg-emerald-50/80 border border-emerald-200/70 rounded-lg px-2.5 py-1.5 mt-2">
              {lastSummary}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleRunDreaming()}
          disabled={running}
          className="shrink-0 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-60 transition cursor-pointer"
        >
          <Sparkle size={14} weight="fill" />
          {running ? '正在自动反刍…' : '立即自动反刍'}
        </button>
      </div>

      {/* 自动反刍 Git 提交战报（事后审计主视图） */}
      <div className="space-y-3">
        <h2 className="text-sm font-semibold text-zinc-900">
          自动反刍 Git 战报 ({autoCommits.length})
        </h2>
        {loading ? (
          <div className="rounded-xl border border-zinc-200/80 p-8 text-center text-xs text-zinc-400">
            正在加载反刍战报…
          </div>
        ) : autoCommits.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 p-8 text-center text-xs text-zinc-500">
            暂无自动反刍提交记录。点击上方「立即自动反刍」或等待每周日定时任务执行。
          </div>
        ) : (
          <div className="space-y-2.5">
            {autoCommits.map((commit) => (
              <div
                key={commit.id}
                className="rounded-xl border border-zinc-200/85 bg-white p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 font-mono text-xs px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-700">
                      <GitCommit size={13} />
                      {commit.commitHash.slice(0, 7)}
                    </span>
                    {commit.revertedByHash ? (
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-zinc-100 text-zinc-500 border border-zinc-200">
                        已回滚 ({commit.revertedByHash.slice(0, 7)})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-50 text-emerald-700 border border-emerald-200/80">
                        已自动落盘
                      </span>
                    )}
                    <span className="text-xs font-mono text-zinc-400">
                      {commit.createdAt.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <div className="text-sm font-medium text-zinc-900">
                    {commit.summary}
                  </div>
                  <div className="text-xs font-mono text-zinc-500 truncate">
                    变更文件：{commit.changedFiles.join(', ')}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {onInspectCommitDiff && (
                    <button
                      type="button"
                      onClick={() => onInspectCommitDiff(commit.commitHash)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition"
                    >
                      <GitDiff size={14} />
                      查看 Diff
                    </button>
                  )}
                  {onRevertCommit && !commit.revertedByHash && (
                    <button
                      type="button"
                      disabled={revertingHash === commit.commitHash}
                      onClick={() => void handleQuickRevert(commit.commitHash)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50/60 text-xs font-medium text-rose-700 hover:bg-rose-100/70 disabled:opacity-50 cursor-pointer transition"
                    >
                      <ArrowCounterClockwise size={14} />
                      {revertingHash === commit.commitHash ? '回滚中…' : '一键撤销'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 仅在编译锁占用等异常场景下保留待执行提案兜底 */}
      {pendingProposals.length > 0 && (
        <div className="space-y-3 pt-2 border-t border-zinc-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-zinc-900">
              待补执行提案 ({pendingProposals.length})
            </h2>
            <button
              type="button"
              disabled={selectedIds.length === 0 || applying}
              onClick={() => void handleApplySelected()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-40 transition cursor-pointer"
            >
              <Check size={14} weight="bold" />
              {applying ? '正在执行…' : `补执行已选 (${selectedIds.length})`}
            </button>
          </div>
          <div className="space-y-2.5">
            {pendingProposals.map((prop) => {
              const meta = KIND_META[prop.kind];
              const Icon = meta.icon;
              const checked = selectedIds.includes(prop.id);
              return (
                <div
                  key={prop.id}
                  className="rounded-xl border border-zinc-200/85 bg-white p-4 flex items-start justify-between gap-3"
                >
                  <label className="flex items-start gap-3 cursor-pointer flex-1 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(prop.id)}
                      className="mt-1 rounded border-zinc-300 text-emerald-700"
                    />
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${meta.className}`}
                        >
                          <Icon size={12} />
                          {meta.label}
                        </span>
                        <span className="text-sm font-semibold text-zinc-950">
                          {prop.title}
                        </span>
                      </div>
                      <p className="text-xs text-zinc-600">{prop.rationale}</p>
                    </div>
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleDismiss(prop.id)}
                    className="p-1.5 rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 cursor-pointer"
                  >
                    <X size={15} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 历史提案明细 */}
      {historyProposals.length > 0 && (
        <div className="space-y-2.5 pt-2 border-t border-zinc-100">
          <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            反刍执行明细 ({historyProposals.length})
          </h3>
          <div className="divide-y divide-zinc-100 rounded-xl border border-zinc-200/70 bg-white max-h-64 overflow-y-auto">
            {historyProposals.slice(0, 15).map((prop) => {
              const meta = KIND_META[prop.kind];
              return (
                <div
                  key={prop.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] border ${
                        prop.status === 'applied'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200/80'
                          : 'bg-zinc-100 text-zinc-500 border-zinc-200'
                      }`}
                    >
                      {prop.status === 'applied' ? '已自动执行' : '已忽略'}
                    </span>
                    <span className="text-zinc-400">{meta.label}</span>
                    <span className="font-medium text-zinc-800 truncate">
                      {prop.title}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-400">
                    {prop.appliedCommitHash
                      ? `commit ${prop.appliedCommitHash.slice(0, 7)}`
                      : prop.createdCardId
                        ? '已生成履历草稿卡'
                        : prop.updatedAt.slice(0, 10)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
