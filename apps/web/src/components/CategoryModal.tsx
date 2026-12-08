/**
 * 新增/编辑知识大目录的居中弹窗组件（CategoryModal）。
 * 交互职责：
 * - 在设置页点击「+ 新增目录」或条目右侧「编辑」时弹出，提供清晰即时的视觉焦点与反馈；
 * - 内部通过 @devbrain/shared 的 CardCategorySchema 做前置格式与重名校验，阻止非法 slug 提交；
 * - 提交成功后由父组件直接落库保存并关闭弹窗，支持 Escape 键或点击遮罩关闭。
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Warning, X } from '@phosphor-icons/react';
import {
  CardCategorySchema,
  type KnowledgeCategoryConfig,
} from '@devbrain/shared';

interface CategoryModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  initialCategory?: KnowledgeCategoryConfig;
  existingSlugs: string[];
  saving?: boolean;
  onClose: () => void;
  onSubmit: (category: KnowledgeCategoryConfig) => Promise<void>;
}

export function CategoryModal({
  open,
  mode,
  initialCategory,
  existingSlugs,
  saving = false,
  onClose,
  onSubmit,
}: CategoryModalProps) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [templateHint, setTemplateHint] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (mode === 'edit' && initialCategory) {
      setName(initialCategory.name);
      setSlug(initialCategory.slug);
      setDescription(initialCategory.description);
      setTemplateHint(initialCategory.templateHint ?? '');
    } else {
      setName('');
      setSlug('');
      setDescription('');
      setTemplateHint('');
    }
    setErrorMsg(null);
  }, [open, mode, initialCategory]);

  // 允许按 Escape 关闭弹窗（保存请求进行中时禁用关闭，防止状态错乱）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, saving, onClose]);

  if (!open) {
    return null;
  }

  async function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    const trimmedSlug = slug.trim().toLowerCase();
    const trimmedDesc = description.trim();
    const trimmedTmpl = templateHint.trim();

    if (!trimmedName) {
      setErrorMsg('请填写中文名称。');
      return;
    }

    const slugCheck = CardCategorySchema.safeParse(trimmedSlug);
    if (!slugCheck.success) {
      setErrorMsg(
        '英文目录标识只允许小写字母、数字和连字符（例如 troubleshooting），且不能使用系统保留字。',
      );
      return;
    }

    if (mode === 'create' && existingSlugs.includes(trimmedSlug)) {
      setErrorMsg(`目录标识 "${trimmedSlug}" 已存在，请更换。`);
      return;
    }

    if (!trimmedDesc) {
      setErrorMsg('请填写分类提示词，告诉 Agent 这里放什么内容。');
      return;
    }

    const payload: KnowledgeCategoryConfig = {
      slug: trimmedSlug,
      name: trimmedName,
      description: trimmedDesc,
      ...(trimmedTmpl ? { templateHint: trimmedTmpl } : {}),
      archived: mode === 'edit' ? (initialCategory?.archived ?? false) : false,
    };

    try {
      await onSubmit(payload);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存目录失败');
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="category-modal-title"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <h2
            id="category-modal-title"
            className="text-base font-semibold text-slate-900"
          >
            {mode === 'create' ? '新增知识目录' : '编辑知识目录'}
          </h2>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleFormSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="cat-modal-name"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                中文名称
              </label>
              <input
                id="cat-modal-name"
                type="text"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：线上排障录"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
              />
            </div>

            <div>
              <label
                htmlFor="cat-modal-slug"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                英文目录标识
              </label>
              <input
                id="cat-modal-slug"
                type="text"
                value={slug}
                disabled={mode === 'edit'}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
                placeholder="troubleshooting"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20 disabled:bg-slate-100 disabled:text-slate-500"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="cat-modal-desc"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              分类提示词
            </label>
            <textarea
              id="cat-modal-desc"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="说明放什么、不放什么"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
            />
          </div>

          <div>
            <label
              htmlFor="cat-modal-tmpl"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              正文结构模板（可选）
            </label>
            <textarea
              id="cat-modal-tmpl"
              rows={3}
              value={templateHint}
              onChange={(e) => setTemplateHint(e.target.value)}
              placeholder={'## 现象\n\n## 根因\n\n## 方案'}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
            />
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <Warning size={15} className="shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 active:scale-[0.98] transition cursor-pointer disabled:opacity-60"
            >
              {saving
                ? '保存中...'
                : mode === 'create'
                  ? '确认创建'
                  : '保存修改'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
