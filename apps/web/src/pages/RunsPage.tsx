/**
 * 独立的 Agent 运行追踪页（RunsPage）。
 * 采用一体化 Split-Pane 与垂直步骤时间线轨道，按类型筛选并查看每次简报蒸馏与 Wiki 编译的模型配置、
 * 耗时、Token 消耗及分步执行明细。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle,
  Clock,
  TerminalWindow,
  Warning,
  XCircle,
} from '@phosphor-icons/react';
import type { AgentRun, AgentRunType } from '@devbrain/shared';
import type { ToastNotice } from '../components/AppShell.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';

interface RunsPageProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
}

type RunTypeFilter = 'all' | AgentRunType;

export function RunsPage({ client, onNotify }: RunsPageProps) {
  const [runFilter, setRunFilter] = useState<RunTypeFilter>('all');
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [selectedRun, setSelectedRun] = useState<AgentRun | null>(null);
  const [loadingRuns, setLoadingRuns] = useState(true);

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

  useEffect(() => {
    void loadRuns(runFilter);
  }, [runFilter, loadRuns]);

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

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-950">
          运行追踪
        </h1>

        <div className="inline-flex flex-wrap items-center gap-1 bg-zinc-100/85 rounded-lg p-1 self-start">
          {(
            [
              ['all', '全部'],
              ['distill', '蒸馏流水线'],
              ['clip_ingest', '划词成卡'],
              ['wiki_compile', 'Wiki 编译'],
              ['dreaming', 'Wiki 反刍'],
              ['preference_evolution', '偏好自进化'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => setRunFilter(val)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer transition ${
                runFilter === val
                  ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                  : 'text-zinc-600 hover:text-zinc-950'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 一体化 Split-Pane：左侧运行记录列表 + 右侧垂直步骤时间线 */}
      <div className="rounded-xl border border-zinc-200/80 bg-white overflow-hidden lg:grid lg:grid-cols-12 lg:divide-x lg:divide-zinc-200/80 min-h-[520px]">
        <div className="lg:col-span-5 bg-zinc-50/40 divide-y divide-zinc-200/60 overflow-y-auto">
          {loadingRuns ? (
            <div className="p-8 text-center text-xs text-zinc-400">
              正在加载运行记录...
            </div>
          ) : runs.length === 0 ? (
            <div className="p-8 text-center text-xs text-zinc-500">
              暂无 Agent 运行记录。
            </div>
          ) : (
            runs.map((run) => {
              const isSelected = selectedRun?.id === run.id;
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => void handleSelectRun(run.id)}
                  className={`w-full text-left p-3.5 transition cursor-pointer ${
                    isSelected
                      ? 'bg-white shadow-[inset_2px_0_0_0_#047857]'
                      : 'hover:bg-white/80'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="text-xs font-semibold text-zinc-900">
                      {formatRunTypeLabel(run.runType)}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full border ${
                        run.status === 'succeeded'
                          ? 'bg-emerald-50/80 text-emerald-800 border-emerald-200/80'
                          : run.status === 'failed'
                            ? 'bg-rose-50/80 text-rose-700 border-rose-200/80'
                            : 'bg-amber-50/80 text-amber-800 border-amber-200/80'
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
                  <div className="text-xs text-zinc-500 truncate">
                    {run.modelSummary}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400 font-mono tabular-nums">
                    <span>
                      {run.totalInputTokens} in / {run.totalOutputTokens} out
                    </span>
                    <span>{run.durationMs} ms</span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="lg:col-span-7 bg-white p-5 sm:p-6">
          {selectedRun ? (
            <div className="animate-panel-in space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3.5 border-b border-zinc-100">
                <div>
                  <div className="text-sm font-semibold tracking-tight text-zinc-950">
                    {formatRunTypeLabel(selectedRun.runType)}
                  </div>
                  <div className="text-xs text-zinc-400 font-mono mt-0.5 tabular-nums">
                    {selectedRun.id}
                  </div>
                </div>
                <div className="text-xs text-zinc-500 font-mono tabular-nums">
                  {selectedRun.durationMs} ms ·{' '}
                  {selectedRun.totalInputTokens + selectedRun.totalOutputTokens}{' '}
                  tokens
                </div>
              </div>

              {selectedRun.errorMessage && (
                <div className="rounded-lg border border-rose-200/80 bg-rose-50/80 px-3 py-2 text-xs text-rose-800 flex items-start gap-2">
                  <Warning size={15} className="shrink-0 mt-0.5" />
                  <span>{selectedRun.errorMessage}</span>
                </div>
              )}

              {/* 垂直时间线轨道，避免多层嵌套盒子 */}
              <div className="border-l border-zinc-200 ml-2 pl-4 space-y-5">
                {(selectedRun.steps ?? []).map((step) => {
                  const ok = step.status === 'succeeded';
                  return (
                    <div key={step.id} className="relative text-xs space-y-1.5">
                      <span
                        className={`absolute -left-[21px] top-1.5 w-2 h-2 rounded-full ring-4 ring-white ${
                          ok ? 'bg-emerald-600' : 'bg-rose-600'
                        }`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-semibold text-zinc-900 flex items-center gap-1.5">
                          <span className="font-mono text-zinc-400 tabular-nums">
                            #{step.stepIndex + 1}
                          </span>
                          <span>{step.stepName}</span>
                          {step.stepName ===
                            'distill.triage.auto_intercepted' && (
                            <span className="px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200/80 text-[11px] font-medium">
                              自进化规则拦截
                            </span>
                          )}
                          {step.toolName && (
                            <span className="font-mono px-1.5 py-0.5 rounded-md bg-zinc-100 text-zinc-700">
                              {step.toolName}
                            </span>
                          )}
                        </div>
                        <span
                          className={`font-mono tabular-nums ${
                            ok ? 'text-emerald-700' : 'text-rose-700 font-medium'
                          }`}
                        >
                          {step.durationMs} ms · {step.inputTokens}/
                          {step.outputTokens} tok
                        </span>
                      </div>
                      <div className="text-zinc-500 break-words leading-relaxed">
                        输入：{step.inputSummary}
                      </div>
                      <div className="text-zinc-700 break-words leading-relaxed">
                        输出：{step.outputSummary}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="h-full min-h-[360px] flex flex-col items-center justify-center text-center text-sm text-zinc-500 gap-2.5">
              <TerminalWindow size={28} className="text-zinc-300" />
              <span>从左侧选择一条运行记录查看明细</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function formatRunTypeLabel(runType: AgentRunType): string {
  switch (runType) {
    case 'distill':
      return '简报蒸馏';
    case 'clip_ingest':
      return '浏览器划词成卡';
    case 'wiki_compile':
      return 'Wiki 编译入库';
    case 'dreaming':
      return 'Wiki 反刍巡检';
    case 'preference_evolution':
      return '偏好自进化分析';
  }
}
