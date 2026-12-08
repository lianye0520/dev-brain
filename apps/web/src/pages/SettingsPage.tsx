/**
 * 独立的系统设置页（SettingsPage）。
 * 管理知识大目录（弹窗增改 + 即时持久化）、定时调度策略、晚间推送渠道、Git 远端备份与浏览器本地服务端连接。
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Archive,
  FolderPlus,
  PencilSimple,
  Trash,
} from '@phosphor-icons/react';
import type {
  AppSettings,
  KnowledgeCategoryConfig,
  NotifierType,
} from '@devbrain/shared';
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
  onNotify: (notice: ToastNotice) => void;
}

export function SettingsPage({
  client,
  connection,
  onUpdateConnection,
  onSettingsUpdated,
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

  function handleSaveConnection(e: FormEvent) {
    e.preventDefault();
    const saved = saveConnectionConfig({ serverUrl, accessToken });
    onUpdateConnection(saved);
    onNotify({
      type: 'success',
      message: '服务端连接配置已保存。',
    });
  }

  return (
    <div className="space-y-5">
      <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
        系统设置
      </h1>

      {settings && (
        <>
          {/* 1. 知识目录（独立卡片 + 弹窗新建/编辑） */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">知识目录</h2>
              <button
                type="button"
                onClick={() => setModalState({ open: true, mode: 'create' })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50 active:scale-[0.98] transition cursor-pointer"
              >
                <FolderPlus size={15} />
                + 新增目录
              </button>
            </div>

            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {settings.categories.map((cat) => {
                const meta = getCategoryMeta(cat.slug, settings.categories);
                const isBusy = busyCategorySlug === cat.slug;
                const confirmingDelete = confirmDeleteSlug === cat.slug;

                return (
                  <div
                    key={cat.slug}
                    className={`p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
                      cat.archived ? 'bg-slate-50/70 opacity-75' : 'bg-white'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${meta.badgeClassName}`}
                        >
                          {cat.name}
                        </span>
                        <span className="text-xs font-mono text-slate-500">
                          {cat.slug}/
                        </span>
                        <span
                          className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                            cat.archived
                              ? 'bg-amber-50 text-amber-800'
                              : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          {cat.archived ? '已归档' : '活跃'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 truncate">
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
                            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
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
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                          >
                            <PencilSimple size={13} />
                            编辑
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleArchive(cat)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                          >
                            <Archive size={13} />
                            {cat.archived ? '启用' : '归档'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteSlug(cat.slug)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-50"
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

          {/* 2. 定时任务、消息推送与 Git 远端备份 */}
          <form
            onSubmit={handleSaveSettings}
            className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-5"
          >
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  定时任务
                </h2>
                {schedulerStatus && (
                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border ${
                      schedulerStatus.running
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-slate-50 text-slate-500 border-slate-200'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        schedulerStatus.running
                          ? 'bg-emerald-500'
                          : 'bg-slate-400'
                      }`}
                    />
                    {schedulerStatus.running
                      ? `调度器运行中 · ${schedulerStatus.timezone}`
                      : '调度器未运行'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-100 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">
                  消息推送
                </h2>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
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
                    className="accent-emerald-600"
                  />
                  启用推送
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white focus:border-emerald-600 focus:outline-none"
                  >
                    <option value="none">关闭</option>
                    <option value="feishu_webhook">飞书机器人 Webhook</option>
                    <option value="bark">Bark (iOS)</option>
                    <option value="generic_webhook">通用 JSON Webhook</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-100 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">
                  Git 远端备份
                </h2>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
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
                    className="accent-emerald-600"
                  />
                  启用同步
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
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
                  className="accent-emerald-600"
                />
                每次编译或回滚后自动 Push
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => void handleTestNotify()}
                disabled={testingNotify || settings.notifier.type === 'none'}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition disabled:opacity-50 cursor-pointer"
              >
                {testingNotify ? '发送中...' : '发送测试通知'}
              </button>
              <button
                type="submit"
                disabled={savingSettings}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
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
        className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3"
      >
        <h2 className="text-sm font-semibold text-slate-900">服务端连接</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              服务端地址
            </label>
            <input
              type="url"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              placeholder="留空走同源 /api"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              访问口令
            </label>
            <input
              type="password"
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder="本机免密可留空"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            className="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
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
