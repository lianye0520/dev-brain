/**
 * 本机 Agent 连接状态探测面板（AgentProbePanel）。
 * 展示 Codex、Gemini / Antigravity、Trae CN、WorkBuddy 四类本地客户端的连接状况：
 * - 优先结合在线采集器心跳与本机日志目录探测结果给出清晰状态徽章；
 * - 汇总库内待蒸馏 / 已蒸馏分段数与本地活跃时间；
 * - 支持一键「重新探测」即时校验本机接入状态。
 */
import { useCallback, useEffect, useState } from 'react';
import { ArrowsClockwise, WarningCircle } from '@phosphor-icons/react';
import type {
  AgentConnectionProbeItem,
  AgentProbeResponse,
  AgentProbeStatus,
  CollectorStatus,
} from '@devbrain/shared';
import { formatRelativeTime, type ToastNotice } from './AppShell.js';
import { ApiError, type DevBrainApiClient } from '../lib/api-client.js';

interface AgentProbePanelProps {
  client: DevBrainApiClient;
  onCollectorUpdated?: (status: CollectorStatus) => void;
  onNotify: (notice: ToastNotice) => void;
}

const STATUS_BADGE: Record<
  AgentProbeStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  connected: {
    label: '已连接',
    badgeClass: 'bg-emerald-50/85 text-emerald-800 border-emerald-200/80',
    dotClass: 'bg-emerald-600',
  },
  detected_unwatched: {
    label: '已发现 · 未监听',
    badgeClass: 'bg-amber-50/85 text-amber-800 border-amber-200/80',
    dotClass: 'bg-amber-500',
  },
  watching_empty: {
    label: '监听中 · 暂无日志',
    badgeClass: 'bg-sky-50/85 text-sky-800 border-sky-200/80',
    dotClass: 'bg-sky-500',
  },
  not_found: {
    label: '未检测到',
    badgeClass: 'bg-zinc-100/80 text-zinc-500 border-zinc-200/80',
    dotClass: 'bg-zinc-400',
  },
};

export function AgentProbePanel({
  client,
  onCollectorUpdated,
  onNotify,
}: AgentProbePanelProps) {
  const [probe, setProbe] = useState<AgentProbeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);

  const runProbe = useCallback(
    async (manualTrigger: boolean) => {
      if (manualTrigger) {
        setProbing(true);
      } else {
        setLoading(true);
      }

      try {
        const result = await client.probeAgents();
        setProbe(result);
        onCollectorUpdated?.(result.collector);

        if (manualTrigger) {
          const connectedCount = result.agents.filter(
            (a) => a.status === 'connected',
          ).length;
          const unwatchedCount = result.agents.filter(
            (a) => a.status === 'detected_unwatched',
          ).length;
          onNotify({
            type: 'success',
            message: `探测完成：已连接 ${connectedCount} 个 Agent，发现 ${unwatchedCount} 个未监听。`,
          });
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          onNotify({
            type: 'error',
            message:
              err instanceof Error ? err.message : '探测本机 Agent 连接失败',
          });
        }
      } finally {
        setLoading(false);
        setProbing(false);
      }
    },
    [client, onCollectorUpdated, onNotify],
  );

  useEffect(() => {
    void runProbe(false);
  }, [runProbe]);

  const unwatchedAgents =
    probe?.agents.filter((a) => a.status === 'detected_unwatched') ?? [];

  return (
    <section className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight text-zinc-950">
          本机 Agent 连接状态
        </h2>

        <div className="flex flex-wrap items-center gap-2">
          {probe && (
            <span
              className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border ${
                probe.collectorOnline
                  ? 'bg-emerald-50/80 text-emerald-800 border-emerald-200/80'
                  : 'bg-zinc-100/80 text-zinc-600 border-zinc-200/80'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  probe.collectorOnline ? 'bg-emerald-600' : 'bg-zinc-400'
                }`}
              />
              {probe.collectorOnline
                ? `采集器在线${probe.collector.hostname ? ` · ${probe.collector.hostname}` : ''}`
                : '采集器未在线'}
            </span>
          )}

          <button
            type="button"
            disabled={probing || loading}
            onClick={() => void runProbe(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-950 active:scale-[0.98] transition disabled:opacity-50 cursor-pointer"
          >
            <ArrowsClockwise
              size={14}
              className={probing ? 'animate-spin text-emerald-700' : ''}
            />
            {probing ? '探测中...' : '重新探测'}
          </button>
        </div>
      </div>

      {loading && !probe ? (
        <div className="rounded-xl border border-zinc-200/80 bg-white divide-y divide-zinc-100 overflow-hidden">
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className="p-3.5 flex items-center justify-between gap-4 animate-pulse"
            >
              <div className="space-y-1.5">
                <div className="h-4 w-36 rounded bg-zinc-100" />
                <div className="h-3 w-52 rounded bg-zinc-100/80" />
              </div>
              <div className="space-y-1.5 text-right">
                <div className="h-3.5 w-28 rounded bg-zinc-100 ml-auto" />
                <div className="h-3 w-20 rounded bg-zinc-100/80 ml-auto" />
              </div>
            </div>
          ))}
        </div>
      ) : probe ? (
        <div className="rounded-xl border border-zinc-200/80 bg-white overflow-hidden">
          <div className="divide-y divide-zinc-100">
            {probe.agents.map((item) => {
              const badge = STATUS_BADGE[item.status];
              return (
                <div
                  key={item.source}
                  className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 hover:bg-zinc-50/50 transition"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-zinc-950">
                        {item.label}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full border ${badge.badgeClass}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`}
                        />
                        {badge.label}
                      </span>
                    </div>
                    <p
                      title={item.paths.join(', ')}
                      className="text-xs font-mono text-zinc-500 truncate"
                    >
                      {item.paths.length > 0 ? item.paths.join(' , ') : '未配置探测路径'}
                    </p>
                  </div>

                  <div className="sm:text-right shrink-0 space-y-0.5 tabular-nums">
                    <div className="text-xs font-medium text-zinc-700">
                      {formatFileSummary(item)}
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      {formatSegmentSummary(item)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {(!probe.collectorOnline || unwatchedAgents.length > 0) && (
            <div className="border-t border-amber-200/70 bg-amber-50/60 px-3.5 py-2.5 flex items-start gap-2 text-xs text-amber-900">
              <WarningCircle
                size={15}
                className="shrink-0 text-amber-700 mt-0.5"
              />
              <span>
                {!probe.collectorOnline
                  ? '本地采集器当前未在线，运行 devbrain-collector start 后可自动实时同步。'
                  : `检测到 ${unwatchedAgents.map((a) => a.label).join('、')} 本地已有日志，但当前运行中的采集器未启用对应监听，重启采集器即可实时接入。`}
              </span>
            </div>
          )}

          <div className="border-t border-zinc-100 bg-zinc-50/70 px-3.5 py-2 text-[11px] text-zinc-500 flex flex-wrap items-center justify-between gap-2 tabular-nums">
            <span className="flex flex-wrap items-center gap-2">
              <span>
                探测方式：
                {probe.probeOrigin === 'collector'
                  ? '采集器实时上报'
                  : '服务端本机目录探测'}
              </span>
              {probe.collector.queuedCount > 0 && (
                <span>待上传队列 {probe.collector.queuedCount} 条</span>
              )}
            </span>
            <span className="flex flex-wrap items-center gap-3">
              <span>探测时间 {formatClockTime(probe.probedAt)}</span>
              <span>
                采集器心跳 {formatRelativeTime(probe.collector.lastHeartbeatAt)}
              </span>
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function formatFileSummary(item: AgentConnectionProbeItem): string {
  if (item.sessionFileCount > 0) {
    const activeText = item.latestFileAt
      ? ` · 最近活跃 ${formatRelativeTime(item.latestFileAt)}`
      : '';
    return `${item.sessionFileCount} 个会话${activeText}`;
  }
  if (item.detectedOnHost) {
    return '目录已就绪 · 暂无会话';
  }
  return '未发现本地日志';
}

function formatSegmentSummary(item: AgentConnectionProbeItem): string {
  if (item.pendingSegments === 0 && item.doneSegments === 0) {
    return '尚未同步入库';
  }
  if (item.pendingSegments > 0 && item.doneSegments > 0) {
    return `待蒸馏 ${item.pendingSegments} · 已蒸馏 ${item.doneSegments}`;
  }
  if (item.pendingSegments > 0) {
    return `待蒸馏 ${item.pendingSegments} 段`;
  }
  return `已蒸馏 ${item.doneSegments} 段`;
}

function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
