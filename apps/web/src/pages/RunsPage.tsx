/**
 * 独立的 Agent 运行追踪页（RunsPage，Phase 10D 产品级工作台升级）。
 * - 桌面端采用视口锁定 Split-Pane（左侧运行记录 + 右侧步骤时间线各自独立滚动），彻底消除长列表拖拉；
 * - 支持按运行类型（蒸馏 / 划词 / 编译 / 反刍 / 自进化）与状态（全部 / 成功 / 失败 / 运行中）组合筛选与分页加载；
 * - 首屏自动加载最新一条运行详情，顶部固定耗时/Token/步骤摘要条，超长入参/出参支持折叠展开。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle,
  Clock,
  TerminalWindow,
  Warning,
  XCircle,
} from '@phosphor-icons/react';
import type {
  AgentRun,
  AgentRunStatus,
  AgentRunType,
} from '@devbrain/shared';
import type { ToastNotice } from '../components/AppShell.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';

interface RunsPageProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
}

type RunTypeFilter = 'all' | AgentRunType;
type RunStatusFilter = 'all' | AgentRunStatus;

const COLLAPSE_THRESHOLD = 160;

const STEP_NAME_LABELS: Record<string, string> = {
  'distill.chunk': '会话分块切片',
  'distill.triage': '价值初筛与去噪',
  'distill.triage.auto_intercepted': '自进化规则拦截',
  'distill.abstract': '提炼结构化知识卡',
  'clip.extract': '网页划词结构化提炼',
  'wiki_compile.cluster_plan': '按主题聚类规划编译',
  'wiki_compile.llm_turn': 'Wiki 编译思考与决策',
  'wiki_compile.tool_call': '执行 Wiki 文件操作',
  'dreaming.graph_scan': '扫描 Wiki 知识图谱',
  'dreaming.inspect_turn': '反刍巡检分析',
  'dreaming.tool_call': '执行反刍检索工具',
  'dreaming.synthesize_proposals': '生成反刍整理提案',
  'preference_evolution.skip_insufficient_samples': '样本不足，跳过偏好进化',
  'preference_evolution.analyze': '分析审阅反馈与提炼偏好',
};

function formatStepName(stepName: string): string {
  return STEP_NAME_LABELS[stepName] ?? stepName;
}

export function RunsPage({ client, onNotify }: RunsPageProps) {
  const [runFilter, setRunFilter] = useState<RunTypeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>('all');
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [selectedRun, setSelectedRun] = useState<AgentRun | null>(null);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>(
    {},
  );

  const handleSelectRun = useCallback(
    async (runId: string) => {
      try {
        const res = await client.getRun(runId);
        setSelectedRun(res.run);
        setExpandedSteps({});
      } catch (err) {
        onNotify({
          type: 'error',
          message: err instanceof Error ? err.message : '加载步骤明细失败',
        });
      }
    },
    [client, onNotify],
  );

  const loadRuns = useCallback(
    async (
      typeF: RunTypeFilter,
      statusF: RunStatusFilter,
      offset = 0,
      append = false,
    ) => {
      if (append) {
        setLoadingMore(true);
      } else {
        setLoadingRuns(true);
      }
      try {
        const res = await client.listRuns({
          runType: typeF === 'all' ? undefined : typeF,
          status: statusF === 'all' ? undefined : statusF,
          limit: 25,
          offset,
        });
        setRuns((prev) => (append ? [...prev, ...res.runs] : res.runs));
        setHasMore(Boolean(res.hasMore));

        // 首次加载且有记录时自动选中第 1 条，避免右侧长期空白
        if (!append && res.runs.length > 0) {
          void handleSelectRun(res.runs[0]!.id);
        } else if (!append && res.runs.length === 0) {
          setSelectedRun(null);
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message: err instanceof Error ? err.message : '加载运行追踪失败',
          });
        }
      } finally {
        setLoadingRuns(false);
        setLoadingMore(false);
      }
    },
    [client, handleSelectRun, onNotify],
  );

  useEffect(() => {
    void loadRuns(runFilter, statusFilter, 0, false);
  }, [runFilter, statusFilter, loadRuns]);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-950">
            运行追踪
          </h1>

          {/* 状态筛选 */}
          <div className="inline-flex items-center gap-1 bg-zinc-100/85 rounded-lg p-1 self-start">
            {(
              [
                ['all', '全部状态'],
                ['succeeded', '成功'],
                ['failed', '仅失败'],
                ['running', '运行中'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStatusFilter(val)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition ${
                  statusFilter === val
                    ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* 任务类型筛选 */}
        <div className="inline-flex flex-wrap items-center gap-1 bg-zinc-100/85 rounded-lg p-1 self-start">
          {(
            [
              ['all', '全部类型'],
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

      {/* 视口锁定 Split-Pane：左右两栏各自独立滚动 */}
      <div className="rounded-xl border border-zinc-200/80 bg-white overflow-hidden lg:grid lg:grid-cols-12 lg:divide-x lg:divide-zinc-200/80 min-h-[520px] lg:h-[calc(100dvh-12.5rem)]">
        <div className="lg:col-span-5 bg-zinc-50/40 flex flex-col lg:h-full lg:overflow-hidden">
          <div className="divide-y divide-zinc-200/60 flex-1 overflow-y-auto">
            {loadingRuns ? (
              <div className="p-8 text-center text-xs text-zinc-400">
                正在加载运行记录...
              </div>
            ) : runs.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500">
                当前筛选条件下暂无 Agent 运行记录。
              </div>
            ) : (
              <>
                {runs.map((run) => {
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
                          {run.totalInputTokens} in / {run.totalOutputTokens}{' '}
                          out
                        </span>
                        <span>
                          {run.durationMs} ms ·{' '}
                          {run.createdAt.slice(5, 16).replace('T', ' ')}
                        </span>
                      </div>
                    </button>
                  );
                })}
                {hasMore && (
                  <div className="p-3 text-center bg-zinc-50/70">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() =>
                        void loadRuns(
                          runFilter,
                          statusFilter,
                          runs.length,
                          true,
                        )
                      }
                      className="px-3.5 py-1.5 rounded-lg border border-zinc-200/90 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer transition"
                    >
                      {loadingMore ? '加载中…' : '加载更多记录'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* 右侧步骤时间线：顶部摘要吸顶 + 时间线独立滚动 */}
        <div className="lg:col-span-7 bg-white flex flex-col lg:h-full lg:overflow-hidden">
          {selectedRun ? (
            <>
              <div className="px-5 sm:px-6 py-4 border-b border-zinc-100 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-white">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold tracking-tight text-zinc-950">
                      {formatRunTypeLabel(selectedRun.runType)}
                    </span>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-600">
                      {(selectedRun.steps ?? []).length} 步
                    </span>
                  </div>
                  <div className="text-xs text-zinc-400 font-mono mt-0.5 tabular-nums">
                    {selectedRun.id}
                  </div>
                </div>
                <div className="text-xs text-zinc-600 font-mono tabular-nums bg-zinc-50 px-2.5 py-1 rounded-lg border border-zinc-200/70">
                  {selectedRun.durationMs} ms ·{' '}
                  {selectedRun.totalInputTokens + selectedRun.totalOutputTokens}{' '}
                  tokens
                </div>
              </div>

              <div className="p-5 sm:p-6 flex-1 overflow-y-auto space-y-5">
                {selectedRun.errorMessage && (
                  <div className="rounded-lg border border-rose-200/80 bg-rose-50/80 px-3 py-2 text-xs text-rose-800 flex items-start gap-2">
                    <Warning size={15} className="shrink-0 mt-0.5" />
                    <span>{selectedRun.errorMessage}</span>
                  </div>
                )}

                {/* 垂直时间线轨道 */}
                <div className="border-l border-zinc-200 ml-2 pl-4 space-y-5">
                  {(selectedRun.steps ?? []).map((step) => {
                    const ok = step.status === 'succeeded';
                    const isLong =
                      step.inputSummary.length > COLLAPSE_THRESHOLD ||
                      step.outputSummary.length > COLLAPSE_THRESHOLD;
                    const expanded = Boolean(expandedSteps[step.id]);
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
                            <span title={step.stepName}>
                              {formatStepName(step.stepName)}
                            </span>
                            {step.stepName ===
                              'distill.triage.auto_intercepted' && (
                              <span className="px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200/80 text-[11px] font-medium">
                                已自动跳过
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
                        <div
                          className={`text-zinc-500 break-words leading-relaxed ${
                            !expanded && isLong ? 'line-clamp-2' : ''
                          }`}
                        >
                          输入：{step.inputSummary}
                        </div>
                        <div
                          className={`text-zinc-700 break-words leading-relaxed ${
                            !expanded && isLong ? 'line-clamp-2' : ''
                          }`}
                        >
                          输出：{step.outputSummary}
                        </div>
                        {isLong && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSteps((prev) => ({
                                ...prev,
                                [step.id]: !expanded,
                              }))
                            }
                            className="text-[11px] font-medium text-emerald-700 hover:underline cursor-pointer"
                          >
                            {expanded ? '收起详情' : '展开完整摘要'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            <div className="h-full min-h-[360px] flex flex-col items-center justify-center text-center text-sm text-zinc-500 gap-2.5 p-6">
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
