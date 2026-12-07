/**
 * 快捷投喂页（CapturePage）。
 * 用于非 Coding Agent 场景的轻量采集（如技术文章 URL 或随手复制的一段后端知识点/飞书学习笔记）。
 * 若遇到公众号/登录态网站导致服务端抓取返回 422，界面会用明确的琥珀色提示引导直接粘贴正文。
 */
import { useState, type FormEvent } from 'react';
import {
  CheckCircle,
  LinkSimple,
  Newspaper,
  PlusCircle,
  Warning,
} from '@phosphor-icons/react';
import type { ToastNotice } from '../components/AppShell.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';

interface CapturePageProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
  onNavigateBriefing: () => void;
}

interface RecentCaptureItem {
  id: string;
  title: string;
  sourceLabel: string;
  createdAt: string;
  deduplicated: boolean;
}

export function CapturePage({
  client,
  onNotify,
  onNavigateBriefing,
}: CapturePageProps) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [projectName, setProjectName] = useState('');
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [fetchFallbackHint, setFetchFallbackHint] = useState<string | null>(
    null,
  );
  const [recentItems, setRecentItems] = useState<RecentCaptureItem[]>([]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedUrl = url.trim();
    const trimmedText = text.trim();

    if (!trimmedUrl && !trimmedText) {
      onNotify({
        type: 'error',
        message: '文章链接和学习正文请至少填写一项。',
      });
      return;
    }

    setSubmitting(true);
    setFetchFallbackHint(null);

    const tags = tagsInput
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);

    try {
      const res = await client.ingestManual({
        ...(trimmedUrl ? { url: trimmedUrl } : {}),
        ...(trimmedText ? { text: trimmedText } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(projectName.trim() ? { projectName: projectName.trim() } : {}),
        tags,
      });

      const displayTitle =
        res.title || title.trim() || trimmedUrl || trimmedText.slice(0, 32);

      setRecentItems((prev) => [
        {
          id: res.segmentId ?? `${Date.now()}`,
          title: displayTitle,
          sourceLabel: trimmedUrl || '文本笔记',
          createdAt: new Date().toLocaleTimeString(),
          deduplicated: res.accepted === 0 && res.deduplicated > 0,
        },
        ...prev,
      ]);

      onNotify({
        type: 'success',
        message:
          res.accepted > 0
            ? '已送入待蒸馏队列，可前往「今日简报」随时生成卡片。'
            : '该内容此前已收录过，系统已自动去重。',
      });

      setUrl('');
      setTitle('');
      setTagsInput('');
      setProjectName('');
      setText('');
    } catch (err) {
      // 422 代表目标网页需要登录或反爬导致无法自动抽取正文，保留表单引导用户直接贴文本
      if (err instanceof ApiError && err.status === 422) {
        setFetchFallbackHint(
          '该链接未能直接提取到正文（可能是需要登录的页面或微信公众号）。链接已保留，请把文章正文复制粘贴到下方文本框再提交。',
        );
      } else {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '投喂失败',
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
          快捷投喂
        </h1>
        <p className="text-sm text-slate-500 mt-0.5">
          把刷到的好文章、飞书文档片段或零散学习笔记丢进来，由后台统一纳入今日简报与知识库。
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-6 space-y-4"
      >
        <div>
          <label
            htmlFor="capture-url"
            className="block text-sm font-medium text-slate-700 mb-1.5"
          >
            文章 / 文档链接（可选）
          </label>
          <div className="relative">
            <input
              id="capture-url"
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/engineering-post"
              className="w-full rounded-lg border border-slate-300 pl-9 pr-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
            />
            <LinkSimple
              size={16}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
            />
          </div>
        </div>

        {fetchFallbackHint && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
            <Warning size={16} className="shrink-0 mt-0.5 text-amber-600" />
            <span>{fetchFallbackHint}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label
              htmlFor="capture-title"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              主题标题（可选）
            </label>
            <input
              id="capture-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：MySQL MVCC 原理笔记"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
          <div>
            <label
              htmlFor="capture-tags"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              标签（逗号分隔，可选）
            </label>
            <input
              id="capture-tags"
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="mysql, 事务, 八股"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
          <div>
            <label
              htmlFor="capture-project"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              关联项目 / 专题（可选）
            </label>
            <input
              id="capture-project"
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="例如：backend-study"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
        </div>

        <div>
          <label
            htmlFor="capture-text"
            className="block text-sm font-medium text-slate-700 mb-1.5"
          >
            正文片段 / 学习笔记
          </label>
          <textarea
            id="capture-text"
            rows={7}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="可直接粘贴文章段落、排查结论或你的思考（若只填上方公开链接，此处可留空）"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <button
            type="button"
            onClick={onNavigateBriefing}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-emerald-700 cursor-pointer"
          >
            <Newspaper size={15} />
            去「今日简报」生成并审阅
          </button>

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
          >
            <PlusCircle size={17} />
            {submitting ? '正在录入...' : '加入待蒸馏队列'}
          </button>
        </div>
      </form>

      {recentItems.length > 0 && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-slate-900 mb-3">
            本次会话已投喂记录
          </h2>
          <ul className="divide-y divide-slate-100">
            {recentItems.map((item) => (
              <li
                key={item.id}
                className="py-2.5 flex items-center justify-between gap-3 text-sm"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-800 truncate flex items-center gap-1.5">
                    <CheckCircle
                      size={15}
                      className="text-emerald-600 shrink-0"
                    />
                    {item.title}
                  </div>
                  <div className="text-xs text-slate-400 truncate mt-0.5">
                    {item.sourceLabel}
                  </div>
                </div>
                <div className="text-xs text-slate-400 shrink-0">
                  {item.deduplicated ? '幂等去重' : item.createdAt}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
