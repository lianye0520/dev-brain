/**
 * SQLite 数据库表结构定义（Drizzle ORM）。
 * 覆盖从「会话增量采集 -> 滚动摘要 -> 每日简报/草稿卡片 -> Wiki Git 提交 -> Agent 追踪 -> 系统配置」
 * 的全链路持久化模型。所有核心业务表均预留 user_id（v1 固定为 'local'），方便后续无缝扩展多用户。
 */
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * 1. 采集到的会话增量段表（Append-only + Inbox 持久化租约状态机）。
 * - 通过 (user_id, source, external_session_id, content_hash) 唯一索引保证重复上报幂等。
 * - inbox_status 维护 `pending -> leased -> done` 租约状态流转，配合 lease_token 与 leased_until
 *   防止定时调度与手动触发并发重入，并在异常宕机时靠重启清理或 TTL 过期自动恢复。
 * - raw_payload 为可空字段：蒸馏流水线处理完成后会主动清空正文，防止源码与内部细节长期滞留库中。
 */
export const rawSessionSegments = sqliteTable(
  'raw_session_segments',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    source: text('source').notNull(),
    externalSessionId: text('external_session_id').notNull(),
    seq: integer('seq').notNull(),
    contentHash: text('content_hash').notNull(),
    projectName: text('project_name'),
    capturedAt: text('captured_at').notNull(),
    rawPayload: text('raw_payload'),
    redactionMetaJson: text('redaction_meta_json').notNull(),
    inboxStatus: text('inbox_status').notNull().default('pending'),
    leaseToken: text('lease_token'),
    leasedUntil: text('leased_until'),
    distilledAt: text('distilled_at'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_raw_segments_dedup').on(
      table.userId,
      table.source,
      table.externalSessionId,
      table.contentHash,
    ),
    index('idx_raw_segments_watermark').on(
      table.userId,
      table.distilledAt,
      table.capturedAt,
    ),
    index('idx_raw_segments_inbox_lease').on(
      table.userId,
      table.inboxStatus,
      table.leasedUntil,
      table.capturedAt,
    ),
  ],
);

/**
 * 2. 跨批次会话滚动压缩上下文表。
 * 当同一个 Coding Agent 会话跨越 18:30 蒸馏时间点或跨天续聊时，
 * 保存上一轮提炼后的简短摘要，保证后续批次既连贯又不会重复产出旧卡片。
 */
export const sessionContexts = sqliteTable(
  'session_contexts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    source: text('source').notNull(),
    externalSessionId: text('external_session_id').notNull(),
    rollingSummary: text('rolling_summary').notNull(),
    lastSeq: integer('last_seq').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_session_contexts_session').on(
      table.userId,
      table.source,
      table.externalSessionId,
    ),
  ],
);

/**
 * 3. 每日简报表（按自然日 YYYY-MM-DD 聚合）。
 * notified_at 用于晚间 22:00 兜底推送去重；若已完成审阅当天又追加新卡片，会重开状态并清空 notified_at。
 */
export const dailyBriefings = sqliteTable(
  'daily_briefings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    briefingDate: text('briefing_date').notNull(),
    status: text('status').notNull(),
    overview: text('overview'),
    notifiedAt: text('notified_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_daily_briefings_date').on(table.userId, table.briefingDate),
  ],
);

/**
 * 4. 待审草稿卡片表。
 * 承载后台蒸馏输出的结构化沉淀草稿，支持人工在 Web/PWA 端编辑、补充 user_note、标记入库或丢弃。
 */
export const draftCards = sqliteTable('draft_cards', {
  id: text('id').primaryKey(),
  briefingId: text('briefing_id')
    .notNull()
    .references(() => dailyBriefings.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().default('local'),
  category: text('category').notNull(),
  title: text('title').notNull(),
  summary: text('summary').notNull(),
  contentMd: text('content_md').notNull(),
  tagsJson: text('tags_json').notNull(),
  sourceRefsJson: text('source_refs_json').notNull(),
  redactionWarningsJson: text('redaction_warnings_json').notNull(),
  userNote: text('user_note'),
  reviewStatus: text('review_status').notNull().default('pending'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * 5. Wiki Git 提交记录表。
 * 记录每次入库编译生成的 Git Commit Hash、关联卡片 ID 与变更文件清单；
 * 若执行过一键回滚，reverted_by_hash 会指向对应的 revert commit。
 */
export const wikiCommits = sqliteTable(
  'wiki_commits',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    briefingId: text('briefing_id').references(() => dailyBriefings.id, {
      onDelete: 'set null',
    }),
    commitHash: text('commit_hash').notNull(),
    summary: text('summary').notNull(),
    changedFilesJson: text('changed_files_json').notNull(),
    cardIdsJson: text('card_ids_json').notNull(),
    revertedByHash: text('reverted_by_hash'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [uniqueIndex('uq_wiki_commits_hash').on(table.commitHash)],
);

/**
 * 6. Agent 运行主表（distill 蒸馏流水线 / wiki_compile Wiki 编译循环）。
 */
export const agentRuns = sqliteTable('agent_runs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('local'),
  runType: text('run_type').notNull(),
  targetId: text('target_id'),
  status: text('status').notNull(),
  modelSummary: text('model_summary').notNull(),
  totalInputTokens: integer('total_input_tokens').notNull().default(0),
  totalOutputTokens: integer('total_output_tokens').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  errorMessage: text('error_message'),
  createdAt: text('created_at').notNull(),
  finishedAt: text('finished_at'),
});

/**
 * 7. Agent 单步执行与 Tool Call 追踪明细表。
 */
export const agentRunSteps = sqliteTable('agent_run_steps', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => agentRuns.id, { onDelete: 'cascade' }),
  stepIndex: integer('step_index').notNull(),
  stepName: text('step_name').notNull(),
  toolName: text('tool_name'),
  inputSummary: text('input_summary').notNull(),
  outputSummary: text('output_summary').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  status: text('status').notNull(),
  createdAt: text('created_at').notNull(),
});

/**
 * 8. 系统配置与采集器心跳状态键值表（以 user_id + key 为复合主键）。
 */
export const appSettings = sqliteTable(
  'app_settings',
  {
    userId: text('user_id').notNull().default('local'),
    key: text('key').notNull(),
    valueJson: text('value_json').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] })],
);

/**
 * 9. Phase 8：周期性 Wiki 反刍整理提案表（Human-in-the-Loop，不静默修改已审阅 Wiki）。
 */
export const dreamingProposals = sqliteTable(
  'dreaming_proposals',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    runId: text('run_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('pending'),
    title: text('title').notNull(),
    rationale: text('rationale').notNull(),
    targetPathsJson: text('target_paths_json').notNull(),
    primaryPath: text('primary_path'),
    suggestedAction: text('suggested_action').notNull(),
    draftCardJson: text('draft_card_json'),
    appliedCommitHash: text('applied_commit_hash'),
    createdCardId: text('created_card_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_dreaming_proposals_user_status').on(
      table.userId,
      table.status,
      table.createdAt,
    ),
  ],
);

/**
 * 10. Phase 9：AI 自进化偏好规则表（每条规则强制带证据卡片引用与 auto_learned 来源标识）。
 */
export const learnedPreferenceRules = sqliteTable(
  'learned_preference_rules',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    evolutionRunId: text('evolution_run_id'),
    origin: text('origin').notNull().default('auto_learned'),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    enabled: integer('enabled').notNull().default(1),
    confidence: text('confidence').notNull().default('medium'),
    rationale: text('rationale').notNull(),
    evidenceJson: text('evidence_json').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_learned_pref_rules_user').on(table.userId, table.enabled),
  ],
);

/**
 * 11. Phase 9：偏好自进化不可变版本账本表（记录每次采纳/启停/删除/回滚后的规则快照，支持一键回滚）。
 */
export const preferenceLedgerSnapshots = sqliteTable(
  'preference_ledger_snapshots',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().default('local'),
    version: integer('version').notNull(),
    action: text('action').notNull(),
    summary: text('summary').notNull(),
    rulesSnapshotJson: text('rules_snapshot_json').notNull(),
    rolledBackFromVersion: integer('rolled_back_from_version'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_pref_ledger_user_version').on(table.userId, table.version),
  ],
);
