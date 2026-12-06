/**
 * SQLite 数据库连接与幂等建表引导模块。
 * v1 采用零外部依赖的 better-sqlite3 + Drizzle ORM，启动时自动开启 WAL 模式与外键约束，
 * 并通过 CREATE TABLE IF NOT EXISTS 幂等初始化全部 8 张业务表，做到本机开箱即用。
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

/** 封装后的数据库句柄，包含 Drizzle 实例、底层 SQLite 连接和关闭方法 */
export interface DatabaseHandle {
  db: BetterSQLite3Database<typeof schema>;
  sqlite: Database.Database;
  close: () => void;
}

/** 幂等建表与索引 DDL 语句：确保无论是首次启动还是测试临时库都能直接就绪 */
const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS raw_session_segments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  project_name TEXT,
  captured_at TEXT NOT NULL,
  raw_payload TEXT,
  redaction_meta_json TEXT NOT NULL,
  distilled_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_raw_segments_dedup
  ON raw_session_segments (user_id, source, external_session_id, content_hash);

CREATE INDEX IF NOT EXISTS idx_raw_segments_watermark
  ON raw_session_segments (user_id, distilled_at, captured_at);

CREATE TABLE IF NOT EXISTS session_contexts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  rolling_summary TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_session_contexts_session
  ON session_contexts (user_id, source, external_session_id);

CREATE TABLE IF NOT EXISTS daily_briefings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  briefing_date TEXT NOT NULL,
  status TEXT NOT NULL,
  overview TEXT,
  notified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_briefings_date
  ON daily_briefings (user_id, briefing_date);

CREATE TABLE IF NOT EXISTS draft_cards (
  id TEXT PRIMARY KEY,
  briefing_id TEXT NOT NULL REFERENCES daily_briefings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL DEFAULT 'local',
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_md TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  redaction_warnings_json TEXT NOT NULL,
  user_note TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wiki_commits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  briefing_id TEXT REFERENCES daily_briefings(id) ON DELETE SET NULL,
  commit_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  changed_files_json TEXT NOT NULL,
  card_ids_json TEXT NOT NULL,
  reverted_by_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wiki_commits_hash
  ON wiki_commits (commit_hash);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  run_type TEXT NOT NULL,
  target_id TEXT,
  status TEXT NOT NULL,
  model_summary TEXT NOT NULL,
  total_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  step_name TEXT NOT NULL,
  tool_name TEXT,
  input_summary TEXT NOT NULL,
  output_summary TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  user_id TEXT NOT NULL DEFAULT 'local',
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
`;

/**
 * 打开或创建 SQLite 数据库并完成表结构初始化。
 */
export function createDatabase(dbPath: string): DatabaseHandle {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const sqlite = new Database(dbPath);
  // WAL 模式允许读写并发，外键约束保证卡片/步骤/提交记录的引用完整性
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(BOOTSTRAP_SQL);

  const db = drizzle(sqlite, { schema });

  return {
    db,
    sqlite,
    close: () => {
      sqlite.close();
    },
  };
}
