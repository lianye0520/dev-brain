/**
 * 独立的系统设置页（SettingsPage）。
 * 采用去盒化编辑分节布局（分割线取代嵌套大框），管理知识大目录（弹窗增改 + 即时持久化）、
 * 定时调度策略、晚间推送渠道、Git 远端备份与浏览器本地服务端连接。
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Archive,
  FolderPlus,
  PencilSimple,
  Plus,
  Trash,
  X,
} from '@phosphor-icons/react';
import type {
  AppSettings,
  BriefingDetailLevel,
  BriefingTone,
  CollectorStatus,
  KnowledgeCategoryConfig,
  NotifierType,
} from '@devbrain/shared';
import { AgentProbePanel } from '../components/AgentProbePanel.js';
import type { ToastNotice } from '../components/AppShell.js';
import { CategoryModal } from '../components/CategoryModal.js';
import {
  ApiError,
  type DevBrainApiClient,
  type SchedulerHealthStatus,
} from '../lib/api-client.js';
import { getCategoryMeta } from '../lib/categories.js';
import {
  saveConnectionConfig,
  type ConnectionConfig,
} from '../lib/connection.js';

interface SettingsPageProps {
  client: DevBrainApiClient;
  connection: ConnectionConfig;
  onUpdateConnection: (next: ConnectionConfig) => void;
  onSettingsUpdated?: (settings: AppSettings) => void;
  onCollectorUpdated?: (status: CollectorStatus) => void;
  onNotify: (notice: ToastNotice) => void;
}

const DETAIL_LEVEL_OPTIONS: Array<{
  value: BriefingDetailLevel;
  label: string;
}> = [
  { value: 'concise', label: '精简' },
  { value: 'balanced', label: '均衡' },
  { value: 'detailed', label: '详尽' },
];

const TONE_OPTIONS: Array<{
  value: BriefingTone;
  label: string;
}> = [
  { value: 'pragmatic', label: '务实工程' },
  { value: 'resume', label: '履历亮点' },
  { value: 'study', label: '学习笔记' },
];

const INPUT_CLASS =
  'w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 focus:outline-none';

export function SettingsPage({
  client,
  connection,
  onUpdateConnection,
  onSettingsUpdated,
  onCollectorUpdated,
  onNotify,
}: SettingsPageProps) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [schedulerStatus, setSchedulerStatus] =
    useState<SchedulerHealthStatus | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);

  // 知识目录弹窗与行内操作状态
  const [modalState, setModalState] = useState<
    | { open: false }
    | { open: true; mode: 'create' }
    | { open: true; mode: 'edit'; category: KnowledgeCategoryConfig }
  >({ open: false });
  const [savingModal, setSavingModal] = useState(false);
  const [busyCategorySlug, setBusyCategorySlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(
    null,
  );
  const [newRuleInput, setNewRuleInput] = useState('');

  // 浏览器本地服务端连接配置
  const [serverUrl, setServerUrl] = useState(connection.serverUrl);
  const [accessToken, setAccessToken] = useState(connection.accessToken);

  const loadSettings = useCallback(async () => {
    try {
      const [data, healthRes] = await Promise.all([
        client.getSettings(),
        client.health().catch(() => null),
      ]);
      setSettings(data);
      if (healthRes?.scheduler) {
        setSchedulerStatus(healthRes.scheduler);
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '加载系统设置失败',
        });
      }
    }
  }, [client, onNotify]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  /** 持久化目录列表更新，同步刷新全局工作台状态与调度器快照 */
  async function persistCategories(
    nextCategories: KnowledgeCategoryConfig[],
    successMessage: string,
  ): Promise<void> {
    if (!settings) return;
    const updated = await client.updateSettings({
      ...settings,
      categories: nextCategories,
    });
    setSettings(updated);
    onSettingsUpdated?.(updated);
    onNotify({ type: 'success', message: successMessage });
  }

  async function handleModalSubmit(category: KnowledgeCategoryConfig) {
    if (!settings) return;
    setSavingModal(true);
    try {
      if (modalState.open && modalState.mode === 'create') {
        const nextCategories = [...settings.categories, category];
        await persistCategories(
          nextCategories,
          `已新增目录「${category.name}」`,
        );
      } else {
        const nextCategories = settings.categories.map((item) =>
          item.slug === category.slug ? category : item,
        );
        await persistCategories(
          nextCategories,
          `已更新目录「${category.name}」`,
        );
      }
      setModalState({ open: false });
    } finally {
      setSavingModal(false);
    }
  }

  async function handleToggleArchive(cat: KnowledgeCategoryConfig) {
    if (!settings) return;
    setBusyCategorySlug(cat.slug);
    setConfirmDeleteSlug(null);
    try {
      const nextArchived = !cat.archived;
      const nextCategories = settings.categories.map((item) =>
        item.slug === cat.slug ? { ...item, archived: nextArchived } : item,
      );
      await persistCategories(
        nextCategories,
        nextArchived
          ? `已归档目录「${cat.name}」`
          : `已启用目录「${cat.name}」`,
      );
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '更新目录状态失败',
      });
    } finally {
      setBusyCategorySlug(null);
    }
  }

  async function handleConfirmDeleteCategory(cat: KnowledgeCategoryConfig) {
    if (!settings) return;
    setBusyCategorySlug(cat.slug);
    try {
      const nextCategories = settings.categories.filter(
        (item) => item.slug !== cat.slug,
      );
      await persistCategories(nextCategories, `已删除目录「${cat.name}」`);
      setConfirmDeleteSlug(null);
    } catch (err) {
      setConfirmDeleteSlug(null);
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '删除目录失败',
      });
    } finally {
      setBusyCategorySlug(null);
    }
  }

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setSavingSettings(true);
    try {
      const updated = await client.updateSettings(settings);
      setSettings(updated);
      onSettingsUpdated?.(updated);
      const healthRes = await client.health().catch(() => null);
      if (healthRes?.scheduler) {
        setSchedulerStatus(healthRes.scheduler);
      }
      onNotify({
        type: 'success',
        message: '系统配置已保存并生效。',
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '保存系统配置失败',
      });
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleTestNotify() {
    if (!settings) return;
    setTestingNotify(true);
    try {
      const res = await client.testNotify(settings.notifier);
      onNotify({
        type: 'success',
        message: `测试推送已发送（${res.channel}）。`,
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '测试推送发送失败',
      });
    } finally {
      setTestingNotify(false);
    }
  }

  function handleAddCustomRule() {
    if (!settings) return;
    const trimmed = newRuleInput.trim();
    if (!trimmed) return;
    if (settings.briefingStyle.customRules.length >= 20) {
      onNotify({ type: 'error', message: '自定义写作规则最多保留 20 条。' });
      return;
    }
    if (settings.briefingStyle.customRules.includes(trimmed)) {
      setNewRuleInput('');
      return;
    }
    setSettings({
      ...settings,
      briefingStyle: {
        ...settings.briefingStyle,
        customRules: [...settings.briefingStyle.customRules, trimmed],
      },
    });
    setNewRuleInput('');
  }

  function handleRemoveCustomRule(ruleToRemove: string) {
    if (!settings) return;
    setSettings({
      ...settings,
      briefingStyle: {
        ...settings.briefingStyle,
        customRules: settings.briefingStyle.customRules.filter(
          (r) => r !== ruleToRemove,
        ),
      },
    });
  }

  function handleSaveConnection(e: FormEvent) {
    e.preventDefault();
    const saved = saveConnectionConfig({ serverUrl, accessToken });
    onUpdateConnection(saved);
    onNotify({
      type: 'success',
      message: '服务端连接配置已保存。',
    });
  }

  const handleCollectorUpdated = useCallback(
    (nextStatus: CollectorStatus) => {
      onCollectorUpdated?.(nextStatus);
      setSettings((prev) =>
        prev ? { ...prev, collectorStatus: nextStatus } : prev,
      );
    },
    [onCollectorUpdated],
  );

  return (
    <div className="max-w-3xl space-y-8">
      <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-950">
        系统设置
      </h1>

      <AgentProbePanel
        client={client}
        onCollectorUpdated={handleCollectorUpdated}
        onNotify={onNotify}
      />

      {settings && (
        <>
          {/* 1. 知识目录（精简单层列表 + 弹窗新建/编辑） */}
          <section className="border-t border-zinc-200/80 pt-7 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
                知识目录
              </h2>
              <button
                type="button"
                onClick={() => setModalState({ open: true, mode: 'create' })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700/70 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50 active:scale-[0.98] transition cursor-pointer"
              >
                <FolderPlus size={15} />
                + 新增目录
              </button>
            </div>

            <div className="divide-y divide-zinc-100 border border-zinc-200/80 rounded-xl overflow-hidden bg-white">
              {settings.categories.map((cat) => {
                const meta = getCategoryMeta(cat.slug, settings.categories);
                const isBusy = busyCategorySlug === cat.slug;
                const confirmingDelete = confirmDeleteSlug === cat.slug;

                return (
                  <div
                    key={cat.slug}
                    className={`p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 transition ${
                      cat.archived
                        ? 'bg-zinc-50/70 opacity-75'
                        : 'bg-white hover:bg-zinc-50/60'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${meta.badgeClassName}`}
                        >
                          {cat.name}
                        </span>
                        <span className="text-xs font-mono text-zinc-500">
                          {cat.slug}/
                        </span>
                        <span
                          className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${
                            cat.archived
                              ? 'bg-amber-50/80 text-amber-800 border-amber-200/75'
                              : 'bg-emerald-50/80 text-emerald-800 border-emerald-200/75'
                          }`}
                        >
                          {cat.archived ? '已归档' : '活跃'}
                        </span>
                      </div>
                      <p className="text-xs text-zinc-500 truncate">
                        {cat.description}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {confirmingDelete ? (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmDeleteCategory(cat)}
                            className="rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 transition cursor-pointer disabled:opacity-50"
                          >
                            {isBusy ? '删除中...' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteSlug(null)}
                            className="rounded-md border border-zinc-200/90 bg-white px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-50 cursor-pointer"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              setModalState({
                                open: true,
                                mode: 'edit',
                                category: cat,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-200/90 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer disabled:opacity-50 transition"
                          >
                            <PencilSimple size={13} />
                            编辑
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleArchive(cat)}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-200/90 bg-white px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-50 cursor-pointer disabled:opacity-50 transition"
                          >
                            <Archive size={13} />
                            {cat.archived ? '启用' : '归档'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteSlug(cat.slug)}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-200/90 bg-white px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-50 transition"
                          >
                            <Trash size={13} />
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 2. 简报写作偏好、定时任务、消息推送与 Git 远端备份（去盒化分节） */}
          <form onSubmit={handleSaveSettings} className="space-y-8">
            <div className="border-t border-zinc-200/80 pt-7 space-y-4">
              <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
                简报写作偏好
              </h2>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-700">
                    详略程度
                  </label>
                  <div className="inline-flex bg-zinc-100/85 rounded-lg p-1">
                    {DETAIL_LEVEL_OPTIONS.map((opt) => {
                      const active =
                        settings.briefingStyle.detailLevel === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            setSettings({
                              ...settings,
                              briefingStyle: {
                                ...settings.briefingStyle,
                                detailLevel: opt.value,
                              },
                            })
                          }
                          className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                            active
                              ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                              : 'text-zinc-600 hover:text-zinc-950'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-700">
                    表达口吻
                  </label>
                  <div className="inline-flex bg-zinc-100/85 rounded-lg p-1">
                    {TONE_OPTIONS.map((opt) => {
                      const active = settings.briefingStyle.tone === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            setSettings({
                              ...settings,
                              briefingStyle: {
                                ...settings.briefingStyle,
                                tone: opt.value,
                              },
                            })
                          }
                          className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                            active
                              ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                              : 'text-zinc-600 hover:text-zinc-950'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="settings-new-style-rule"
                  className="block text-xs font-medium text-zinc-700"
                >
                  自定义写作规则
                </label>

                {settings.briefingStyle.customRules.length > 0 && (
                  <ul className="divide-y divide-zinc-100 rounded-xl border border-zinc-200/80 bg-white overflow-hidden">
                    {settings.briefingStyle.customRules.map((rule) => (
                      <li
                        key={rule}
                        className="px-3.5 py-2 flex items-center justify-between gap-2 text-xs text-zinc-800"
                      >
                        <span className="break-words">{rule}</span>
                        <button
                          type="button"
                          aria-label={`删除规则 ${rule}`}
                          onClick={() => handleRemoveCustomRule(rule)}
                          className="p-1 rounded-md text-zinc-400 hover:text-rose-600 hover:bg-rose-50 transition shrink-0 cursor-pointer"
                        >
                          <X size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="flex items-center gap-2">
                  <input
                    id="settings-new-style-rule"
                    type="text"
                    value={newRuleInput}
                    onChange={(e) => setNewRuleInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCustomRule();
                      }
                    }}
                    placeholder="例如：优先用要点列表，每条不超过两行"
                    className={INPUT_CLASS}
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomRule}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-950 shrink-0 transition cursor-pointer"
                  >
                    <Plus size={14} />
                    添加规则
                  </button>
                </div>
              </div>
            </div>

            <div className="border-t border-zinc-200/80 pt-7 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
                  定时任务
                </h2>
                {schedulerStatus && (
                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border ${
                      schedulerStatus.running
                        ? 'bg-emerald-50/80 text-emerald-800 border-emerald-200/80'
                        : 'bg-zinc-100/80 text-zinc-500 border-zinc-200/80'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        schedulerStatus.running
                          ? 'bg-emerald-600'
                          : 'bg-zinc-400'
                      }`}
                    />
                    {schedulerStatus.running
                      ? `调度器运行中 · ${schedulerStatus.timezone}`
                      : '调度器未运行'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    自动蒸馏 Cron
                  </label>
                  <input
                    type="text"
                    value={settings.schedule.distillCron}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        schedule: {
                          ...settings.schedule,
                          distillCron: e.target.value,
                        },
                      })
                    }
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    晚间提醒 Cron
                  </label>
                  <input
                    type="text"
                    value={settings.schedule.reminderCron}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        schedule: {
                          ...settings.schedule,
                          reminderCron: e.target.value,
                        },
                      })
                    }
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    时区
                  </label>
                  <input
                    type="text"
                    value={settings.schedule.timezone}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        schedule: {
                          ...settings.schedule,
                          timezone: e.target.value,
                        },
                      })
                    }
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
              </div>
            </div>

            <div className="border-t border-zinc-200/80 pt-7 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
                  消息推送
                </h2>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-zinc-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.notifier.enabled}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifier: {
                          ...settings.notifier,
                          enabled: e.target.checked,
                        },
                      })
                    }
                    className="accent-emerald-700"
                  />
                  启用推送
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    推送方式
                  </label>
                  <select
                    value={settings.notifier.type}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifier: {
                          ...settings.notifier,
                          type: e.target.value as NotifierType,
                        },
                      })
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="none">关闭</option>
                    <option value="feishu_webhook">飞书机器人 Webhook</option>
                    <option value="bark">Bark (iOS)</option>
                    <option value="generic_webhook">通用 JSON Webhook</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    外网访问前缀（可选）
                  </label>
                  <input
                    type="url"
                    value={settings.notifier.publicBaseUrl ?? ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifier: {
                          ...settings.notifier,
                          publicBaseUrl: e.target.value.trim() || undefined,
                        },
                      })
                    }
                    placeholder="https://brain.example.com"
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    Webhook / Bark 地址
                  </label>
                  <input
                    type="url"
                    value={
                      settings.notifier.type === 'bark'
                        ? (settings.notifier.barkUrl ?? '')
                        : (settings.notifier.webhookUrl ?? '')
                    }
                    onChange={(e) => {
                      const val = e.target.value.trim() || undefined;
                      setSettings({
                        ...settings,
                        notifier: {
                          ...settings.notifier,
                          ...(settings.notifier.type === 'bark'
                            ? { barkUrl: val }
                            : { webhookUrl: val }),
                        },
                      });
                    }}
                    placeholder="https://..."
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    签名密钥（可选）
                  </label>
                  <input
                    type="password"
                    value={settings.notifier.secret ?? ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifier: {
                          ...settings.notifier,
                          secret: e.target.value.trim() || undefined,
                        },
                      })
                    }
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            </div>

            <div className="border-t border-zinc-200/80 pt-7 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
                  Git 远端备份
                </h2>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-zinc-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.gitRemote.enabled}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gitRemote: {
                          ...settings.gitRemote,
                          enabled: e.target.checked,
                        },
                      })
                    }
                    className="accent-emerald-700"
                  />
                  启用同步
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    私有仓库地址
                  </label>
                  <input
                    type="text"
                    value={settings.gitRemote.remoteUrl ?? ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gitRemote: {
                          ...settings.gitRemote,
                          remoteUrl: e.target.value.trim() || undefined,
                        },
                      })
                    }
                    placeholder="git@github.com:you/devbrain-wiki.git"
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">
                    分支名
                  </label>
                  <input
                    type="text"
                    value={settings.gitRemote.branch}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gitRemote: {
                          ...settings.gitRemote,
                          branch: e.target.value,
                        },
                      })
                    }
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-zinc-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.gitRemote.autoPush}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      gitRemote: {
                        ...settings.gitRemote,
                        autoPush: e.target.checked,
                      },
                    })
                  }
                  className="accent-emerald-700"
                />
                每次编译或回滚后自动 Push
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => void handleTestNotify()}
                disabled={testingNotify || settings.notifier.type === 'none'}
                className="rounded-lg border border-zinc-200/90 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 active:scale-[0.98] transition disabled:opacity-50 cursor-pointer"
              >
                {testingNotify ? '发送中...' : '发送测试通知'}
              </button>
              <button
                type="submit"
                disabled={savingSettings}
                className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
              >
                {savingSettings ? '保存中...' : '保存配置'}
              </button>
            </div>
          </form>
        </>
      )}

      {/* 3. 浏览器本地连接设置 */}
      <form
        onSubmit={handleSaveConnection}
        className="border-t border-zinc-200/80 pt-7 space-y-3.5"
      >
        <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
          服务端连接
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="block text-xs font-medium text-zinc-700 mb-1">
              服务端地址
            </label>
            <input
              type="url"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              placeholder="留空走同源 /api"
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-700 mb-1">
              访问口令
            </label>
            <input
              type="password"
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder="本机免密可留空"
              className={INPUT_CLASS}
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            className="rounded-lg border border-zinc-200/90 bg-white px-3.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 active:scale-[0.98] transition cursor-pointer"
          >
            保存连接
          </button>
        </div>
      </form>

      <CategoryModal
        open={modalState.open}
        mode={modalState.open ? modalState.mode : 'create'}
        initialCategory={
          modalState.open && modalState.mode === 'edit'
            ? modalState.category
            : undefined
        }
        existingSlugs={settings?.categories.map((c) => c.slug) ?? []}
        saving={savingModal}
        onClose={() => setModalState({ open: false })}
        onSubmit={handleModalSubmit}
      />
    </div>
  );
}
