import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.resolve(__dirname, '../../data/safora.db');

export function createDatabase(dbPath = process.env.SAFORA_DB_PATH || DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      retention_days INTEGER NOT NULL DEFAULT 30,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_settings (
      user_id TEXT PRIMARY KEY,
      monitoring_enabled INTEGER NOT NULL DEFAULT 0,
      schedule_interval_sec INTEGER NOT NULL DEFAULT 300,
      risk_threshold TEXT NOT NULL DEFAULT 'medium',
      auto_execute_low_risk INTEGER NOT NULL DEFAULT 1,
      require_approval_sensitive INTEGER NOT NULL DEFAULT 1,
      notify_high_priority INTEGER NOT NULL DEFAULT 1,
      notify_completion INTEGER NOT NULL DEFAULT 1,
      notify_approval INTEGER NOT NULL DEFAULT 1,
      notify_integration_disconnect INTEGER NOT NULL DEFAULT 1,
      notify_job_failure INTEGER NOT NULL DEFAULT 1,
      email_notifications_enabled INTEGER NOT NULL DEFAULT 0,
      last_successful_run_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS connected_sources (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      permissions_json TEXT NOT NULL,
      config_json TEXT NOT NULL,
      webhook_secret_hash TEXT,
      last_event_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sources_user ON connected_sources(user_id, status);

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_id TEXT,
      source_type TEXT NOT NULL,
      event_type TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      redacted_preview TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ingested',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_events_user_hash ON events(user_id, content_hash, created_at);

    CREATE TABLE IF NOT EXISTS background_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_id TEXT,
      scan_id TEXT,
      job_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_run_at TEXT NOT NULL,
      last_error TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status_next ON background_jobs(status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_user ON background_jobs(user_id, created_at);

    CREATE TABLE IF NOT EXISTS investigations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_id TEXT,
      scan_id TEXT,
      source_type TEXT NOT NULL,
      status TEXT NOT NULL,
      threat_status TEXT NOT NULL DEFAULT 'open',
      concern_level TEXT NOT NULL,
      risk_classification TEXT NOT NULL,
      confidence_score INTEGER NOT NULL,
      false_positive_probability TEXT NOT NULL,
      evidence_quality TEXT NOT NULL,
      summary TEXT NOT NULL,
      findings_json TEXT NOT NULL,
      report_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_investigations_user ON investigations(user_id, created_at);

    CREATE TABLE IF NOT EXISTS policy_decisions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      investigation_id TEXT NOT NULL,
      risk_classification TEXT NOT NULL,
      evidence_quality TEXT NOT NULL,
      false_positive_probability TEXT NOT NULL,
      requires_approval INTEGER NOT NULL,
      decision TEXT NOT NULL,
      evaluated_rules_json TEXT NOT NULL,
      proposed_actions_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (investigation_id) REFERENCES investigations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_policy_user ON policy_decisions(user_id, created_at);

    CREATE TABLE IF NOT EXISTS action_executions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      investigation_id TEXT NOT NULL,
      policy_decision_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      status TEXT NOT NULL,
      authorization_status TEXT NOT NULL,
      reversibility TEXT NOT NULL,
      executed_by TEXT NOT NULL,
      details_json TEXT NOT NULL,
      result_json TEXT,
      created_at TEXT NOT NULL,
      executed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (investigation_id) REFERENCES investigations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_actions_user ON action_executions(user_id, created_at);

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      action_execution_id TEXT NOT NULL,
      investigation_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      risk_classification TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (action_execution_id) REFERENCES action_executions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_user ON approvals(user_id, status, created_at);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      related_id TEXT,
      read INTEGER NOT NULL DEFAULT 0,
      email_status TEXT NOT NULL DEFAULT 'not_configured',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedup ON notifications(user_id, dedup_key);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at);

    CREATE TABLE IF NOT EXISTS worker_heartbeats (
      worker_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL,
      active_jobs_count INTEGER NOT NULL DEFAULT 0,
      processed_total INTEGER NOT NULL DEFAULT 0,
      failed_total INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      last_error TEXT,
      provider_response TEXT,
      next_retry_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      FOREIGN KEY (user_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_notif_deliveries_status ON notification_deliveries(status, next_retry_at);

    CREATE TABLE IF NOT EXISTS provider_health (
      provider TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      circuit_state TEXT NOT NULL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      rate_limit_events INTEGER NOT NULL DEFAULT 0,
      quota_exhausted_events INTEGER NOT NULL DEFAULT 0,
      network_errors INTEGER NOT NULL DEFAULT 0,
      last_rate_limit_at TEXT,
      opened_at TEXT,
      next_retry_at TEXT,
      last_success_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduler_locks (
      lock_name TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS device_pairings (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      device_label TEXT NOT NULL,
      companion_label TEXT,
      companion_connected INTEGER NOT NULL DEFAULT 0,
      claim_code_hash TEXT,
      claim_expires_at TEXT,
      claim_attempts INTEGER NOT NULL DEFAULT 0,
      paired_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_device_pairings_workspace ON device_pairings(workspace_id, paired_at);
    CREATE INDEX IF NOT EXISTS idx_device_pairings_status ON device_pairings(companion_connected, claim_expires_at);

    CREATE TABLE IF NOT EXISTS device_tokens (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      workspace_id TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      token_role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      last_used_at TEXT,
      FOREIGN KEY (device_id) REFERENCES device_pairings(id) ON DELETE CASCADE,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_device_tokens_device ON device_tokens(device_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_device_tokens_workspace ON device_tokens(workspace_id, revoked_at);

    CREATE TABLE IF NOT EXISTS device_synced_scans (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      workspace_id TEXT,
      scan_id TEXT NOT NULL,
      source TEXT NOT NULL,
      source_app TEXT,
      status TEXT NOT NULL,
      execution_mode TEXT NOT NULL,
      concern_level TEXT NOT NULL,
      incomplete_assessment INTEGER NOT NULL DEFAULT 0,
      message_length INTEGER NOT NULL DEFAULT 0,
      agent_statuses_json TEXT NOT NULL,
      tool_count INTEGER NOT NULL DEFAULT 0,
      review_rounds_count INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      final_report_json TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      saved_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES device_pairings(id) ON DELETE CASCADE,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_scans_unique ON device_synced_scans(device_id, scan_id);
    CREATE INDEX IF NOT EXISTS idx_device_scans_list ON device_synced_scans(device_id, saved_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_device_scans_workspace ON device_synced_scans(workspace_id, saved_at);

    CREATE TABLE IF NOT EXISTS interactive_scans (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      device_id TEXT,
      access_token_hash TEXT NOT NULL,
      owner_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      mode TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'web',
      source_app TEXT,
      model_used TEXT,
      message_length INTEGER NOT NULL DEFAULT 0,
      message_preview TEXT NOT NULL DEFAULT '',
      plan_json TEXT NOT NULL,
      agents_json TEXT NOT NULL,
      tool_traces_json TEXT NOT NULL,
      handoffs_json TEXT NOT NULL,
      review_rounds_json TEXT NOT NULL,
      current_round INTEGER NOT NULL DEFAULT 0,
      max_rounds INTEGER NOT NULL DEFAULT 2,
      partial_result INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      final_report_json TEXT,
      recoverable_provider_failure INTEGER NOT NULL DEFAULT 0,
      provider_error_code TEXT,
      retry_after_ms INTEGER NOT NULL DEFAULT 0,
      checkpoint_state_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      expires_at TEXT,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES device_pairings(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_interactive_scans_workspace ON interactive_scans(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_interactive_scans_device ON interactive_scans(device_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_interactive_scans_expires ON interactive_scans(status, completed_at, expires_at);
  `);

  // Non-destructive additive column migrations for existing SAFORA databases
  const ensureColumn = (table, column, definition) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };

  ensureColumn('background_jobs', 'lease_owner', 'TEXT');
  ensureColumn('background_jobs', 'lease_expires_at', 'TEXT');
  ensureColumn('background_jobs', 'timeout_ms', 'INTEGER NOT NULL DEFAULT 45000');
  ensureColumn('background_jobs', 'checkpoint_json', 'TEXT');

  ensureColumn('connected_sources', 'last_success_at', 'TEXT');
  ensureColumn('connected_sources', 'next_scheduled_at', 'TEXT');
  ensureColumn('connected_sources', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('connected_sources', 'last_error', 'TEXT');
  ensureColumn('connected_sources', 'schedule_interval_sec', 'INTEGER NOT NULL DEFAULT 300');

  ensureColumn('investigations', 'pre_filtered', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('investigations', 'agent_summary_json', 'TEXT');

  return db;
}

let _defaultDb = null;

export function getDefaultDb() {
  const driver = (process.env.DB_DRIVER || 'sqlite').trim().toLowerCase();
  if (driver === 'postgres') {
    throw new Error('SQLite defaultDb is disabled when DB_DRIVER=postgres.');
  }
  if (!_defaultDb) {
    _defaultDb = createDatabase();
  }
  return _defaultDb;
}

export function closeDefaultDb() {
  if (_defaultDb) {
    _defaultDb.close();
    _defaultDb = null;
  }
}

// Lazy proxy preserves synchronous SQLite callers while preventing DB_DRIVER=postgres from opening safora.db on import
export const defaultDb = new Proxy(
  {},
  {
    get(_target, prop) {
      const db = getDefaultDb();
      const val = db[prop];
      return typeof val === 'function' ? val.bind(db) : val;
    },
  }
);
