/**
 * Agent 运行追踪与系统设置页（RunsSettingsPage）。
 * 包含两个子标签：
 * 1. Agent 运行追踪：查看每次 distill 蒸馏与 wiki_compile 编译的模型、耗时、Token 消耗及有序步骤明细；
 * 2. 系统设置：配置浏览器本地连接的远程 Server URL / 口令，以及服务端的定时策略、晚间推送渠道与私有 Git 远端备份。
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Archive,
  CheckCircle,
  Clock,
  FolderPlus,
  TerminalWindow,
  Trash,
  Warning,
  XCircle,
} from '@phosphor-icons/react';
import type {
  AgentRun,
  AgentRunType,
  AppSettings,
  KnowledgeCategoryConfig,
  NotifierType,
} from '@devbrain/shared';
import type { ToastNotice } from '../components/AppShell.js';
import {
  ApiError,
  type DevBrainApiClient,
  type SchedulerHealthStatus,
} from '../lib/api-client.js';
import {
  saveConnectionConfig,
  type ConnectionConfig,
} from '../lib/connection.js';

interface RunsSettingsPageProps {
  client: DevBrainApiClient;
  connection: ConnectionConfig;
  onUpdateConnection: (next: ConnectionConfig) => void;
  onSettingsUpdated?: (settings: AppSettings) => void;
  onNotify: (notice: ToastNotice) => void;
}

type SubTab = 'runs' | 'settings';
type RunTypeFilter = 'all' | AgentRunType;

export function RunsSettingsPage({
  client,
  connection,
  onUpdateConnection,
  onSettingsUpdated,
  onNotify,
}: RunsSettingsPageProps) {
  const [subTab, setSubTab] = useState<SubTab>('runs');

  // 运行追踪状态
  const [runFilter, setRunFilter] = useState<RunTypeFilter>('all');
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<AgentRun | null>(null);
  const [loadingRuns, setLoadingRuns] = useState(true);

  // 本地连接配置状态
  const [serverUrl, setServerUrl] = useState(connection.serverUrl);
  const [accessToken, setAccessToken] = useState(connection.accessToken);

  // 服务端配置与调度器状态
  const [settings, setSettings] = useState<AppSettings | null>(null);
  // 记录已持久化到服务端的目录 slug，锁定其不可修改，防止改名破坏 Git Wiki 路径
  const [savedCategorySlugs, setSavedCategorySlugs] = useState<Set<string>>(
    () => new Set(),
  );
  const [schedulerStatus, setSchedulerStatus] =
    useState<SchedulerHealthStatus | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);

  const loadRuns = useCallback(
    async (filter: RunTypeFilter) => {
      setLoadingRuns(true);
      try {
        const res = await client.listRuns({
          runType: filter === 'all' ? undefined : filter,
          limit: 30,
        });
        setRuns(res.runs);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message: err instanceof Error ? err.message : '加载运行追踪失败',
          });
        }
      } finally {
        setLoadingRuns(false);
      }
    },
    [client, onNotify],
  );

  const loadSettings = useCallback(async () => {
    try {
      const [data, healthRes] = await Promise.all([
        client.getSettings(),
        client.health().catch(() => null),
      ]);
      setSettings(data);
      setSavedCategorySlugs(new Set(data.categories.map((c) => c.slug)));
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
    if (subTab === 'runs') {
      void loadRuns(runFilter);
    } else {
      void loadSettings();
    }
  }, [subTab, runFilter, loadRuns, loadSettings]);

  async function handleSelectRun(runId: string) {
    try {
      const res = await client.getRun(runId);
      setSelectedRun(res.run);
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '加载步骤明细失败',
      });
    }
  }

  function handleSaveConnection(e: FormEvent) {
    e.preventDefault();
    const saved = saveConnectionConfig({ serverUrl, accessToken });
    onUpdateConnection(saved);
    onNotify({
      type: 'success',
      message: '浏览器本地服务端连接与口令配置已保存。',
    });
  }

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setSavingSettings(true);
    try {
      const updated = await client.updateSettings(settings);
      setSettings(updated);
      setSavedCategorySlugs(new Set(updated.categories.map((c) => c.slug)));
      onSettingsUpdated?.(updated);
      const healthRes = await client.health().catch(() => null);
      if (healthRes?.scheduler) {
        setSchedulerStatus(healthRes.scheduler);
      }
      onNotify({
        type: 'success',
        message: '服务端设置已保存，知识大目录与定时调度规则已即时生效。',
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '保存服务端设置失败',
      });
    } finally {
      setSavingSettings(false);
    }
  }

  /** 更新单个大目录字段 */
  function updateCategoryAt(
    idx: number,
    patch: Partial<KnowledgeCategoryConfig>,
  ) {
    if (!settings) return;
    const next = settings.categories.map((item, i) =>
      i === idx ? { ...item, ...patch } : item,
    );
    setSettings({ ...settings, categories: next });
  }

  /** 新增一条待编辑的自定义知识大目录（默认生成不重复的示例 slug，可由用户修改） */
  function handleAddCategory() {
    if (!settings) return;
    if (settings.categories.length >= 12) {
      onNotify({
        type: 'error',
        message: '一级知识大目录最多支持 12 个，细粒度主题建议交给 #标签 管理。',
      });
      return;
    }

    const existing = new Set(settings.categories.map((c) => c.slug));
    let n = 1;
    let candidate = 'custom-topic';
    while (existing.has(candidate)) {
      n += 1;
      candidate = `custom-topic-${n}`;
    }

    setSettings({
      ...settings,
      categories: [
        ...settings.categories,
        {
          slug: candidate,
          name: '新知识板块',
          description:
            '请用 1~2 句话告诉 Agent 这里放什么内容、不放什么内容（例如：只收线上故障排查与根因定位）。',
          templateHint: '## 核心背景\n\n## 关键方案与细节\n\n## 总结与适用场景',
          archived: false,
        },
      ],
    });
  }

  /** 删除大目录项（未保存目录直接移除；已保存目录若含数据会被服务端安全拦截并引导归档） */
  function handleRemoveCategory(idx: number) {
    if (!settings) return;
    if (settings.categories.length <= 1) {
      onNotify({
        type: 'error',
        message: '至少需要保留 1 个知识大目录。',
      });
      return;
    }
    const next = settings.categories.filter((_, i) => i !== idx);
    setSettings({ ...settings, categories: next });
  }

  /** 发送一次即时测试通知，直接验证表单里填写的飞书/Bark/Webhook 地址与密钥 */
  async function handleTestNotify() {
    if (!settings) return;
    setTestingNotify(true);
    try {
      const res = await client.testNotify(settings.notifier);
      onNotify({
        type: 'success',
        message: `测试推送已发送（渠道：${res.channel}），请留意手机或飞书通知。`,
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

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
            运行追踪与系统设置
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            透明查看每轮 Agent 调用的 Token 成本、步骤详情，并配置调度、推送与私有 Git 备份。
          </p>
        </div>

        <div className="inline-flex rounded-xl border border-slate-200 bg-white p-1 self-start">
          <button
            type="button"
            onClick={() => setSubTab('runs')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
              subTab === 'runs'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Agent 运行追踪
          </button>
          <button
            type="button"
            onClick={() => setSubTab('settings')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
              subTab === 'settings'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            系统设置
          </button>
        </div>
      </div>

      {subTab === 'runs' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* 左侧运行历史列表 */}
          <div className="lg:col-span-5 space-y-3">
            <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-xl p-2">
              {(
                [
                  ['all', '全部'],
                  ['distill', '蒸馏流水线'],
                  ['wiki_compile', 'Wiki 编译'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setRunFilter(val)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition ${
                    runFilter === val
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
              {loadingRuns ? (
                <div className="p-6 text-center text-xs text-slate-400">
                  正在加载运行记录...
                </div>
              ) : runs.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  暂无 Agent 运行记录。
                </div>
              ) : (
                runs.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => void handleSelectRun(run.id)}
                    className={`w-full text-left p-3.5 hover:bg-slate-50 transition cursor-pointer ${
                      selectedRun?.id === run.id ? 'bg-emerald-50/70' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-semibold text-slate-800">
                        {run.runType === 'distill'
                          ? '简报蒸馏'
                          : 'Wiki 编译入库'}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full ${
                          run.status === 'succeeded'
                            ? 'bg-emerald-50 text-emerald-700'
                            : run.status === 'failed'
                              ? 'bg-rose-50 text-rose-700'
                              : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {run.status === 'succeeded' ? (
                          <CheckCircle size={12} />
                        ) : run.status === 'failed' ? (
                          <XCircle size={12} />
                        ) : (
                          <Clock size={12} />
                        )}
                        {run.status}
                      </span>
                    </div>
                    <div className="text-xs text-slate-500 truncate">
                      {run.modelSummary}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400">
                      <span>
                        Tokens: {run.totalInputTokens} in /{' '}
                        {run.totalOutputTokens} out
                      </span>
                      <span>{run.durationMs} ms</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* 右侧单次 Run 的步骤时间线 */}
          <div className="lg:col-span-7">
            {selectedRun ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                  <div>
                    <div className="text-sm font-semibold text-slate-900">
                      {selectedRun.runType === 'distill'
                        ? '简报蒸馏流水线'
                        : 'Wiki 编译 Agent 循环'}
                    </div>
                    <div className="text-xs text-slate-400 font-mono">
                      Run ID: {selectedRun.id}
                    </div>
                  </div>
                  <div className="text-xs text-slate-500">
                    耗时 {selectedRun.durationMs} ms · 总计{' '}
                    {selectedRun.totalInputTokens +
                      selectedRun.totalOutputTokens}{' '}
                    tokens
                  </div>
                </div>

                {selectedRun.errorMessage && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 flex items-start gap-2">
                    <Warning size={15} className="shrink-0 mt-0.5" />
                    <span>{selectedRun.errorMessage}</span>
                  </div>
                )}

                <div className="space-y-2.5">
                  {(selectedRun.steps ?? []).map((step) => (
                    <div
                      key={step.id}
                      className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 text-xs space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-semibold text-slate-800 flex items-center gap-1.5">
                          <span className="font-mono text-slate-400">
                            #{step.stepIndex + 1}
                          </span>
                          <span>{step.stepName}</span>
                          {step.toolName && (
                            <span className="font-mono px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600">
                              {step.toolName}
                            </span>
                          )}
                        </div>
                        <span
                          className={
                            step.status === 'succeeded'
                              ? 'text-emerald-700'
                              : 'text-rose-700 font-medium'
                          }
                        >
                          {step.durationMs} ms · {step.inputTokens}/
                          {step.outputTokens} tok
                        </span>
                      </div>
                      <div className="text-slate-500 break-words">
                        输入：{step.inputSummary}
                      </div>
                      <div className="text-slate-700 break-words">
                        输出：{step.outputSummary}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500 flex flex-col items-center gap-2">
                <TerminalWindow size={28} className="text-slate-300" />
                <span>从左侧选择一条运行记录查看每步工具调用与 Token 明细</span>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {/* 1. 浏览器本地连接设置 */}
          <form
            onSubmit={handleSaveConnection}
            className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3"
          >
            <h2 className="text-sm font-semibold text-slate-900">
              浏览器本地连接配置（仅存于当前设备 localStorage）
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  服务端地址（留空走当前同源 /api）
                </label>
                <input
                  type="url"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  placeholder="https://brain.example.com"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  访问口令（WEB_ACCESS_TOKEN）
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
                保存本地连接配置
              </button>
            </div>
          </form>

          {/* 2. 服务端调度、推送与 Git 远端备份设置 */}
          {settings && (
            <form
              onSubmit={handleSaveSettings}
              className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-5"
            >
              {/* 2A. 自定义知识大目录（Directory-as-Prompt） */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      知识大目录与 AI 分类提示词
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      建议保持 2~6 个职责清晰的目录，细粒度主题靠 #标签 聚合；已有内容的目录可停用归档，保留历史文件。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddCategory}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50 cursor-pointer"
                  >
                    <FolderPlus size={15} />
                    + 新增知识大目录
                  </button>
                </div>

                <div className="space-y-3">
                  {settings.categories.map((cat, idx) => {
                    const isLockedSlug = savedCategorySlugs.has(cat.slug);
                    return (
                      <div
                        key={`${idx}-${isLockedSlug ? cat.slug : 'draft'}`}
                        className={`rounded-xl border p-3.5 space-y-3 ${
                          cat.archived
                            ? 'border-slate-200 bg-slate-50/70 opacity-80'
                            : 'border-slate-200 bg-white'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                              {cat.slug || 'unassigned'}/
                            </span>
                            {cat.archived ? (
                              <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-medium">
                                已归档停用
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                                活跃分类中
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                updateCategoryAt(idx, {
                                  archived: !cat.archived,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                            >
                              <Archive size={13} />
                              {cat.archived ? '恢复启用' : '归档停用'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveCategory(idx)}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-50 cursor-pointer"
                            >
                              <Trash size={13} />
                              删除
                            </button>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-medium text-slate-700 mb-1">
                              中文名称
                            </label>
                            <input
                              type="text"
                              value={cat.name}
                              onChange={(e) =>
                                updateCategoryAt(idx, { name: e.target.value })
                              }
                              placeholder="例如：线上排障录"
                              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-emerald-600 focus:outline-none"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-slate-700 mb-1">
                              英文目录标识（slug{isLockedSlug ? '，已保存锁定' : '，仅限小写字母/数字/连字符'}）
                            </label>
                            <input
                              type="text"
                              value={cat.slug}
                              disabled={isLockedSlug}
                              onChange={(e) =>
                                updateCategoryAt(idx, {
                                  slug: e.target.value.toLowerCase(),
                                })
                              }
                              placeholder="troubleshooting"
                              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono focus:border-emerald-600 focus:outline-none disabled:bg-slate-100 disabled:text-slate-500"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            给 Agent 的分类提示词（说明放什么、不放什么）
                          </label>
                          <textarea
                            rows={2}
                            value={cat.description}
                            onChange={(e) =>
                              updateCategoryAt(idx, {
                                description: e.target.value,
                              })
                            }
                            className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs sm:text-sm focus:border-emerald-600 focus:outline-none"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            期望正文结构模板（可选，Markdown 二级标题骨架）
                          </label>
                          <textarea
                            rows={2}
                            value={cat.templateHint ?? ''}
                            onChange={(e) =>
                              updateCategoryAt(idx, {
                                templateHint: e.target.value || undefined,
                              })
                            }
                            placeholder={'## 故障现象\n\n## 根因定位\n\n## 修复与预防'}
                            className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-mono focus:border-emerald-600 focus:outline-none"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="pt-4 border-t border-slate-100 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900">
                    每日定时调度策略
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
                      晚间未审阅兜底推送 Cron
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
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      晚间未审阅手机推送通道
                    </h2>
                    <p className="text-xs text-slate-400">
                      保存配置后 Cron 调度器会即时热重载；若当天仍有 pending 草稿未审阅，将自动推送一次提醒，同日不重复打扰。
                    </p>
                  </div>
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
                      简报外网直达前缀（publicBaseUrl，可选）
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
                      签名密钥 Secret（可选）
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
                    私有 Git 远端备份（防资产锁死在本机）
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
                    启用远端同步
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
                  每次 Wiki 编译提交或回滚后自动后台 Push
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
                  {savingSettings ? '保存中...' : '保存服务端配置'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
