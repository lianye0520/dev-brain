/**
 * Phase 8：Wiki 周期性「反刍 / 整理（Dreaming / Maintenance）」审阅与执行面板。
 * 严格遵循 Human-in-the-Loop：只读巡检产出整理提案（合并重复页、补充双向关联、阶段履历亮点），
 * 由用户勾选确认后再触发编译并生成独立可看 Diff、可一键回滚的 Git Commit 或当日履历草稿卡。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  GitMerge,
  LinkSimple,
  Sparkle,
  Trophy,
  X,
} from '@phosphor-icons/react';
import type { DreamingProposal } from '@devbrain/shared';
import type { ToastNotice } from './AppShell.js';
import type { DevBrainApiClient } from '../lib/api-client.js';

interface DreamingPanelProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
  onProposalsApplied: () => void;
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
}: DreamingPanelProps) {
  const [proposals, setProposals] = useState<DreamingProposal[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [lastSummary, setLastSummary] = useState<string | null>(null);

  const loadProposals = useCallback(async () => {
    setLoading(true);
    try {
      const res = await client.listDreamingProposals();
      setProposals(res.proposals);
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '加载反刍提案失败',
      });
    } finally {
      setLoading(false);
    }
  }, [client, onNotify]);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  async function handleRunDreaming() {
    setRunning(true);
    try {
      const res = await client.runDreaming();
      setLastSummary(
        `${res.summary}（扫描 ${res.graphDigest.totalPages} 篇词条，新产出 ${res.proposals.length} 条建议）`,
      );
      onNotify({
        type: 'success',
        message:
          res.proposals.length > 0
            ? `反刍巡检完成，生成 ${res.proposals.length} 条待确认整理提案。`
            : '反刍巡检完成，当前知识库结构已很整洁。',
      });
      await loadProposals();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '执行 Wiki 反刍巡检失败',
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
          `已提交 Git ${res.commitHash.slice(0, 7)}（变更 ${res.changedFiles.length} 个文件，可随时查看 Diff 或一键回滚）`,
        );
      }
      if (res.createdCardIds.length > 0) {
        parts.push(
          `已向今日简报新增 ${res.createdCardIds.length} 张阶段性履历草稿卡`,
        );
      }
      onNotify({
        type: 'success',
        message: parts.join('；') || '已执行所选反刍整理提案。',
      });
      await loadProposals();
      onProposalsApplied();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '执行反刍提案失败',
      });
    } finally {
      setApplying(false);
    }
  }

  async function handleDismiss(id: string) {
    try {
      await client.dismissDreamingProposal(id);
      setSelectedIds((prev) => prev.filter((item) => item !== id));
      await loadProposals();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '忽略提案失败',
      });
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
            <span>周期性 Wiki 反刍与整理（Dreaming）</span>
          </div>
          <p className="text-xs text-zinc-500 leading-relaxed max-w-2xl">
            只读巡检全库索引与词条正文，自动识别近义重复词条、可补双向关联的知识点以及阶段性履历亮点。
            <strong className="text-zinc-700">绝不在后台静默改写文件</strong>
            ，所有建议经你勾选确认后才会生成独立可回滚的 Git Commit 或履历草稿卡。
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
          {running ? '正在只读巡检…' : '立即反刍巡检'}
        </button>
      </div>

      {/* 待确认提案列表 */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-900">
            待确认整理提案 ({pendingProposals.length})
          </h2>
          {pendingProposals.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setSelectedIds(
                    selectedIds.length === pendingProposals.length
                      ? []
                      : pendingProposals.map((p) => p.id),
                  )
                }
                className="text-xs text-zinc-500 hover:text-zinc-900 cursor-pointer"
              >
                {selectedIds.length === pendingProposals.length
                  ? '取消全选'
                  : '全选'}
              </button>
              <button
                type="button"
                disabled={selectedIds.length === 0 || applying}
                onClick={() => void handleApplySelected()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-40 transition cursor-pointer"
              >
                <Check size={14} weight="bold" />
                {applying
                  ? '正在执行编译…'
                  : `采纳执行已选 (${selectedIds.length})`}
              </button>
            </div>
          )}
        </div>

        {loading ? (
          <div className="rounded-xl border border-zinc-200/80 p-8 text-center text-xs text-zinc-400">
            正在加载反刍整理提案…
          </div>
        ) : pendingProposals.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 p-8 text-center text-xs text-zinc-500">
            暂无待确认提案。点击上方「立即反刍巡检」或开启每周日定时反刍即可生成整理建议。
          </div>
        ) : (
          <div className="space-y-3">
            {pendingProposals.map((prop) => {
              const meta = KIND_META[prop.kind];
              const Icon = meta.icon;
              const checked = selectedIds.includes(prop.id);
              return (
                <div
                  key={prop.id}
                  className={`rounded-xl border p-4 transition ${
                    checked
                      ? 'border-emerald-300 bg-emerald-50/20'
                      : 'border-zinc-200/85 bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <label className="flex items-start gap-3 cursor-pointer flex-1 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSelect(prop.id)}
                        className="mt-1 rounded border-zinc-300 text-emerald-700 focus:ring-emerald-700"
                      />
                      <div className="space-y-1.5 min-w-0">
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
                        <p className="text-xs text-zinc-600 leading-relaxed">
                          {prop.rationale}
                        </p>
                        <p className="text-xs text-zinc-500">
                          <span className="font-medium text-zinc-700">
                            执行方案：
                          </span>
                          {prop.suggestedAction}
                        </p>
                        {prop.targetPaths.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {prop.targetPaths.map((p) => (
                              <span
                                key={p}
                                className={`font-mono text-[11px] px-2 py-0.5 rounded-md border ${
                                  prop.primaryPath === p
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                    : 'bg-zinc-100 text-zinc-600 border-zinc-200/80'
                                }`}
                              >
                                {prop.primaryPath === p ? `主词条 · ${p}` : p}
                              </span>
                            ))}
                          </div>
                        )}
                        {prop.draftCardPayload && (
                          <div className="mt-2 rounded-lg bg-zinc-50 border border-zinc-200/80 p-3 text-xs space-y-1">
                            <div className="font-semibold text-zinc-800">
                              草稿预览：{prop.draftCardPayload.title}
                            </div>
                            <div className="text-zinc-600">
                              {prop.draftCardPayload.summary}
                            </div>
                          </div>
                        )}
                      </div>
                    </label>

                    <button
                      type="button"
                      onClick={() => void handleDismiss(prop.id)}
                      title="忽略该建议"
                      className="p-1.5 rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 transition cursor-pointer shrink-0"
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 已处理历史 */}
      {historyProposals.length > 0 && (
        <div className="space-y-2.5 pt-2 border-t border-zinc-100">
          <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            近期已处理记录 ({historyProposals.length})
          </h3>
          <div className="divide-y divide-zinc-100 rounded-xl border border-zinc-200/70 bg-white">
            {historyProposals.slice(0, 10).map((prop) => {
              const meta = KIND_META[prop.kind];
              return (
                <div
                  key={prop.id}
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] border ${
                        prop.status === 'applied'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200/80'
                          : 'bg-zinc-100 text-zinc-500 border-zinc-200'
                      }`}
                    >
                      {prop.status === 'applied' ? '已执行' : '已忽略'}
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
                        ? '已生成草稿卡'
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
