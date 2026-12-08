/**
 * 今日简报审阅页（默认首页）。
 * 核心闭环：
 * 1. 顶部支持按日期切换或「立即生成今日简报」（手动触发后台蒸馏）；
 * 2. 中间流式展示待审卡片，支持一键入库、丢弃或展开编辑正文与补充高优先级 userNote；
 * 3. 当存在已选入库（approved）的卡片时，底部吸底操作栏一键提交触发 WikiCompilerAgent 编译写入 Git。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowsClockwise,
  BookOpenText,
  CalendarBlank,
  CheckCircle,
  GitCommit,
  Sparkle,
} from '@phosphor-icons/react';
import type {
  DailyBriefing,
  KnowledgeCategoryConfig,
  UpdateDraftCardRequest,
} from '@devbrain/shared';
import { DraftCardItem } from '../components/DraftCardItem.js';
import type { ToastNotice } from '../components/AppShell.js';
import {
  ApiError,
  type DevBrainApiClient,
  type SubmitReviewApiResponse,
} from '../lib/api-client.js';

interface BriefingPageProps {
  client: DevBrainApiClient;
  categories: KnowledgeCategoryConfig[];
  onNotify: (notice: ToastNotice) => void;
  onNavigateWiki: () => void;
}

export function BriefingPage({
  client,
  categories,
  onNotify,
  onNavigateWiki,
}: BriefingPageProps) {
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    getTodayDateString(),
  );
  const [briefing, setBriefing] = useState<DailyBriefing | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [compileResult, setCompileResult] =
    useState<SubmitReviewApiResponse | null>(null);

  const loadLatest = useCallback(async () => {
    setLoading(true);
    try {
      const res = await client.getLatestBriefing();
      setBriefing(res.briefing);
      if (res.briefing) {
        setSelectedDate(res.briefing.briefingDate);
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '加载简报失败',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [client, onNotify]);

  const loadByDate = useCallback(
    async (dateStr: string) => {
      setLoading(true);
      setCompileResult(null);
      try {
        const res = await client.getBriefingByDate(dateStr);
        setBriefing(res.briefing);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setBriefing(null);
        } else if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message: err instanceof Error ? err.message : '查询简报失败',
          });
        }
      } finally {
        setLoading(false);
      }
    },
    [client, onNotify],
  );

  useEffect(() => {
    void loadLatest();
  }, [loadLatest]);

  async function handleGenerate() {
    setGenerating(true);
    setCompileResult(null);
    try {
      const res = await client.generateBriefing(selectedDate);
      setBriefing(res.briefing);
      if (res.processedSegmentCount === 0) {
        onNotify({
          type: 'success',
          message: '当前没有新的未蒸馏会话增量。',
        });
      } else {
        onNotify({
          type: 'success',
          message: `已处理 ${res.processedSegmentCount} 段采集增量，新生成 ${res.generatedCardCount} 张待审卡片。`,
        });
      }
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '生成简报失败',
      });
    } finally {
      setGenerating(false);
    }
  }

  async function handleUpdateCard(
    cardId: string,
    patch: UpdateDraftCardRequest,
  ) {
    setBusyCardId(cardId);
    try {
      const res = await client.updateCard(cardId, patch);
      setBriefing(res.briefing);
      // 编辑详情保存时给出明确提示；单纯勾选入库/丢弃保留即时视觉状态切换不刷屏
      if (
        patch.title !== undefined ||
        patch.summary !== undefined ||
        patch.contentMd !== undefined ||
        patch.category !== undefined ||
        patch.tags !== undefined ||
        patch.userNote !== undefined
      ) {
        onNotify({ type: 'success', message: '卡片修改已保存。' });
      }
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '更新卡片失败',
      });
    } finally {
      setBusyCardId(null);
    }
  }

  async function handleSubmitReview() {
    if (!briefing) return;
    setSubmitting(true);
    try {
      const res = await client.submitReview(briefing.id, {});
      setBriefing(res.briefing);
      if (res.compiled) {
        setCompileResult(res);
        onNotify({
          type: 'success',
          message: `已将 ${res.compiledCardIds.length} 张卡片编译写入 Wiki 并完成 Git 提交。`,
        });
      } else {
        onNotify({
          type: 'success',
          message: '已更新今日简报审阅状态。',
        });
      }
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : 'Wiki 编译提交失败',
      });
    } finally {
      setSubmitting(false);
    }
  }

  const cards = briefing?.cards ?? [];
  const pendingCount = cards.filter((c) => c.reviewStatus === 'pending').length;
  const approvedCount = cards.filter(
    (c) => c.reviewStatus === 'approved',
  ).length;
  const compiledCount = cards.filter(
    (c) => c.reviewStatus === 'compiled',
  ).length;
  const discardedCount = cards.filter(
    (c) => c.reviewStatus === 'discarded',
  ).length;

  return (
    <div className="space-y-5">
      {/* 顶部控制条：日期切换 + 立即蒸馏按钮 */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
          每日简报
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
            <CalendarBlank size={16} className="text-slate-400" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedDate(next);
                if (next) void loadByDate(next);
              }}
              className="text-sm text-slate-700 bg-transparent focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={() => void loadLatest()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <ArrowsClockwise size={15} />
            最新
          </button>

          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerate()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs sm:text-sm font-medium text-white hover:bg-emerald-700 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
          >
            <Sparkle size={16} weight="fill" />
            {generating ? '正在蒸馏...' : '立即生成今日简报'}
          </button>
        </div>
      </div>

      {/* 编译成功后的 Git Commit 回执卡片 */}
      {compileResult?.compiled && compileResult.commitHash && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-1 text-sm text-emerald-900">
            <div className="font-semibold flex items-center gap-1.5">
              <CheckCircle size={18} className="text-emerald-600" />
              Wiki 编译入库成功
            </div>
            <div className="text-xs text-emerald-800 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 font-mono bg-white/80 px-2 py-0.5 rounded border border-emerald-200">
                <GitCommit size={13} />
                {compileResult.commitHash.slice(0, 7)}
              </span>
              <span>
                变更文件：{compileResult.changedFiles.join('、') || '无'}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onNavigateWiki}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white border border-emerald-300 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100 shrink-0 cursor-pointer"
          >
            <BookOpenText size={15} />
            去 Wiki 查看词条
          </button>
        </div>
      )}

      {/* 主内容区域：加载骨架 / 空态 / 概览与卡片流 */}
      {loading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => (
            <div
              key={i}
              className="rounded-2xl border border-slate-200 bg-white p-5 animate-pulse space-y-3"
            >
              <div className="h-4 w-32 bg-slate-200 rounded" />
              <div className="h-5 w-2/3 bg-slate-200 rounded" />
              <div className="h-4 w-full bg-slate-100 rounded" />
            </div>
          ))}
        </div>
      ) : !briefing ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <p className="text-sm font-medium text-slate-700">
            {selectedDate} 还没有生成简报
          </p>
          <p className="text-xs text-slate-500 mt-1.5 max-w-md mx-auto">
            确保本地采集器已同步 Codex / Gemini 日志，或者去「快捷投喂」贴一条学习笔记，然后点击右上角「立即生成今日简报」。
          </p>
        </div>
      ) : (
        <>
          {/* 当日简报概览与状态统计条 */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <div className="text-xs font-medium text-slate-500">
                简报日期：{briefing.briefingDate}
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                  待审 {pendingCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700">
                  待入库 {approvedCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-900 text-white">
                  已入库 {compiledCount}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-400">
                  已丢弃 {discardedCount}
                </span>
              </div>
            </div>
            <p className="text-sm text-slate-700 leading-relaxed">
              {briefing.overview ?? '本批采集暂未产成总结概览。'}
            </p>
          </section>

          {cards.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-7 text-center text-sm text-slate-500">
              当日暂无待审草稿卡片。
            </div>
          ) : (
            <div className="space-y-3.5 pb-16">
              {cards.map((card) => (
                <DraftCardItem
                  key={card.id}
                  card={card}
                  categories={categories}
                  busy={busyCardId === card.id || submitting}
                  onUpdate={handleUpdateCard}
                />
              ))}
            </div>
          )}
        </>
      )}

      {/* 当存在至少 1 张已勾选入库（approved）的卡片时，底部吸底显示一键编译按钮 */}
      {approvedCount > 0 && (
        <div className="fixed bottom-16 md:bottom-4 inset-x-0 md:left-60 z-20 px-4 pointer-events-none">
          <div className="max-w-3xl mx-auto pointer-events-auto rounded-2xl border border-emerald-300 bg-white/95 backdrop-blur shadow-lg px-4 py-3 flex items-center justify-between gap-3">
            <div className="text-xs sm:text-sm text-slate-700">
              已勾选{' '}
              <span className="font-semibold text-emerald-700">
                {approvedCount}
              </span>{' '}
              张卡片等待编译入库
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleSubmitReview()}
              className="rounded-xl bg-emerald-600 px-4 py-2 text-xs sm:text-sm font-medium text-white hover:bg-emerald-700 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer shrink-0"
            >
              {submitting ? '正在编译写入 Wiki...' : '提交审阅并编译入库'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
