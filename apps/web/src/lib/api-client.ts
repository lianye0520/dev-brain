/**
 * DevBrain 前端强类型 HTTP API 客户端（DevBrainApiClient）。
 * 复用 @devbrain/shared 的领域类型与服务端全套 REST 接口对齐：
 * - 自动注入 Bearer Token 与可配置的远程 Server URL；
 * - 遇到 401 自动触发 onUnauthorized 回调呼出解锁门禁；
 * - 遇到 409 回滚冲突或 422 链接抓取失败时保留结构化响应体供界面展示明确指引。
 */
import type {
  AdoptEvolutionRulesRequest,
  AgentProbeResponse,
  AgentRun,
  AgentRunStatus,
  AgentRunType,
  AppSettings,
  AutonomousDigestResponse,
  BriefingCalendarResponse,
  CardCategory,
  CardRewriteRequest,
  CardRewriteResponse,
  ClipIngestRequest,
  ClipIngestResponse,
  ClipJobRecord,
  DailyBriefing,
  DraftCard,
  DreamingProposal,
  DreamingProposalStatus,
  EvolutionCandidateRule,
  LearnedPreferenceRule,
  ManualIngestRequest,
  NotifierConfig,
  PreferenceEvolutionLedgerResponse,
  PreferenceLedgerSnapshot,
  RevertResult,
  SubmitReviewRequest,
  UpdateDraftCardRequest,
  WikiCommitRecord,
  WikiDiffResult,
  WikiPage,
  WikiSearchHit,
} from '@devbrain/shared';
import {
  normalizeServerUrl,
  type ConnectionConfig,
} from './connection.js';

/** 携带 HTTP 状态码和服务端结构化报错体的前端请求异常 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface GenerateBriefingApiResponse {
  briefing: DailyBriefing;
  generatedCardCount: number;
  processedSegmentCount: number;
  run: AgentRun | null;
}

export interface SubmitReviewApiResponse {
  compiled: boolean;
  compiledCardIds: string[];
  commitHash: string | null;
  changedFiles: string[];
  run: AgentRun | null;
  briefing: DailyBriefing;
}

export interface ManualIngestApiResponse {
  accepted: number;
  deduplicated: number;
  segmentId?: string;
  title?: string;
}

export type WikiPagesApiResponse =
  | { mode: 'list'; pages: WikiPage[] }
  | { mode: 'search'; hits: WikiSearchHit[] };

export interface DreamingRunResponse {
  summary: string;
  graphDigest: {
    totalPages: number;
    candidateDuplicatePairs: Array<{
      pathA: string;
      pathB: string;
      reason: string;
    }>;
    candidateCrossLinkPairs: Array<{
      pathA: string;
      pathB: string;
      sharedTags: string[];
    }>;
    orphanPaths: string[];
    recentCareerPaths: string[];
  };
  proposals: DreamingProposal[];
  autoApplied?: ApplyDreamingProposalsResponse | null;
  run: AgentRun;
}

export interface ApplyDreamingProposalsResponse {
  appliedProposals: DreamingProposal[];
  commitHash: string | null;
  changedFiles: string[];
  createdCardIds: string[];
  run: AgentRun | null;
}

export interface PreferenceEvolutionRunResponse {
  summary: string;
  feedbackStats: {
    totalReviewed: number;
    discardedCount: number;
    compiledCount: number;
    approvedCount: number;
    topDiscardedTags: Array<{ tag: string; discarded: number; kept: number }>;
    topKeptTags: Array<{ tag: string; kept: number; discarded: number }>;
  };
  candidates: EvolutionCandidateRule[];
  run: AgentRun;
}

export interface SchedulerHealthStatus {
  running: boolean;
  distillCron: string;
  reminderCron: string;
  dreamingEnabled?: boolean;
  dreamingCron?: string;
  timezone: string;
  lastDistillRunAt: string | null;
  lastReminderCheckAt: string | null;
  lastReminderSentAt: string | null;
  lastDreamingRunAt?: string | null;
}

export interface HealthApiResponse {
  ok: boolean;
  service: string;
  time: string;
  scheduler?: SchedulerHealthStatus;
}

export interface TestNotifyApiResponse {
  ok: boolean;
  channel: string;
  sentAt: string;
}

export interface ApiClientOptions {
  fetcher?: typeof fetch;
  onUnauthorized?: () => void;
}

/**
 * 封装所有对 DevBrain 服务端的强类型 API 调用。
 */
export class DevBrainApiClient {
  private readonly fetcher: typeof fetch;
  private readonly onUnauthorized?: () => void;

  constructor(
    private readonly getConfig: () => ConnectionConfig,
    options: ApiClientOptions = {},
  ) {
    this.fetcher =
      options.fetcher ??
      ((input, init) => globalThis.fetch(input, init));
    this.onUnauthorized = options.onUnauthorized;
  }

  health() {
    return this.request<HealthApiResponse>('/api/health');
  }

  getLatestBriefing() {
    return this.request<{ briefing: DailyBriefing | null }>(
      '/api/briefings/latest',
    );
  }

  /** 查询各自然日的简报与未蒸馏会话统计，驱动日历按日切换 */
  getBriefingCalendar(limit?: number) {
    const suffix = limit !== undefined ? `?limit=${limit}` : '';
    return this.request<BriefingCalendarResponse>(
      `/api/briefings/calendar${suffix}`,
    );
  }

  getBriefingByDate(date: string) {
    return this.request<{ briefing: DailyBriefing }>(
      `/api/briefings/${encodeURIComponent(date)}`,
    );
  }

  generateBriefing(date?: string) {
    return this.request<GenerateBriefingApiResponse>('/api/briefings/generate', {
      method: 'POST',
      body: JSON.stringify(date ? { date } : {}),
    });
  }

  updateCard(cardId: string, patch: UpdateDraftCardRequest) {
    return this.request<{ card: DraftCard; briefing: DailyBriefing }>(
      `/api/cards/${encodeURIComponent(cardId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  /** 按用户指令生成单卡重写预览与可选长期风格提案（不直接修改数据库） */
  rewriteCard(cardId: string, req: CardRewriteRequest) {
    return this.request<CardRewriteResponse>(
      `/api/cards/${encodeURIComponent(cardId)}/rewrite`,
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
  }

  submitReview(briefingId: string, req: SubmitReviewRequest = {}) {
    return this.request<SubmitReviewApiResponse>(
      `/api/briefings/${encodeURIComponent(briefingId)}/submit-review`,
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
  }

  ingestManual(input: ManualIngestRequest) {
    return this.request<ManualIngestApiResponse>('/api/ingest/manual', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  /** 浏览器划词快车道收录（跳过降噪直接提炼成卡） */
  ingestClip(input: Partial<ClipIngestRequest> & { text: string }) {
    return this.request<ClipIngestResponse>('/api/ingest/clip', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  /** 查询近期划词快车道任务状态 */
  listClipJobs(limit = 20) {
    return this.request<{ jobs: ClipJobRecord[] }>(
      `/api/ingest/clips?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  listWikiPages(params: { category?: CardCategory; q?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.category) qs.set('category', params.category);
    if (params.q && params.q.trim()) qs.set('q', params.q.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<WikiPagesApiResponse>(`/api/wiki/pages${suffix}`);
  }

  getWikiPage(pagePath: string) {
    const qs = new URLSearchParams({ path: pagePath });
    return this.request<{ page: WikiPage }>(`/api/wiki/page?${qs.toString()}`);
  }

  getWikiIndex() {
    return this.request<{ content: string }>('/api/wiki/index');
  }

  getWikiLog() {
    return this.request<{ content: string }>('/api/wiki/log');
  }

  listWikiCommits(params: { limit?: number; offset?: number } = {}) {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<{ commits: WikiCommitRecord[]; hasMore?: boolean }>(
      `/api/wiki/commits${suffix}`,
    );
  }

  getWikiCommitDiff(hash: string) {
    return this.request<WikiDiffResult>(
      `/api/wiki/commits/${encodeURIComponent(hash)}/diff`,
    );
  }

  revertWikiCommit(hash: string) {
    return this.request<RevertResult>(
      `/api/wiki/commits/${encodeURIComponent(hash)}/revert`,
      { method: 'POST' },
    );
  }

  listRuns(
    params: {
      runType?: AgentRunType;
      status?: AgentRunStatus;
      limit?: number;
      offset?: number;
    } = {},
  ) {
    const qs = new URLSearchParams();
    if (params.runType) qs.set('runType', params.runType);
    if (params.status) qs.set('status', params.status);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<{ runs: AgentRun[]; hasMore?: boolean }>(
      `/api/runs${suffix}`,
    );
  }

  getAutonomousDigest() {
    return this.request<AutonomousDigestResponse>('/api/digest/autonomous');
  }

  getRun(runId: string) {
    return this.request<{ run: AgentRun }>(
      `/api/runs/${encodeURIComponent(runId)}`,
    );
  }

  getSettings() {
    return this.request<AppSettings>('/api/settings');
  }

  updateSettings(settings: AppSettings) {
    return this.request<AppSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    });
  }

  /** 发送测试推送，验证晚间未审阅提醒通道配置是否有效 */
  testNotify(notifier?: NotifierConfig) {
    return this.request<TestNotifyApiResponse>('/api/settings/test-notify', {
      method: 'POST',
      body: JSON.stringify(notifier ? { notifier } : {}),
    });
  }

  /** 实时探测本机 Coding Agent 连接、目录存在性与入库统计 */
  probeAgents() {
    return this.request<AgentProbeResponse>('/api/agents/probe');
  }

  // ==================== Phase 8: Dreaming 反刍整理 ====================

  runDreaming() {
    return this.request<DreamingRunResponse>('/api/dreaming/run', {
      method: 'POST',
    });
  }

  listDreamingProposals(status?: DreamingProposalStatus) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request<{ proposals: DreamingProposal[] }>(
      `/api/dreaming/proposals${qs}`,
    );
  }

  applyDreamingProposals(proposalIds: string[]) {
    return this.request<ApplyDreamingProposalsResponse>(
      '/api/dreaming/proposals/apply',
      {
        method: 'POST',
        body: JSON.stringify({ proposalIds }),
      },
    );
  }

  dismissDreamingProposal(id: string) {
    return this.request<{ proposal: DreamingProposal }>(
      `/api/dreaming/proposals/${encodeURIComponent(id)}/dismiss`,
      { method: 'POST' },
    );
  }

  // ==================== Phase 9: 偏好自进化与版本账本 ====================

  runPreferenceEvolution() {
    return this.request<PreferenceEvolutionRunResponse>('/api/evolution/run', {
      method: 'POST',
    });
  }

  adoptEvolutionRules(req: AdoptEvolutionRulesRequest) {
    return this.request<{
      addedRules: LearnedPreferenceRule[];
      allRules: LearnedPreferenceRule[];
      snapshot: PreferenceLedgerSnapshot;
    }>('/api/evolution/rules/adopt', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  getPreferenceLedger() {
    return this.request<PreferenceEvolutionLedgerResponse>(
      '/api/evolution/ledger',
    );
  }

  toggleLearnedRule(id: string, enabled: boolean) {
    return this.request<{
      rule: LearnedPreferenceRule;
      snapshot: PreferenceLedgerSnapshot;
    }>(`/api/evolution/rules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  }

  deleteLearnedRule(id: string) {
    return this.request<{
      deletedId: string;
      snapshot: PreferenceLedgerSnapshot;
    }>(`/api/evolution/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  rollbackPreferenceLedger(version: number) {
    return this.request<{
      rules: LearnedPreferenceRule[];
      snapshot: PreferenceLedgerSnapshot;
    }>(`/api/evolution/ledger/${encodeURIComponent(String(version))}/rollback`, {
      method: 'POST',
    });
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const config = this.getConfig();
    const baseUrl = normalizeServerUrl(config.serverUrl);
    const url = baseUrl ? `${baseUrl}${path}` : path;

    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body !== undefined && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
    if (config.accessToken) {
      headers.authorization = `Bearer ${config.accessToken}`;
      headers['x-devbrain-token'] = config.accessToken;
    }

    const res = await this.fetcher(url, {
      ...init,
      headers,
    });

    const text = await res.text();
    let parsedBody: unknown = undefined;
    if (text) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = text;
      }
    }

    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError(401, '未授权或访问口令无效，请重新验证', parsedBody);
    }

    if (!res.ok) {
      const serverMsg =
        typeof parsedBody === 'object' &&
        parsedBody !== null &&
        'error' in parsedBody &&
        typeof (parsedBody as { error?: unknown }).error === 'string'
          ? (parsedBody as { error: string }).error
          : typeof parsedBody === 'object' &&
              parsedBody !== null &&
              'message' in parsedBody &&
              typeof (parsedBody as { message?: unknown }).message === 'string'
            ? (parsedBody as { message: string }).message
            : `请求失败 (${res.status})`;

      throw new ApiError(res.status, serverMsg, parsedBody);
    }

    return parsedBody as T;
  }
}
