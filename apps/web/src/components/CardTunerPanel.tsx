/**
 * 单卡 AI 调教与 Proposal 预览面板（CardTunerPanel）。
 * 交互原则（Transparent Human-in-the-Loop）：
 * - 输入临时指令或吐槽后，只拉取重写预览与规则改进提案，绝不自动覆盖原卡片或静默改设置；
 * - 用户可自由决定点击「应用到此卡片」（走 PATCH /api/cards/:id），以及勾选心仪的提案并「采纳选中提案并保存设置」（走 PUT /api/settings）。
 */
import { useState } from 'react';
import {
  Check,
  SlidersHorizontal,
  Sparkle,
  Warning,
  X,
} from '@phosphor-icons/react';
import {
  applyStyleTuningProposals,
  type AppSettings,
  type CardRewriteResponse,
  type DraftCard,
  type KnowledgeCategoryConfig,
  type StyleTuningProposal,
  type UpdateDraftCardRequest,
} from '@devbrain/shared';
import type { DevBrainApiClient } from '../lib/api-client.js';
import { getCategoryMeta } from '../lib/categories.js';
import type { ToastNotice } from './AppShell.js';
import { MarkdownView } from './MarkdownView.js';

interface CardTunerPanelProps {
  card: DraftCard;
  categories: KnowledgeCategoryConfig[];
  client: DevBrainApiClient;
  busy?: boolean;
  onApplyRewrite: (patch: UpdateDraftCardRequest) => Promise<void>;
  onSettingsUpdated?: (settings: AppSettings) => void;
  onNotify: (notice: ToastNotice) => void;
  onClose: () => void;
}

const QUICK_INSTRUCTIONS = [
  '压成 3 条干货',
  '按简历 STAR 口吻重写',
  '补充技术权衡与坑点',
  '以后都更精简一点',
] as const;

const DETAIL_LABEL: Record<'concise' | 'balanced' | 'detailed', string> = {
  concise: '精简',
  balanced: '均衡',
  detailed: '详尽',
};

const TONE_LABEL: Record<'pragmatic' | 'resume' | 'study', string> = {
  pragmatic: '务实工程',
  resume: '履历亮点',
  study: '学习笔记',
};

export function CardTunerPanel({
  card,
  categories,
  client,
  busy = false,
  onApplyRewrite,
  onSettingsUpdated,
  onNotify,
  onClose,
}: CardTunerPanelProps) {
  const [instruction, setInstruction] = useState('');
  const [generating, setGenerating] = useState(false);
  const [applyingRewrite, setApplyingRewrite] = useState(false);
  const [savingProposals, setSavingProposals] = useState(false);
  const [preview, setPreview] = useState<CardRewriteResponse | null>(null);
  const [selectedIndexes, setSelectedIndexes] = useState<number[]>([]);
  const [proposalsAdopted, setProposalsAdopted] = useState(false);

  async function handleGeneratePreview() {
    const trimmed = instruction.trim();
    if (!trimmed) {
      onNotify({ type: 'error', message: '请先输入重写指令或改进吐槽。' });
      return;
    }

    setGenerating(true);
    setProposalsAdopted(false);
    try {
      const res = await client.rewriteCard(card.id, {
        instruction: trimmed,
        includeStyleProposals: true,
      });
      setPreview(res);
      setSelectedIndexes(res.proposals.map((_, idx) => idx));
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '生成重写预览失败',
      });
    } finally {
      setGenerating(false);
    }
  }

  async function handleApplyCardRewrite() {
    if (!preview) return;
    setApplyingRewrite(true);
    try {
      await onApplyRewrite({
        category: preview.rewritten.category,
        title: preview.rewritten.title,
        summary: preview.rewritten.summary,
        contentMd: preview.rewritten.contentMd,
        tags: preview.rewritten.tags,
      });
      setPreview(null);
      setInstruction('');
      onClose();
    } finally {
      setApplyingRewrite(false);
    }
  }

  async function handleAdoptProposals() {
    if (!preview || selectedIndexes.length === 0) return;
    const chosen = preview.proposals.filter((_, idx) =>
      selectedIndexes.includes(idx),
    );
    if (chosen.length === 0) return;

    setSavingProposals(true);
    try {
      const latestSettings = await client.getSettings();
      const merged = applyStyleTuningProposals(latestSettings, chosen);
      const updated = await client.updateSettings(merged);
      onSettingsUpdated?.(updated);
      setProposalsAdopted(true);
      onNotify({
        type: 'success',
        message: `已采纳 ${chosen.length} 条长期规则提案并保存至系统设置。`,
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '采纳提案保存失败',
      });
    } finally {
      setSavingProposals(false);
    }
  }

  function toggleProposalIndex(index: number) {
    setSelectedIndexes((prev) =>
      prev.includes(index)
        ? prev.filter((item) => item !== index)
        : [...prev, index],
    );
  }

  const previewCategoryMeta = preview
    ? getCategoryMeta(preview.rewritten.category, categories)
    : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-900">
          <Sparkle size={15} weight="fill" className="text-emerald-700" />
          AI 调教与指令重写
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭 AI 调教"
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-800 hover:bg-zinc-100 transition cursor-pointer"
        >
          <X size={14} />
        </button>
      </div>

      {/* 快捷指令芯片 */}
      <div className="flex flex-wrap gap-1.5">
        {QUICK_INSTRUCTIONS.map((chip) => (
          <button
            key={chip}
            type="button"
            onClick={() => setInstruction(chip)}
            className="px-2.5 py-1 rounded-md border border-zinc-200/80 bg-zinc-50/80 text-xs text-zinc-700 hover:bg-zinc-100 hover:text-zinc-950 transition cursor-pointer"
          >
            {chip}
          </button>
        ))}
      </div>

      <div className="space-y-2.5">
        <textarea
          rows={3}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="例如：太啰嗦了，压成 3 条核心结论，以后简报都尽量精简一些"
          className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-700/15"
        />

        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={generating || busy}
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border border-zinc-200/90 bg-white text-xs font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 transition cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            disabled={generating || busy || !instruction.trim()}
            onClick={() => void handleGeneratePreview()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-700 text-xs font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition cursor-pointer disabled:opacity-60"
          >
            <Sparkle size={14} weight="fill" />
            {generating ? '正在生成预览...' : '生成重写预览'}
          </button>
        </div>
      </div>

      {preview && (
        <div className="animate-panel-in space-y-4 pt-2 border-t border-zinc-200/75">
          {/* 单卡重写预览 */}
          <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/25 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {previewCategoryMeta && (
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${previewCategoryMeta.badgeClassName}`}
                  >
                    {previewCategoryMeta.name}
                  </span>
                )}
                <span className="text-xs font-medium text-emerald-800">
                  重写预览
                </span>
              </div>
              <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
                {preview.usage.inputTokens} in / {preview.usage.outputTokens} out
              </span>
            </div>

            <p className="border-l-2 border-emerald-700 pl-3 py-0.5 text-xs text-zinc-700 leading-relaxed">
              {preview.assistantNote}
            </p>

            <div className="rounded-lg border border-zinc-200/80 bg-white p-3.5 space-y-2.5">
              <h4 className="text-sm font-semibold text-zinc-950">
                {preview.rewritten.title}
              </h4>
              <p className="text-xs text-zinc-600 leading-relaxed">
                {preview.rewritten.summary}
              </p>
              {preview.rewritten.redactionWarnings.length > 0 && (
                <div className="flex items-start gap-1.5 rounded-md border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-xs text-amber-900">
                  <Warning size={14} className="shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    敏感词提醒：{preview.rewritten.redactionWarnings.join('、')}
                  </span>
                </div>
              )}
              <div className="pt-2 border-t border-zinc-100">
                <MarkdownView content={preview.rewritten.contentMd} />
              </div>
              {preview.rewritten.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {preview.rewritten.tags.map((tag) => (
                    <span
                      key={tag}
                      className="px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-600 text-xs"
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                disabled={applyingRewrite}
                onClick={() => setPreview(null)}
                className="px-3 py-1.5 rounded-lg border border-zinc-200/90 bg-white text-xs font-medium text-zinc-600 hover:bg-zinc-50 cursor-pointer transition"
              >
                放弃预览
              </button>
              <button
                type="button"
                disabled={applyingRewrite || busy}
                onClick={() => void handleApplyCardRewrite()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-700 text-xs font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] cursor-pointer disabled:opacity-60 transition"
              >
                <Check size={14} weight="bold" />
                {applyingRewrite ? '正在应用...' : '应用到此卡片'}
              </button>
            </div>
          </div>

          {/* 长期规则变更提案（仅在模型提炼出有效提案时显示，且必须人工确认） */}
          {preview.proposals.length > 0 && (
            <div className="rounded-xl border border-zinc-200/85 bg-zinc-50/60 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-900">
                  <SlidersHorizontal size={15} className="text-emerald-700" />
                  长期规则提案（需确认后才生效）
                </div>
                {proposalsAdopted && (
                  <span className="text-xs font-medium text-emerald-700">
                    已写入系统设置
                  </span>
                )}
              </div>

              <div className="space-y-2">
                {preview.proposals.map((proposal, idx) => {
                  const checked = selectedIndexes.includes(idx);
                  return (
                    <label
                      key={idx}
                      className="flex items-start gap-2.5 rounded-lg border border-zinc-200/80 bg-white p-3 text-xs cursor-pointer hover:border-zinc-300 transition"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={proposalsAdopted || savingProposals}
                        onChange={() => toggleProposalIndex(idx)}
                        className="mt-0.5 accent-emerald-700"
                      />
                      <div className="space-y-0.5 min-w-0">
                        <div className="font-medium text-zinc-900 break-words">
                          {describeProposal(proposal, categories)}
                        </div>
                        <div className="text-zinc-500 leading-relaxed break-words">
                          {proposal.reason}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={
                    proposalsAdopted ||
                    savingProposals ||
                    selectedIndexes.length === 0
                  }
                  onClick={() => void handleAdoptProposals()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-emerald-700/75 bg-white text-xs font-medium text-emerald-800 hover:bg-emerald-50 active:scale-[0.98] transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Check size={14} weight="bold" />
                  {proposalsAdopted
                    ? '已采纳并保存'
                    : savingProposals
                      ? '正在保存...'
                      : '采纳选中提案并保存设置'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function describeProposal(
  proposal: StyleTuningProposal,
  categories: KnowledgeCategoryConfig[],
): string {
  switch (proposal.kind) {
    case 'add_custom_rule':
      return `新增全局写作规则：${proposal.rule}`;
    case 'set_detail_level':
      return `将默认详略档位调整为「${DETAIL_LABEL[proposal.detailLevel]}」`;
    case 'set_tone':
      return `将默认表达口吻调整为「${TONE_LABEL[proposal.tone]}」`;
    case 'update_category_description': {
      const cat = categories.find((c) => c.slug === proposal.categorySlug);
      return `更新目录「${cat?.name ?? proposal.categorySlug}」的分类提示词：${proposal.newDescription}`;
    }
    case 'update_category_template': {
      const cat = categories.find((c) => c.slug === proposal.categorySlug);
      return `更新目录「${cat?.name ?? proposal.categorySlug}」的正文结构模板`;
    }
  }
}
