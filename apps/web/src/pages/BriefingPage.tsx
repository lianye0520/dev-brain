/**
 * 今日简报审阅页（默认首页）。
 * 核心闭环：
 * 1. 顶部支持按日期切换或「立即生成今日简报」（手动触发后台蒸馏）；
 * 2. 中间采用去盒化编辑感概览条 + 交互式分段状态筛选器，流式展示待审卡片；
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
  AppSettings,
  BriefingCalendarDay,
  DailyBriefing,
  DraftCard,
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
  onSettingsUpdated?: (settings: AppSettings) => void;
  onNotify: (notice: ToastNotice) => void;
  onNavigateWiki: () => void;
}

type StatusFilter = 'all' | DraftCard['reviewStatus'];

export function BriefingPage({
  client,
  categories,
  onSettingsUpdated,
  onNotify,
  onNavigateWiki,
}: BriefingPageProps) {
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    getTodayDateString(),
  );
  const [calendarDays, setCalendarDays] = useState<BriefingCalendarDay[]>([]);
  const [briefing, setBriefing] = useState<DailyBriefing | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [compileResult, setCompileResult] =
    useState<SubmitReviewApiResponse | null>(null);

  const refreshCalendar = useCallback(async () => {
    try {
      const res = await client.getBriefingCalendar(14);
      setCalendarDays(res.days);
    } catch {
      // 日历快捷条仅作辅助导航，失败时不打断主流程
    }
  }, [client]);

  const loadLatest = useCallback(async () => {
    setLoading(true);
    setStatusFilter('all');
    try {
      const [res] = await Promise.all([
        client.getLatestBriefing(),
        refreshCalendar(),
      ]);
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
  }, [client, onNotify, refreshCalendar]);

  const loadByDate = useCallback(
    async (dateStr: string) => {
      setLoading(true);
      setCompileResult(null);
      setStatusFilter('all');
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
      setStatusFilter('all');
      void refreshCalendar();
      if (res.processedSegmentCount === 0) {
        onNotify({
          type: 'success',
          message: `${selectedDate} 暂无新的未蒸馏会话。`,
        });
      } else {
        onNotify({
          type: 'success',
          message: `已处理 ${selectedDate} 的 ${res.processedSegmentCount} 段对话，新生成 ${res.generatedCardCount} 张待审卡片。`,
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
      void refreshCalendar();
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
      void refreshCalendar();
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

  const todayDate = getTodayDateString();
  const isSelectedToday = selectedDate === todayDate;
  const selectedCalendarDay = calendarDays.find((d) => d.date === selectedDate);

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

  const filteredCards =
    statusFilter === 'all'
      ? cards
      : cards.filter((c) => c.reviewStatus === statusFilter);

  const filterTabs: Array<{
    key: StatusFilter;
    label: string;
    count: number;
  }> = [
    { key: 'all', label: '全部', count: cards.length },
    { key: 'pending', label: '待审', count: pendingCount },
    { key: 'approved', label: '待入库', count: approvedCount },
    { key: 'compiled', label: '已入库', count: compiledCount },
    { key: 'discarded', label: '已丢弃', count: discardedCount },
  ];

  return (
    <div className="space-y-6">
      {/* 顶部控制条：日期切换 + 立即蒸馏按钮 */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-950">
          每日简报
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5">
            <CalendarBlank size={16} className="text-zinc-400" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedDate(next);
                if (next) void loadByDate(next);
              }}
              className="text-sm text-zinc-700 bg-transparent tabular-nums focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={() => void loadLatest()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-950 active:scale-[0.98] transition cursor-pointer"
          >
            <ArrowsClockwise size={15} />
            最新
          </button>

          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerate()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs sm:text-sm font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
          >
            <Sparkle size={16} weight="fill" />
            {generating
              ? '正在蒸馏...'
              : isSelectedToday
                ? '生成今日简报'
                : `生成 ${selectedDate.slice(5)} 简报`}
          </button>
        </div>
      </div>

      {/* 按天活跃日历快捷条：清晰列出已有简报或待蒸馏对话的日期，点击按天切换 */}
      {calendarDays.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {calendarDays.map((day) => {
            const active = day.date === selectedDate;
            const dateLabel = day.date.slice(5);
            return (
              <button
                key={day.date}
                type="button"
                onClick={() => {
                  setSelectedDate(day.date);
                  void loadByDate(day.date);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shrink-0 transition cursor-pointer tabular-nums ${
                  active
                    ? 'bg-zinc-900 text-white border-zinc-900 shadow-xs'
                    : 'bg-white text-zinc-700 border-zinc-200/90 hover:bg-zinc-50 hover:text-zinc-950'
                }`}
              >
                <span>{dateLabel}</span>
                {day.pendingSegmentCount > 0 ? (
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] ${
                      active ? 'text-amber-300' : 'text-amber-700'
                    }`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                    待蒸馏 {day.pendingSegmentCount}
                  </span>
                ) : day.pendingCardCount > 0 ? (
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] ${
                      active ? 'text-emerald-300' : 'text-emerald-700'
                    }`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    {day.pendingCardCount} 待审
                  </span>
                ) : day.hasBriefing ? (
                  <span
                    className={`text-[11px] ${
                      active ? 'text-zinc-300' : 'text-zinc-400'
                    }`}
                  >
                    {day.cardCount} 卡
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {/* 编译成功后的 Git Commit 回执卡片 */}
      {compileResult?.compiled && compileResult.commitHash && (
        <div className="animate-panel-in rounded-xl border border-emerald-200/90 bg-emerald-50/70 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-1 text-sm text-emerald-950">
            <div className="font-semibold flex items-center gap-1.5">
              <CheckCircle size={18} className="text-emerald-700" />
              Wiki 编译入库成功
            </div>
            <div className="text-xs text-emerald-800 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 font-mono bg-white/90 px-2 py-0.5 rounded-md border border-emerald-200 tabular-nums">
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
            className="inline-flex items-center gap-1.5 rounded-lg bg-white border border-emerald-300 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100/70 shrink-0 transition cursor-pointer"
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
              className="rounded-xl border border-zinc-200/80 bg-white p-5 animate-pulse space-y-3"
            >
              <div className="h-4 w-32 bg-zinc-200/80 rounded-md" />
              <div className="h-5 w-2/3 bg-zinc-200/80 rounded-md" />
              <div className="h-4 w-full bg-zinc-100 rounded-md" />
            </div>
          ))}
        </div>
      ) : !briefing ? (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-zinc-50/40 p-9 text-center">
          <p className="text-sm font-medium text-zinc-700">
            {selectedDate} 还没有生成简报
          </p>
          <p className="text-xs text-zinc-500 mt-1.5 max-w-md mx-auto leading-relaxed">
            {selectedCalendarDay && selectedCalendarDay.pendingSegmentCount > 0
              ? `${selectedDate} 已采集 ${selectedCalendarDay.pendingSegmentCount} 段对话，点击右上角「生成 ${selectedDate.slice(5)} 简报」即可单独蒸馏这一天。`
              : '确保本地采集器已同步 Codex / Gemini / Trae CN / WorkBuddy 日志，或者去「快捷投喂」贴一条学习笔记，然后点击右上角生成这一天的简报。'}
          </p>
        </div>
      ) : (
        <>
          {/* 去盒化编辑感概览条 + 交互式 Linear 分段状态筛选器 */}
          <section className="space-y-3 pb-2 border-b border-zinc-200/75">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
              <div className="text-xs font-mono text-zinc-500 tabular-nums">
                简报日期：{briefing.briefingDate}
              </div>

              <div
                className="inline-flex flex-wrap items-center gap-1 bg-zinc-100/85 p-1 rounded-lg self-start"
                role="tablist"
                aria-label="卡片状态筛选"
              >
                {filterTabs.map((tab) => {
                  const active = statusFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setStatusFilter(tab.key)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition cursor-pointer tabular-nums ${
                        active
                          ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                          : 'text-zinc-600 hover:text-zinc-950'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={
                          active ? 'text-emerald-700' : 'text-zinc-400'
                        }
                      >
                        {tab.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <p className="border-l-2 border-emerald-700 pl-3.5 py-0.5 text-sm text-zinc-700 leading-relaxed">
              {briefing.overview ?? '本批采集暂未产成总结概览。'}
            </p>
          </section>

          {cards.length === 0 ? (
            <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/40 p-7 text-center text-sm text-zinc-500">
              当日暂无待审草稿卡片。
            </div>
          ) : filteredCards.length === 0 ? (
            <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/40 p-7 text-center space-y-2.5">
              <p className="text-sm text-zinc-600">当前筛选条件下暂无卡片。</p>
              <button
                type="button"
                onClick={() => setStatusFilter('all')}
                className="inline-flex items-center rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                查看全部卡片
              </button>
            </div>
          ) : (
            <div className="space-y-3.5 pb-16">
              {filteredCards.map((card) => (
                <DraftCardItem
                  key={card.id}
                  card={card}
                  categories={categories}
                  client={client}
                  busy={busyCardId === card.id || submitting}
                  onUpdate={handleUpdateCard}
                  onSettingsUpdated={onSettingsUpdated}
                  onNotify={onNotify}
                />
              ))}
            </div>
          )}
        </>
      )}

      {/* 当存在至少 1 张已勾选入库（approved）的卡片时，底部吸底显示一键编译按钮 */}
      {approvedCount > 0 && (
        <div className="fixed bottom-16 md:bottom-4 inset-x-0 md:left-60 z-20 px-4 pointer-events-none">
          <div className="animate-panel-in max-w-3xl mx-auto pointer-events-auto rounded-xl border border-emerald-200 bg-white/95 backdrop-blur shadow-[0_8px_28px_-6px_rgba(9,9,11,0.12)] px-4 py-3 flex items-center justify-between gap-3">
            <div className="text-xs sm:text-sm text-zinc-700">
              已勾选{' '}
              <span className="font-semibold text-emerald-700 tabular-nums">
                {approvedCount}
              </span>{' '}
              张卡片等待编译入库
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleSubmitReview()}
              className="rounded-lg bg-emerald-700 px-4 py-2 text-xs sm:text-sm font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer shrink-0"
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
