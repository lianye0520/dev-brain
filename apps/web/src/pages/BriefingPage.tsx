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
  CaretDown,
  CaretLeft,
  CaretRight,
  CheckCircle,
  GearSix,
  GitCommit,
  MagnifyingGlass,
  NotePencil,
  Robot,
  Sparkle,
  X,
} from '@phosphor-icons/react';
import type {
  AppSettings,
  AutonomousDigestResponse,
  BriefingCalendarDay,
  CardCategory,
  DailyBriefing,
  DraftCard,
  KnowledgeCategoryConfig,
  SessionSource,
  UpdateDraftCardRequest,
} from '@devbrain/shared';
import { DraftCardItem } from '../components/DraftCardItem.js';
import type { ToastNotice } from '../components/AppShell.js';
import {
  ApiError,
  type DevBrainApiClient,
  type SubmitReviewApiResponse,
} from '../lib/api-client.js';
import { getCategoryMeta } from '../lib/categories.js';

interface BriefingPageProps {
  client: DevBrainApiClient;
  categories: KnowledgeCategoryConfig[];
  onSettingsUpdated?: (settings: AppSettings) => void;
  onNotify: (notice: ToastNotice) => void;
  onNavigateWiki: () => void;
  onNavigateCapture?: () => void;
  onNavigateSettings?: () => void;
}

type StatusFilter = 'all' | 'pending' | 'selected' | 'discarded';
type SourceFilter = 'all' | SessionSource;
type CategoryFilter = 'all' | CardCategory;
type SlideDirection = 'next' | 'prev' | 'none';

const SOURCE_ORDER: SessionSource[] = [
  'trae',
  'workbuddy',
  'gemini',
  'codex',
  'web_clip',
  'manual',
];

const SOURCE_LABELS: Record<SessionSource, string> = {
  codex: 'Codex',
  gemini: 'Gemini',
  trae: 'Trae CN',
  workbuddy: 'WorkBuddy',
  web_clip: '浏览器划词',
  manual: '手动投喂',
};

export function BriefingPage({
  client,
  categories,
  onSettingsUpdated,
  onNotify,
  onNavigateWiki,
  onNavigateCapture,
  onNavigateSettings,
}: BriefingPageProps) {
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    getTodayDateString(),
  );
  const [calendarDays, setCalendarDays] = useState<BriefingCalendarDay[]>([]);
  const [digest, setDigest] = useState<AutonomousDigestResponse | null>(null);
  const [digestExpanded, setDigestExpanded] = useState(false);
  const [briefing, setBriefing] = useState<DailyBriefing | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideDirection, setSlideDirection] = useState<SlideDirection>('none');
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

  const resetFilters = useCallback(() => {
    setStatusFilter('all');
    setSourceFilter('all');
    setCategoryFilter('all');
    setTagFilter(null);
    setSearchQuery('');
    setOverviewExpanded(false);
    setActiveIndex(0);
    setSlideDirection('none');
  }, []);

  /** 切换日历日期或筛选条件时，回到结果集首卡并重置滑入动画 */
  useEffect(() => {
    setActiveIndex(0);
    setSlideDirection('none');
  }, [
    selectedDate,
    statusFilter,
    sourceFilter,
    categoryFilter,
    tagFilter,
    searchQuery,
  ]);

  const refreshDigest = useCallback(async () => {
    try {
      const res = await client.getAutonomousDigest();
      setDigest(res);
    } catch {
      // 战报为增强信息，失败不阻塞简报主流程
    }
  }, [client]);

  const loadLatest = useCallback(async () => {
    setLoading(true);
    resetFilters();
    try {
      const [res] = await Promise.all([
        client.getLatestBriefing(),
        refreshCalendar(),
        refreshDigest(),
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
  }, [client, onNotify, refreshCalendar, refreshDigest, resetFilters]);

  const loadByDate = useCallback(
    async (dateStr: string) => {
      setLoading(true);
      setCompileResult(null);
      resetFilters();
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
    [client, onNotify, resetFilters],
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
      resetFilters();
      void refreshCalendar();
      void refreshDigest();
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
      void refreshDigest();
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
      void refreshDigest();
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
  const selectedCount = approvedCount + compiledCount;
  const discardedCount = cards.filter(
    (c) => c.reviewStatus === 'discarded',
  ).length;

  // 统计当前日简报涉及的 Agent 来源、目录分布与高频标签
  const sourceOptions = SOURCE_ORDER.map((source) => ({
    source,
    label: SOURCE_LABELS[source],
    count: cards.filter((c) => c.sourceRefs.some((r) => r.source === source))
      .length,
  })).filter((opt) => opt.count > 0);

  const categoryCountMap = new Map<CardCategory, number>();
  const tagCountMap = new Map<string, number>();
  for (const card of cards) {
    categoryCountMap.set(
      card.category,
      (categoryCountMap.get(card.category) ?? 0) + 1,
    );
    for (const tag of card.tags) {
      tagCountMap.set(tag, (tagCountMap.get(tag) ?? 0) + 1);
    }
  }
  const categoryOptions = Array.from(categoryCountMap.entries()).map(
    ([slug, count]) => ({
      slug,
      name: getCategoryMeta(slug, categories).name,
      count,
    }),
  );
  const topTags = Array.from(tagCountMap.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([tag, count]) => ({ tag, count }));

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredCards = cards.filter((c) => {
    if (statusFilter === 'pending' && c.reviewStatus !== 'pending') {
      return false;
    }
    if (
      statusFilter === 'selected' &&
      c.reviewStatus !== 'approved' &&
      c.reviewStatus !== 'compiled'
    ) {
      return false;
    }
    if (statusFilter === 'discarded' && c.reviewStatus !== 'discarded') {
      return false;
    }
    if (
      sourceFilter !== 'all' &&
      !c.sourceRefs.some((r) => r.source === sourceFilter)
    ) {
      return false;
    }
    if (categoryFilter !== 'all' && c.category !== categoryFilter) return false;
    if (tagFilter && !c.tags.includes(tagFilter)) return false;
    if (normalizedQuery) {
      const haystack = [c.title, c.summary, c.contentMd, ...c.tags]
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const safeIndex =
    filteredCards.length > 0
      ? Math.min(activeIndex, filteredCards.length - 1)
      : 0;
  const currentCard = filteredCards[safeIndex] ?? null;

  const goPrev = useCallback(() => {
    if (safeIndex <= 0) return;
    setSlideDirection('prev');
    setActiveIndex(safeIndex - 1);
  }, [safeIndex]);

  const goNext = useCallback(() => {
    if (safeIndex >= filteredCards.length - 1) return;
    setSlideDirection('next');
    setActiveIndex(safeIndex + 1);
  }, [safeIndex, filteredCards.length]);

  const jumpToIndex = useCallback(
    (targetIdx: number) => {
      if (targetIdx < 0 || targetIdx >= filteredCards.length) return;
      setSlideDirection(
        targetIdx > safeIndex ? 'next' : targetIdx < safeIndex ? 'prev' : 'none',
      );
      setActiveIndex(targetIdx);
    },
    [filteredCards.length, safeIndex],
  );

  // 支持左右方向键切卡；输入框与文本域内保持原生光标移动不抢键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goPrev, goNext]);

  const handleViewSelected = useCallback(() => {
    setSourceFilter('all');
    setCategoryFilter('all');
    setTagFilter(null);
    setSearchQuery('');
    setStatusFilter('selected');
  }, []);

  const hasActiveFilters =
    statusFilter !== 'all' ||
    sourceFilter !== 'all' ||
    categoryFilter !== 'all' ||
    tagFilter !== null ||
    normalizedQuery.length > 0;

  const filterTabs: Array<{
    key: StatusFilter;
    label: string;
    count: number;
  }> = [
    { key: 'all', label: '全部', count: cards.length },
    { key: 'pending', label: '待审', count: pendingCount },
    { key: 'selected', label: '已选', count: selectedCount },
    { key: 'discarded', label: '已丢弃', count: discardedCount },
  ];

  const overviewText = briefing?.overview ?? '本批采集暂未产成总结概览。';
  const overviewCollapsible = overviewText.length > 95;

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

      {/* Phase 10C：可折叠 Agent 自治战报横幅（过去 24h） */}
      {digest && (
        <section className="rounded-xl border border-emerald-200/80 bg-emerald-50/50 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setDigestExpanded((v) => !v)}
              className="flex flex-1 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-left cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-900">
                <Robot size={15} className="text-emerald-700" />
                Agent 自治战报（过去 {digest.windowHours}h）
              </span>
              <span className="text-xs text-emerald-800/90 tabular-nums">
                自动入库 {digest.autoCompiledCardCount} 张 · 自动反刍{' '}
                {digest.autoDreamingCommits.length} 次 · 自动拦截{' '}
                {digest.autoInterceptedCount} 条 · 待拍板{' '}
                {digest.pendingReviewCardCount} 张
              </span>
            </button>

            <div className="flex items-center gap-2">
              {digest.autoDreamingCommits.length > 0 && (
                <button
                  type="button"
                  onClick={onNavigateWiki}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-300/80 bg-white px-2 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-50 transition cursor-pointer"
                >
                  <BookOpenText size={13} />
                  去 Wiki 审计
                </button>
              )}
              <button
                type="button"
                aria-label={digestExpanded ? '收起自治战报' : '展开自治战报'}
                onClick={() => setDigestExpanded((v) => !v)}
                className="rounded-md p-1 text-emerald-700 hover:bg-emerald-100/70 transition cursor-pointer"
              >
                {digestExpanded ? (
                  <CaretDown size={14} />
                ) : (
                  <CaretRight size={14} />
                )}
              </button>
            </div>
          </div>

          {digestExpanded && (
            <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-4 gap-2 border-t border-emerald-200/70 pt-2.5 text-xs">
              <div className="rounded-lg bg-white/80 px-2.5 py-2 border border-emerald-100">
                <div className="text-[11px] text-zinc-500">自动编译入库</div>
                <div className="mt-0.5 font-semibold text-emerald-800 tabular-nums">
                  {digest.autoCompiledCardCount} 张
                </div>
              </div>
              <div className="rounded-lg bg-white/80 px-2.5 py-2 border border-emerald-100">
                <div className="text-[11px] text-zinc-500">自动反刍提交</div>
                <div className="mt-0.5 font-semibold text-emerald-800 tabular-nums">
                  {digest.autoDreamingCommits.length} 次
                </div>
              </div>
              <div className="rounded-lg bg-white/80 px-2.5 py-2 border border-emerald-100">
                <div className="text-[11px] text-zinc-500">低价值自动拦截</div>
                <div className="mt-0.5 font-semibold text-zinc-800 tabular-nums">
                  {digest.autoInterceptedCount} 条
                </div>
              </div>
              <div className="rounded-lg bg-white/80 px-2.5 py-2 border border-emerald-100">
                <div className="text-[11px] text-zinc-500">
                  待人工拍板（含 Career / 脱敏告警）
                </div>
                <div className="mt-0.5 font-semibold text-amber-700 tabular-nums">
                  {digest.pendingReviewCardCount} 张
                  <span className="ml-1 text-[11px] font-normal text-zinc-500">
                    (C:{digest.pendingCareerCardCount} / W:
                    {digest.pendingWarningCardCount})
                  </span>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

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
        calendarDays.length === 0 ? (
          <section className="rounded-2xl border border-zinc-200/90 bg-white p-6 sm:p-8 shadow-xs space-y-6">
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 border border-emerald-200/80 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
                <Sparkle size={13} weight="fill" />
                欢迎使用 DevBrain
              </div>
              <h2 className="text-lg font-semibold tracking-tight text-zinc-950">
                3 步跑通你的个人 AI 知识大脑
              </h2>
              <p className="text-xs sm:text-sm text-zinc-500 max-w-2xl leading-relaxed">
                DevBrain 会自动采集你的 Coding Agent 对话与网页划词，默认将无敏感告警的通用技术笔记编译进本地 Git Wiki，只把履历里程碑与安全告警留给你拍板。
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-mono font-semibold text-emerald-700">
                    STEP 01
                  </div>
                  <div className="text-sm font-semibold text-zinc-900">
                    确认模型与知识目录
                  </div>
                  <p className="text-xs text-zinc-500 leading-relaxed">
                    在 <code className="font-mono text-zinc-700">.env</code> 或部署环境变量中配置 LLM API Key，并在设置页按需调整知识大目录、定时任务与推送通知。
                  </p>
                </div>
                {onNavigateSettings && (
                  <button
                    type="button"
                    onClick={onNavigateSettings}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 transition cursor-pointer"
                  >
                    <GearSix size={14} />
                    前往系统设置
                  </button>
                )}
              </div>

              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-mono font-semibold text-emerald-700">
                    STEP 02
                  </div>
                  <div className="text-sm font-semibold text-zinc-900">
                    接入任意一条数据来源
                  </div>
                  <p className="text-xs text-zinc-500 leading-relaxed">
                    启动本机采集器自动同步 Claude Code / Codex / Gemini / Trae / Antigravity / WorkBuddy，或使用浏览器插件划词，也可以先手工投喂一条笔记。
                  </p>
                </div>
                {onNavigateCapture && (
                  <button
                    type="button"
                    onClick={onNavigateCapture}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 transition cursor-pointer"
                  >
                    <NotePencil size={14} />
                    去快捷投喂试试
                  </button>
                )}
              </div>

              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-mono font-semibold text-emerald-700">
                    STEP 03
                  </div>
                  <div className="text-sm font-semibold text-zinc-900">
                    一键蒸馏与 Wiki 事后审计
                  </div>
                  <p className="text-xs text-zinc-500 leading-relaxed">
                    点击右上角「生成今日简报」即可体验自动蒸馏入库；随时进入 Wiki 查看 Markdown 词条（亦可用 Obsidian 直接打开仓库目录）或一键回滚任意提交。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onNavigateWiki}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100/70 transition cursor-pointer"
                >
                  <BookOpenText size={14} />
                  预览 Wiki 知识库
                </button>
              </div>
            </div>
          </section>
        ) : (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-zinc-50/40 p-9 text-center">
            <p className="text-sm font-medium text-zinc-700">
              {selectedDate} 还没有生成简报
            </p>
            <p className="text-xs text-zinc-500 mt-1.5 max-w-md mx-auto leading-relaxed">
              {selectedCalendarDay && selectedCalendarDay.pendingSegmentCount > 0
                ? `${selectedDate} 已采集 ${selectedCalendarDay.pendingSegmentCount} 段对话，点击右上角「生成 ${selectedDate.slice(5)} 简报」即可单独蒸馏这一天。`
                : '确保本地采集器已同步本地 Coding Agent 日志，或者去「快捷投喂」贴一条学习笔记，然后点击右上角生成这一天的简报。'}
            </p>
          </div>
        )
      ) : (
        <>
          {/* 去盒化编辑感概览条 + 审阅状态与搜索栏 + Agent/主题多维筛选 */}
          <section className="space-y-3.5 pb-4 border-b border-zinc-200/75">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <div className="text-xs font-mono text-zinc-500 tabular-nums">
                  简报日期：{briefing.briefingDate}
                </div>

                <div
                  className="inline-flex flex-wrap items-center gap-1 bg-zinc-100/85 p-1 rounded-lg"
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
                            tab.key === 'selected' && tab.count > 0
                              ? 'text-emerald-700 font-semibold'
                              : active
                                ? 'text-emerald-700'
                                : 'text-zinc-400'
                          }
                        >
                          {tab.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {cards.length > 0 && (
                <div className="relative w-full lg:w-64">
                  <MagnifyingGlass
                    size={15}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="检索标题、摘要或标签..."
                    aria-label="检索简报卡片"
                    className="w-full rounded-lg border border-zinc-200/90 bg-white pl-8 pr-8 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="清空检索"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-zinc-400 hover:text-zinc-700 cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="border-l-2 border-emerald-700 pl-3.5 py-0.5 flex items-end justify-between gap-3">
              <p
                className={`text-sm text-zinc-700 leading-relaxed ${
                  overviewExpanded || !overviewCollapsible ? '' : 'line-clamp-2'
                }`}
              >
                {overviewText}
              </p>
              {overviewCollapsible && (
                <button
                  type="button"
                  onClick={() => setOverviewExpanded((v) => !v)}
                  className="text-xs font-medium text-emerald-700 hover:text-emerald-800 shrink-0 cursor-pointer"
                >
                  {overviewExpanded ? '收起' : '展开概览'}
                </button>
              )}
            </div>

            {/* 按 Agent 来源与按主题（知识目录 + 高频标签）多维筛选条 */}
            {cards.length > 0 &&
              (sourceOptions.length > 0 ||
                categoryOptions.length > 0 ||
                topTags.length > 0) && (
                <div className="pt-1 flex flex-col gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                    {sourceOptions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-zinc-400 font-medium mr-0.5">
                          Agent
                        </span>
                        <button
                          type="button"
                          onClick={() => setSourceFilter('all')}
                          className={`rounded-md px-2 py-1 font-medium transition cursor-pointer ${
                            sourceFilter === 'all'
                              ? 'bg-zinc-900 text-white'
                              : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70'
                          }`}
                        >
                          全部
                        </button>
                        {sourceOptions.map((opt) => {
                          const active = sourceFilter === opt.source;
                          return (
                            <button
                              key={opt.source}
                              type="button"
                              onClick={() =>
                                setSourceFilter(active ? 'all' : opt.source)
                              }
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition cursor-pointer tabular-nums ${
                                active
                                  ? 'bg-zinc-900 text-white'
                                  : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70'
                              }`}
                            >
                              <span>{opt.label}</span>
                              <span
                                className={
                                  active ? 'text-zinc-300' : 'text-zinc-400'
                                }
                              >
                                {opt.count}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {categoryOptions.length > 1 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-zinc-400 font-medium mr-0.5">
                          目录
                        </span>
                        <button
                          type="button"
                          onClick={() => setCategoryFilter('all')}
                          className={`rounded-md px-2 py-1 font-medium transition cursor-pointer ${
                            categoryFilter === 'all'
                              ? 'bg-emerald-700 text-white'
                              : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70'
                          }`}
                        >
                          全部
                        </button>
                        {categoryOptions.map((opt) => {
                          const active = categoryFilter === opt.slug;
                          return (
                            <button
                              key={opt.slug}
                              type="button"
                              onClick={() =>
                                setCategoryFilter(active ? 'all' : opt.slug)
                              }
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition cursor-pointer tabular-nums ${
                                active
                                  ? 'bg-emerald-700 text-white'
                                  : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70'
                              }`}
                            >
                              <span>{opt.name}</span>
                              <span
                                className={
                                  active ? 'text-emerald-100' : 'text-zinc-400'
                                }
                              >
                                {opt.count}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {hasActiveFilters && (
                      <div className="ml-auto flex items-center gap-2 text-zinc-500 tabular-nums">
                        <span>
                          匹配 {filteredCards.length} / {cards.length} 张
                        </span>
                        <button
                          type="button"
                          onClick={resetFilters}
                          className="text-emerald-700 hover:text-emerald-800 font-medium cursor-pointer"
                        >
                          重置筛选
                        </button>
                      </div>
                    )}
                  </div>

                  {topTags.length > 0 && (
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                      <span className="text-zinc-400 font-medium shrink-0 mr-0.5">
                        主题
                      </span>
                      {topTags.map((item) => {
                        const active = tagFilter === item.tag;
                        return (
                          <button
                            key={item.tag}
                            type="button"
                            onClick={() =>
                              setTagFilter(active ? null : item.tag)
                            }
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium shrink-0 transition cursor-pointer tabular-nums ${
                              active
                                ? 'border-emerald-700 bg-emerald-50 text-emerald-800'
                                : 'border-zinc-200/85 bg-white text-zinc-600 hover:bg-zinc-50'
                            }`}
                          >
                            <span>#{item.tag}</span>
                            <span className="text-[11px] text-zinc-400">
                              {item.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
          </section>

          {cards.length === 0 ? (
            <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/40 p-7 text-center text-sm text-zinc-500">
              当日暂无待审草稿卡片。
            </div>
          ) : !currentCard ? (
            <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/40 p-7 text-center space-y-2.5">
              <p className="text-sm text-zinc-600">
                {statusFilter === 'selected'
                  ? '今天还没有选择要入库的卡片，点击「确认入库」后可在这里集中查看。'
                  : '当前筛选条件下暂无卡片。'}
              </p>
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                查看全部卡片
              </button>
            </div>
          ) : (
            <div className="space-y-3.5 pb-20">
              {/* 卡片游标进度条 + 快捷跳转 */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-3">
                  <span className="font-mono text-zinc-600 tabular-nums font-medium">
                    第 {safeIndex + 1} / {filteredCards.length} 张
                  </span>
                  <div
                    className="w-24 h-1.5 rounded-full bg-zinc-100 overflow-hidden"
                    aria-hidden="true"
                  >
                    <div
                      className="h-full rounded-full bg-emerald-600 transition-all duration-200"
                      style={{
                        width: `${((safeIndex + 1) / filteredCards.length) * 100}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <span className="hidden sm:inline text-zinc-400">
                    ← / → 切卡
                  </span>
                  {selectedCount > 0 && statusFilter !== 'selected' && (
                    <button
                      type="button"
                      onClick={handleViewSelected}
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50/80 px-2.5 py-0.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100/80 transition cursor-pointer tabular-nums"
                    >
                      查看已选 {selectedCount} 张
                    </button>
                  )}
                </div>
              </div>

              {/* 已选视图下附带横向标题快速索引条，一眼看全今天挑出的卡片 */}
              {statusFilter === 'selected' && filteredCards.length > 0 && (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  {filteredCards.map((item, idx) => {
                    const active = idx === safeIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => jumpToIndex(idx)}
                        title={item.title}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium shrink-0 max-w-[220px] transition cursor-pointer tabular-nums ${
                          active
                            ? 'bg-emerald-700 text-white border-emerald-700 shadow-xs'
                            : 'bg-white text-zinc-700 border-zinc-200/90 hover:bg-zinc-50'
                        }`}
                      >
                        <span
                          className={
                            active ? 'text-emerald-100' : 'text-zinc-400'
                          }
                        >
                          {idx + 1}.
                        </span>
                        <span className="truncate">{item.title}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* 单卡舞台：左右居中切卡箭头 + 中央带方向滑入动画的单张卡片 */}
              <div className="flex items-start gap-3 sm:gap-4">
                <button
                  type="button"
                  aria-label="上一张卡片"
                  disabled={safeIndex <= 0}
                  onClick={goPrev}
                  className="hidden sm:inline-flex shrink-0 sticky top-48 h-10 w-10 items-center justify-center rounded-full border border-zinc-200/90 bg-white text-zinc-700 shadow-xs hover:bg-zinc-50 hover:border-zinc-300 active:scale-95 transition disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                >
                  <CaretLeft size={18} weight="bold" />
                </button>

                <div className="flex-1 min-w-0">
                  <div
                    key={currentCard.id}
                    className={
                      slideDirection === 'next'
                        ? 'animate-card-next'
                        : slideDirection === 'prev'
                          ? 'animate-card-prev'
                          : ''
                    }
                  >
                    <DraftCardItem
                      card={currentCard}
                      categories={categories}
                      client={client}
                      busy={busyCardId === currentCard.id || submitting}
                      onUpdate={handleUpdateCard}
                      onSettingsUpdated={onSettingsUpdated}
                      onNotify={onNotify}
                    />
                  </div>

                  {/* 移动端紧凑上下翻卡按钮 */}
                  <div className="sm:hidden flex items-center justify-between gap-3 pt-3">
                    <button
                      type="button"
                      disabled={safeIndex <= 0}
                      onClick={goPrev}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/90 bg-white px-3.5 py-2 text-xs font-medium text-zinc-700 disabled:opacity-35 cursor-pointer"
                    >
                      <CaretLeft size={14} weight="bold" />
                      上一张
                    </button>
                    <span className="text-xs font-mono text-zinc-400 tabular-nums">
                      {safeIndex + 1} / {filteredCards.length}
                    </span>
                    <button
                      type="button"
                      disabled={safeIndex >= filteredCards.length - 1}
                      onClick={goNext}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/90 bg-white px-3.5 py-2 text-xs font-medium text-zinc-700 disabled:opacity-35 cursor-pointer"
                    >
                      下一张
                      <CaretRight size={14} weight="bold" />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  aria-label="下一张卡片"
                  disabled={safeIndex >= filteredCards.length - 1}
                  onClick={goNext}
                  className="hidden sm:inline-flex shrink-0 sticky top-48 h-10 w-10 items-center justify-center rounded-full border border-zinc-200/90 bg-white text-zinc-700 shadow-xs hover:bg-zinc-50 hover:border-zinc-300 active:scale-95 transition disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                >
                  <CaretRight size={18} weight="bold" />
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* 当存在至少 1 张已勾选入库（approved）的卡片时，底部吸底显示查看已选与一键编译按钮 */}
      {approvedCount > 0 && (
        <div className="fixed bottom-16 md:bottom-4 inset-x-0 md:left-60 z-20 px-4 pointer-events-none">
          <div className="animate-panel-in max-w-4xl mx-auto pointer-events-auto rounded-xl border border-emerald-200 bg-white/95 backdrop-blur shadow-[0_8px_28px_-6px_rgba(9,9,11,0.12)] px-4 py-3 flex items-center justify-between gap-3">
            <div className="text-xs sm:text-sm text-zinc-700">
              已勾选{' '}
              <span className="font-semibold text-emerald-700 tabular-nums">
                {approvedCount}
              </span>{' '}
              张卡片等待编译入库
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {statusFilter !== 'selected' && (
                <button
                  type="button"
                  onClick={handleViewSelected}
                  className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs sm:text-sm font-medium text-emerald-800 hover:bg-emerald-100/80 transition cursor-pointer"
                >
                  查看已选
                </button>
              )}
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleSubmitReview()}
                className="rounded-lg bg-emerald-700 px-4 py-2 text-xs sm:text-sm font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
              >
                {submitting ? '正在编译写入 Wiki...' : '提交审阅并编译入库'}
              </button>
            </div>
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
