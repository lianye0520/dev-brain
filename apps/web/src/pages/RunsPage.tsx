/**
 * 独立的 Agent 运行追踪页（RunsPage）。
 * 按类型筛选并查看每次简报蒸馏与 Wiki 编译入库的模型配置、耗时、Token 消耗以及分步执行明细。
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
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-xl sm:text-2xl font-semibold text-slate-900">
          运行追踪
        </h1>

        <div className="inline-flex items-center gap-1.5 bg-white border border-slate-200 rounded-xl p-1 self-start">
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
              className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition ${
                runFilter === val
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* 左侧运行历史列表 */}
        <div className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100 overflow-hidden">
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
                    {run.runType === 'distill' ? '简报蒸馏' : 'Wiki 编译入库'}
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
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400 tabular-nums">
                  <span>
                    {run.totalInputTokens} in / {run.totalOutputTokens} out
                  </span>
                  <span>{run.durationMs} ms</span>
                </div>
              </button>
            ))
          )}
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
                      : 'Wiki 编译循环'}
                  </div>
                  <div className="text-xs text-slate-400 font-mono">
                    {selectedRun.id}
                  </div>
                </div>
                <div className="text-xs text-slate-500 tabular-nums">
                  {selectedRun.durationMs} ms ·{' '}
                  {selectedRun.totalInputTokens + selectedRun.totalOutputTokens}{' '}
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
                        className={`tabular-nums ${
                          step.status === 'succeeded'
                            ? 'text-emerald-700'
                            : 'text-rose-700 font-medium'
                        }`}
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
              <span>从左侧选择一条运行记录查看明细</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
