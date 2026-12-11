/**
 * 单张待审草稿卡片组件（DraftCardItem）。
 * 兼顾「手机睡前 10 秒快速扫读拍板」与「电脑端精细编辑 + 补充 userNote」：
 * - 顶部显示目录徽章、审阅状态、来源段数与标签；已勾选入库的卡片通过左侧 Emerald 竖条提示选中状态；
 * - 若模型自检存在可疑残留敏感词（redactionWarnings），用琥珀色横幅提示人工把关；
 * - 一键切换「入库 / 丢弃」（已编译卡片自动锁定防误改，引导先回滚 Git 再编辑）；
 * - 展开区支持查看完整 Markdown 或编辑标题、目录、摘要、正文与高优先级备注 userNote。
 */
import { useEffect, useState } from 'react';
import {
  CaretDown,
  CaretUp,
  Check,
  NotePencil,
  Sparkle,
  Trash,
  Warning,
} from '@phosphor-icons/react';
import type {
  AppSettings,
  CardCategory,
  DraftCard,
  KnowledgeCategoryConfig,
  SourceRef,
  UpdateDraftCardRequest,
} from '@devbrain/shared';
import type { DevBrainApiClient } from '../lib/api-client.js';
import { getActiveCategories, getCategoryMeta } from '../lib/categories.js';
import type { ToastNotice } from './AppShell.js';
import { CardTunerPanel } from './CardTunerPanel.js';
import { MarkdownView } from './MarkdownView.js';

interface DraftCardItemProps {
  card: DraftCard;
  categories: KnowledgeCategoryConfig[];
  client: DevBrainApiClient;
  busy?: boolean;
  onUpdate: (cardId: string, patch: UpdateDraftCardRequest) => Promise<void>;
  onSettingsUpdated?: (settings: AppSettings) => void;
  onNotify: (notice: ToastNotice) => void;
}

const STATUS_BADGE: Record<
  DraftCard['reviewStatus'],
  { label: string; className: string }
> = {
  pending: {
    label: '待审阅',
    className: 'bg-zinc-100/90 text-zinc-700 border-zinc-200/80',
  },
  approved: {
    label: '待编译入库',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200/90',
  },
  discarded: {
    label: '已丢弃',
    className: 'bg-zinc-100/70 text-zinc-400 border-zinc-200/70 line-through',
  },
  compiled: {
    label: '已入库 Wiki',
    className: 'bg-zinc-100 text-zinc-700 border-zinc-300/80',
  },
};

type CardPanelMode = 'none' | 'view' | 'edit' | 'tune';

export function DraftCardItem({
  card,
  categories,
  client,
  busy = false,
  onUpdate,
  onSettingsUpdated,
  onNotify,
}: DraftCardItemProps) {
  const [panelMode, setPanelMode] = useState<CardPanelMode>('none');
  const expanded = panelMode !== 'none';
  const editing = panelMode === 'edit';
  const tuning = panelMode === 'tune';

  const [title, setTitle] = useState(card.title);
  const [category, setCategory] = useState<CardCategory>(card.category);
  const [summary, setSummary] = useState(card.summary);
  const [contentMd, setContentMd] = useState(card.contentMd);
  const [tagsText, setTagsText] = useState(card.tags.join(', '));
  const [userNote, setUserNote] = useState(card.userNote ?? '');

  useEffect(() => {
    setTitle(card.title);
    setCategory(card.category);
    setSummary(card.summary);
    setContentMd(card.contentMd);
    setTagsText(card.tags.join(', '));
    setUserNote(card.userNote ?? '');
  }, [card]);

  const isCompiled = card.reviewStatus === 'compiled';
  const statusInfo = STATUS_BADGE[card.reviewStatus];
  const categoryMeta = getCategoryMeta(card.category, categories);
  // 编辑下拉列表只放行活跃目录；若本卡原本在已归档目录内，仍保留当前值以免丢失
  const selectableCategories = getActiveCategories(categories);
  const hasCurrentInSelectable = selectableCategories.some(
    (c) => c.slug === card.category,
  );

  async function handleSaveDetails() {
    const parsedTags = tagsText
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);

    await onUpdate(card.id, {
      title: title.trim() || card.title,
      category,
      summary: summary.trim() || card.summary,
      contentMd: contentMd.trim() || card.contentMd,
      tags: parsedTags,
      userNote: userNote.trim() ? userNote.trim() : null,
    });
    setPanelMode('view');
  }

  return (
    <article
      className={`rounded-xl border bg-white p-5 sm:p-6 transition-all duration-150 ${
        card.reviewStatus === 'approved'
          ? 'border-emerald-200/90 border-l-[3px] border-l-emerald-700 bg-emerald-50/15 shadow-[0_2px_12px_-4px_rgba(4,120,87,0.1)]'
          : card.reviewStatus === 'discarded'
            ? 'border-zinc-200/70 bg-zinc-50/50 opacity-65'
            : 'border-zinc-200/85 hover:border-zinc-300/90 hover:shadow-[0_4px_16px_-4px_rgba(9,9,11,0.06)]'
      }`}
    >
      {/* 顶部轻量元信息行：目录、来源日期（仅非待审状态才额外显式徽章，减少视觉噪音） */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${categoryMeta.badgeClassName}`}
          >
            {categoryMeta.name}
            {categoryMeta.archived ? '（已归档）' : ''}
          </span>
          {card.reviewStatus !== 'pending' && (
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${statusInfo.className}`}
            >
              {statusInfo.label}
            </span>
          )}
          {card.sourceRefs.length > 0 && (
            <span
              title={`源自 ${card.sourceRefs.length} 段素材`}
              className="text-xs text-zinc-400 tabular-nums inline-flex items-center gap-1.5"
            >
              <span>
                {card.sourceRefs.length > 1
                  ? `${formatSourceSummary(card.sourceRefs)} · ${card.sourceRefs.length} 段`
                  : formatSourceSummary(card.sourceRefs)}
              </span>
              {card.sourceRefs.find((r) => r.url)?.url && (
                <a
                  href={card.sourceRefs.find((r) => r.url)!.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-emerald-700 hover:underline truncate max-w-[180px]"
                  title={
                    card.sourceRefs.find((r) => r.url)?.pageTitle ||
                    card.sourceRefs.find((r) => r.url)?.url
                  }
                >
                  原文链接
                </a>
              )}
            </span>
          )}
          {!expanded && card.redactionWarnings.length > 0 && (
            <button
              type="button"
              onClick={() => setPanelMode('view')}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50/90 text-amber-800 border border-amber-200/80 hover:bg-amber-100/80 transition cursor-pointer"
            >
              <Warning size={12} className="text-amber-600" />
              需复核敏感词
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => setPanelMode((prev) => (prev === 'none' ? 'view' : 'none'))}
          className="inline-flex items-center gap-1 text-xs font-medium text-zinc-500 hover:text-zinc-950 transition cursor-pointer"
        >
          {expanded ? '收起详情' : '展开详情'}
          {expanded ? <CaretUp size={14} /> : <CaretDown size={14} />}
        </button>
      </div>

      {/* 标题与手机端快速扫读摘要 */}
      <h3 className="text-base sm:text-[17px] font-semibold tracking-tight text-zinc-950 leading-snug">
        {card.title}
      </h3>
      <p
        className={`mt-2 text-sm text-zinc-600 leading-relaxed ${
          expanded ? '' : 'line-clamp-2'
        }`}
      >
        {card.summary}
      </p>

      {/* 已填写的补充备注高亮回显 */}
      {card.userNote && !editing && (
        <div className="mt-3 rounded-lg border border-emerald-200/80 bg-emerald-50/50 px-3 py-2 text-xs text-emerald-950">
          <span className="font-semibold">我的补充备注：</span>
          <span>{card.userNote}</span>
        </div>
      )}

      {/* 轻量标签行：折叠态克制展示最多 3 个无边框标签，展开后显示完整集合 */}
      {card.tags.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-zinc-400">
          {(expanded ? card.tags : card.tags.slice(0, 3)).map((tag) => (
            <span key={tag}>#{tag}</span>
          ))}
          {!expanded && card.tags.length > 3 && (
            <span className="tabular-nums text-zinc-400/80">
              +{card.tags.length - 3}
            </span>
          )}
        </div>
      )}

      {/* 快捷拍板操作栏（入库 / 丢弃 / 编辑与加备注） */}
      <div className="mt-5 pt-3.5 border-t border-zinc-100 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy || isCompiled}
            onClick={() =>
              void onUpdate(card.id, {
                reviewStatus:
                  card.reviewStatus === 'approved' ? 'pending' : 'approved',
              })
            }
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              card.reviewStatus === 'approved'
                ? 'bg-emerald-700 text-white shadow-xs hover:bg-emerald-800'
                : 'border border-emerald-700/70 text-emerald-800 bg-white hover:bg-emerald-50'
            }`}
          >
            <Check size={14} weight="bold" />
            {card.reviewStatus === 'approved' ? '已选入库' : '确认入库'}
          </button>

          <button
            type="button"
            disabled={busy || isCompiled}
            onClick={() =>
              void onUpdate(card.id, {
                reviewStatus:
                  card.reviewStatus === 'discarded' ? 'pending' : 'discarded',
              })
            }
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              card.reviewStatus === 'discarded'
                ? 'bg-zinc-200/90 text-zinc-800 hover:bg-zinc-300/80'
                : 'border border-zinc-200/90 text-zinc-600 bg-white hover:bg-zinc-50 hover:text-zinc-900'
            }`}
          >
            <Trash size={14} />
            {card.reviewStatus === 'discarded' ? '恢复待审' : '丢弃'}
          </button>
        </div>

        {!isCompiled ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setPanelMode((prev) => (prev === 'tune' ? 'none' : 'tune'))
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                tuning
                  ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200/90'
                  : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950'
              }`}
            >
              <Sparkle size={15} weight={tuning ? 'fill' : 'regular'} className="text-emerald-700" />
              {tuning ? '收起调教' : 'AI 调教'}
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setPanelMode((prev) => (prev === 'edit' ? 'none' : 'edit'))
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                editing
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950'
              }`}
            >
              <NotePencil size={15} />
              {editing ? '取消编辑' : '编辑 / 加备注'}
            </button>
          </div>
        ) : (
          <span className="text-xs text-zinc-400">
            已写入 Wiki（如需修改请到 Wiki 提交历史回滚）
          </span>
        )}
      </div>

      {/* 展开详情或编辑表单（完整敏感词复核明细收至此处，保持折叠态清爽） */}
      {expanded && (
        <div className="animate-panel-in mt-4 pt-4 border-t border-zinc-200/80 space-y-4">
          {card.redactionWarnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-xs text-amber-900">
              <Warning size={16} className="shrink-0 mt-0.5 text-amber-600" />
              <div>
                <span className="font-semibold">敏感词复核提醒：</span>
                <span>
                  模型提示可能存在内部标识（{card.redactionWarnings.join('、')}
                  ），建议编辑脱敏或确认后再入库。
                </span>
              </div>
            </div>
          )}
          {editing ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    标题
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    板块分类
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as CardCategory)}
                    className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                  >
                    {!hasCurrentInSelectable && (
                      <option value={card.category}>
                        {categoryMeta.name} ({card.category}
                        {categoryMeta.archived ? ' · 已归档' : ''})
                      </option>
                    )}
                    {selectableCategories.map((cat) => (
                      <option key={cat.slug} value={cat.slug}>
                        {cat.name} ({cat.slug})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1">
                  补充备注
                </label>
                <input
                  type="text"
                  value={userNote}
                  onChange={(e) => setUserNote(e.target.value)}
                  placeholder="例如：最终让接口 P99 降了 40%，避免踩坑"
                  className="w-full rounded-lg border border-emerald-300/90 bg-emerald-50/40 px-3 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1">
                  一句话摘要
                </label>
                <input
                  type="text"
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1">
                  标签（逗号分隔）
                </label>
                <input
                  type="text"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1">
                  Markdown 正文
                </label>
                <textarea
                  rows={8}
                  value={contentMd}
                  onChange={(e) => setContentMd(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm font-mono text-zinc-950 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPanelMode('none')}
                  className="px-3.5 py-2 rounded-lg border border-zinc-200/90 bg-white text-xs font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 cursor-pointer transition"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveDetails()}
                  className="px-4 py-2 rounded-lg bg-emerald-700 text-xs font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] cursor-pointer disabled:opacity-60 transition"
                >
                  保存修改
                </button>
              </div>
            </div>
          ) : tuning ? (
            <CardTunerPanel
              card={card}
              categories={categories}
              client={client}
              busy={busy}
              onApplyRewrite={(patch) => onUpdate(card.id, patch)}
              onSettingsUpdated={onSettingsUpdated}
              onNotify={onNotify}
              onClose={() => setPanelMode('none')}
            />
          ) : (
            <MarkdownView content={card.contentMd} />
          )}
        </div>
      )}
    </article>
  );
}

const SOURCE_DISPLAY_LABELS: Record<SourceRef['source'], string> = {
  codex: 'Codex',
  gemini: 'Gemini',
  trae: 'Trae CN',
  workbuddy: 'WorkBuddy',
  web_clip: '浏览器划词',
  manual: '手动投喂',
};

/** 将来源段归并成「工具名 · 原对话日期（或日期区间）」短标签，避免跨天补采混淆时间 */
function formatSourceSummary(refs: SourceRef[]): string {
  const sources = Array.from(
    new Set(refs.map((r) => SOURCE_DISPLAY_LABELS[r.source] ?? r.source)),
  ).join(' / ');
  const currentYear = String(new Date().getFullYear());
  const localDates = Array.from(
    new Set(
      refs
        .map((r) => toLocalDateLabel(r.capturedAt, currentYear))
        .filter((d): d is string => Boolean(d)),
    ),
  ).sort();

  if (localDates.length === 0) {
    return sources;
  }
  if (localDates.length === 1) {
    return `${sources} · ${localDates[0]}`;
  }
  return `${sources} · ${localDates[0]} ~ ${localDates[localDates.length - 1]}`;
}

function toLocalDateLabel(iso: string, currentYear: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year === currentYear ? `${month}-${day}` : `${year}-${month}-${day}`;
}
