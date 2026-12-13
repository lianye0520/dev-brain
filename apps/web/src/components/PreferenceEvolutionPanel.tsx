/**
 * Phase 9：可审计、可回滚的偏好自进化面板（PreferenceEvolutionPanel）。
 * 落地 Anti-Misfiltering 三重护栏：
 * 1. 基于历史丢弃与保留正负样本归纳候选规则，每条规则强制展示依据卡片列表；
 * 2. 已采纳规则明确标记「AI 自进化（auto_learned）」与手动规则分离，支持单条启停与删除；
 * 3. 提供独立「学习账本时间线」支持一键回滚到任意历史版本，并透明展示近期被自进化规则拦截跳过的对话摘要。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowCounterClockwise,
  Check,
  ClockCounterClockwise,
  ShieldWarning,
  Sparkle,
  Trash,
} from '@phosphor-icons/react';
import type {
  EvolutionCandidateRule,
  InterceptedTriageLog,
  LearnedPreferenceRule,
  PreferenceLedgerSnapshot,
} from '@devbrain/shared';
import type { ToastNotice } from './AppShell.js';
import type { DevBrainApiClient } from '../lib/api-client.js';

interface PreferenceEvolutionPanelProps {
  client: DevBrainApiClient;
  onNotify: (notice: ToastNotice) => void;
}

export function PreferenceEvolutionPanel({
  client,
  onNotify,
}: PreferenceEvolutionPanelProps) {
  const [rules, setRules] = useState<LearnedPreferenceRule[]>([]);
  const [snapshots, setSnapshots] = useState<PreferenceLedgerSnapshot[]>([]);
  const [interceptedLogs, setInterceptedLogs] = useState<InterceptedTriageLog[]>(
    [],
  );
  const [candidates, setCandidates] = useState<EvolutionCandidateRule[]>([]);
  const [selectedCandidateIdxs, setSelectedCandidateIdxs] = useState<number[]>(
    [],
  );
  const [evolutionRunId, setEvolutionRunId] = useState<string | null>(null);
  const [analysisSummary, setAnalysisSummary] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadLedger = useCallback(async () => {
    setLoading(true);
    try {
      const res = await client.getPreferenceLedger();
      setRules(res.rules);
      setSnapshots(res.snapshots);
      setInterceptedLogs(res.interceptedLogs);
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '加载自进化账本失败',
      });
    } finally {
      setLoading(false);
    }
  }, [client, onNotify]);

  useEffect(() => {
    void loadLedger();
  }, [loadLedger]);

  async function handleRunAnalysis() {
    setAnalyzing(true);
    try {
      const res = await client.runPreferenceEvolution();
      setCandidates(res.candidates);
      setSelectedCandidateIdxs(res.candidates.map((_, i) => i));
      setEvolutionRunId(res.run.id);
      setAnalysisSummary(
        `${res.summary}（已审阅 ${res.feedbackStats.totalReviewed} 张：丢弃 ${res.feedbackStats.discardedCount} / 已入库 ${res.feedbackStats.compiledCount}）`,
      );
      onNotify({
        type: 'success',
        message:
          res.candidates.length > 0
            ? `分析完成，提炼出 ${res.candidates.length} 条带证据候选规则，请核对后采纳。`
            : '分析完成，当前暂未发现高置信度新规则。',
      });
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '执行审阅反馈分析失败',
      });
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleAdoptSelected() {
    const picked = selectedCandidateIdxs
      .map((i) => candidates[i])
      .filter((c): c is EvolutionCandidateRule => Boolean(c));
    if (picked.length === 0) return;

    setAdopting(true);
    try {
      const res = await client.adoptEvolutionRules({
        evolutionRunId,
        candidates: picked,
      });
      setCandidates([]);
      setSelectedCandidateIdxs([]);
      onNotify({
        type: 'success',
        message: `已采纳 ${res.addedRules.length} 条自进化规则并记入学习账本 v${res.snapshot.version}。`,
      });
      await loadLedger();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '采纳规则失败',
      });
    } finally {
      setAdopting(false);
    }
  }

  async function handleToggleRule(rule: LearnedPreferenceRule) {
    setBusyId(rule.id);
    try {
      const res = await client.toggleLearnedRule(rule.id, !rule.enabled);
      onNotify({
        type: 'success',
        message: `${res.rule.enabled ? '已启用' : '已停用'}规则「${res.rule.value}」（账本 v${res.snapshot.version}）。`,
      });
      await loadLedger();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '切换规则状态失败',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteRule(rule: LearnedPreferenceRule) {
    setBusyId(rule.id);
    try {
      const res = await client.deleteLearnedRule(rule.id);
      onNotify({
        type: 'success',
        message: `已删除规则「${rule.value}」（账本 v${res.snapshot.version}，可随时从历史快照回滚恢复）。`,
      });
      await loadLedger();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '删除规则失败',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRollback(version: number) {
    setBusyId(`v-${version}`);
    try {
      const res = await client.rollbackPreferenceLedger(version);
      onNotify({
        type: 'success',
        message: `已一键回滚至历史版本 v${version}，生成新快照 v${res.snapshot.version}。`,
      });
      await loadLedger();
    } catch (err) {
      onNotify({
        type: 'error',
        message: err instanceof Error ? err.message : '账本回滚失败',
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* 顶部引导与触发区 */}
      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
            <Sparkle size={17} className="text-emerald-700" weight="duotone" />
            <span>可审计、可回滚的偏好自进化</span>
          </div>
          <p className="text-xs text-zinc-500 leading-relaxed max-w-2xl">
            对比你历史「丢弃」与「入库」的正负审阅样本，自动提炼带卡片证据的排除主题与写作偏好规则。
            每条规则均标注{' '}
            <code className="px-1 py-0.5 rounded bg-zinc-200/70 text-zinc-800">
              auto_learned
            </code>{' '}
            与手动规则隔离，支持单条停用、一键回滚版本快照与误杀拦截审计。
          </p>
          {analysisSummary && (
            <p className="text-xs text-emerald-800 bg-emerald-50/80 border border-emerald-200/70 rounded-lg px-2.5 py-1.5 mt-2">
              {analysisSummary}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleRunAnalysis()}
          disabled={analyzing}
          className="shrink-0 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-60 transition cursor-pointer"
        >
          <Sparkle size={14} weight="fill" />
          {analyzing ? '正在分析审阅反馈…' : '分析历史审阅反馈'}
        </button>
      </div>

      {/* 待确认候选规则 */}
      {candidates.length > 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/25 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-zinc-950">
              待确认候选自进化规则 ({candidates.length})
            </h3>
            <button
              type="button"
              disabled={selectedCandidateIdxs.length === 0 || adopting}
              onClick={() => void handleAdoptSelected()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-40 transition cursor-pointer"
            >
              <Check size={14} weight="bold" />
              {adopting
                ? '正在写入账本…'
                : `采纳已选并保存快照 (${selectedCandidateIdxs.length})`}
            </button>
          </div>

          <div className="space-y-3">
            {candidates.map((cand, idx) => {
              const checked = selectedCandidateIdxs.includes(idx);
              return (
                <label
                  key={`${cand.kind}-${cand.value}`}
                  className="block rounded-lg border border-zinc-200/90 bg-white p-3.5 cursor-pointer space-y-2"
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedCandidateIdxs((prev) =>
                          prev.includes(idx)
                            ? prev.filter((i) => i !== idx)
                            : [...prev, idx],
                        )
                      }
                      className="mt-1 rounded border-zinc-300 text-emerald-700"
                    />
                    <div className="space-y-1 flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-800 border border-amber-200/80">
                          {cand.kind === 'excluded_topic'
                            ? '排除主题'
                            : '写作偏好'}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[11px] bg-zinc-100 text-zinc-600">
                          置信度：{cand.confidence}
                        </span>
                        <span className="text-sm font-semibold text-zinc-950">
                          {cand.value}
                        </span>
                      </div>
                      <p className="text-xs text-zinc-600">{cand.rationale}</p>
                      <div className="pt-1 space-y-1">
                        <div className="text-[11px] font-medium text-zinc-500">
                          依据卡片 ({cand.evidence.length})：
                        </div>
                        {cand.evidence.map((ev) => (
                          <div
                            key={ev.cardId}
                            className="text-[11px] text-zinc-600 bg-zinc-50 rounded px-2 py-1 border border-zinc-200/60"
                          >
                            <span className="font-medium text-zinc-800">
                              [{ev.reviewStatus}] {ev.cardTitle}
                            </span>{' '}
                            — {ev.reason}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* 已生效的自进化规则列表 */}
      <div className="rounded-xl border border-zinc-200/80 bg-white p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-zinc-950">
            AI 自进化规则（auto_learned · {rules.length} 条）
          </h3>
        </div>

        {loading ? (
          <div className="text-xs text-zinc-400 py-4 text-center">加载中…</div>
        ) : rules.length === 0 ? (
          <div className="text-xs text-zinc-500 py-6 text-center border border-dashed border-zinc-200 rounded-lg">
            尚未采纳任何 AI 自进化规则。你可以随时点击上方按钮基于历史审阅记录生成候选规则。
          </div>
        ) : (
          <div className="divide-y divide-zinc-100">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className={`py-3.5 first:pt-0 last:pb-0 space-y-2 ${
                  rule.enabled ? '' : 'opacity-60'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-800 border border-emerald-200/80">
                        AI 自进化
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-zinc-100 text-zinc-700 border border-zinc-200/80">
                        {rule.kind === 'excluded_topic' ? '排除主题' : '写作偏好'}
                      </span>
                      <span className="text-sm font-semibold text-zinc-950">
                        {rule.value}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-600">{rule.rationale}</p>
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {rule.evidence.map((ev) => (
                        <span
                          key={ev.cardId}
                          title={ev.reason}
                          className="text-[11px] text-zinc-500 bg-zinc-50 border border-zinc-200/70 rounded px-2 py-0.5"
                        >
                          依据：{ev.cardTitle}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busyId === rule.id}
                      onClick={() => void handleToggleRule(rule)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition cursor-pointer ${
                        rule.enabled
                          ? 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50'
                          : 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                      }`}
                    >
                      {rule.enabled ? '停用' : '重新启用'}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === rule.id}
                      onClick={() => void handleDeleteRule(rule)}
                      title="删除规则（仍可从账本回滚）"
                      className="p-1.5 rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600 transition cursor-pointer"
                    >
                      <Trash size={14} />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 双栏底部：左侧学习账本时间线 & 一键回滚 + 右侧被拦截对话透明审计 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="rounded-xl border border-zinc-200/80 bg-white p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
            <ClockCounterClockwise size={16} className="text-zinc-500" />
            <span>学习账本版本时间线（支持一键回滚）</span>
          </div>
          {snapshots.length === 0 ? (
            <p className="text-xs text-zinc-500 py-4 text-center">
              暂无规则变更快照。
            </p>
          ) : (
            <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
              {snapshots.map((snap, idx) => (
                <div
                  key={snap.id}
                  className="rounded-lg border border-zinc-200/75 p-3 flex items-start justify-between gap-2 text-xs"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-zinc-900">
                        v{snap.version}
                      </span>
                      {idx === 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium">
                          当前版本
                        </span>
                      )}
                      <span className="text-zinc-400 font-mono text-[11px]">
                        {snap.createdAt.slice(0, 16).replace('T', ' ')}
                      </span>
                    </div>
                    <p className="text-zinc-700">{snap.summary}</p>
                    <p className="text-[11px] text-zinc-400">
                      快照内含 {snap.rules.length} 条自进化规则
                    </p>
                  </div>
                  {idx > 0 && (
                    <button
                      type="button"
                      disabled={busyId === `v-${snap.version}`}
                      onClick={() => void handleRollback(snap.version)}
                      className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 text-zinc-700 hover:bg-zinc-100 text-[11px] font-medium transition cursor-pointer"
                    >
                      <ArrowCounterClockwise size={12} />
                      回滚
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-zinc-200/80 bg-white p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-950">
            <ShieldWarning size={16} className="text-amber-600" />
            <span>近期自进化规则拦截审计（防误杀）</span>
          </div>
          {interceptedLogs.length === 0 ? (
            <p className="text-xs text-zinc-500 py-4 text-center">
              近期没有被 AI 自进化排除规则拦截跳过的会话片段。
            </p>
          ) : (
            <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
              {interceptedLogs.map((log) => (
                <div
                  key={log.stepId}
                  className="rounded-lg border border-amber-200/80 bg-amber-50/40 p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-amber-900">
                      命中规则：{log.matchedRule ?? '自进化排除主题'}
                    </span>
                    <span className="font-mono text-[11px] text-zinc-400">
                      {log.source ?? 'session'} · {log.createdAt.slice(5, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <p className="text-zinc-700 break-words">{log.inputSummary}</p>
                  <p className="text-[11px] text-zinc-500 break-words">
                    {log.outputSummary}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
