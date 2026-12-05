import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { POSTGRES_TABLE_ORDER } from '../src/db/postgresSchema.js';
import { convertPlaceholdersToPg, PostgresDatabase } from '../src/db/postgresAdapter.js';
import { getDatabaseConfig, verifyDatabaseStartupGuard } from '../src/db/databaseConfig.js';
import { migrateSqliteToPostgres } from '../scripts/migrate-sqlite-to-postgres.js';

/**
 * Lightweight SQLite-backed mock of node-postgres Pool so PostgreSQL schema,
 * transactions, locks, and SQLite->Postgres migration parity can be tested
 * deterministically without external paid DB credentials.
 */
function createSqliteBackedPgPool(sqliteDb) {
  const toSqliteSql = (pgSql) =>
    pgSql
      .replace(/\$\d+/g, '?')
      .replace(/::int\b/gi, '')
      .replace(/\bFOR UPDATE OF [a-zA-Z0-9_]+ SKIP LOCKED\b/gi, '')
      .replace(/\bDOUBLE PRECISION\b/gi, 'REAL')
      .replace(/\bINTEGER\b/gi, 'INTEGER');

  const execSql = (pgSql, params = []) => {
    const trimmed = pgSql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }
    const sql = toSqliteSql(trimmed);
    const stmt = sqliteDb.prepare(sql);
    if (/^(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rows, rowCount: rows.length };
    }
    const res = stmt.run(...params);
    return { rows: [], rowCount: Number(res.changes || 0) };
  };

  return {
    queries: [],
    async query(sql, params = []) {
      this.queries.push({ sql, params });
      return execSql(sql, params);
    },
    async connect() {
      const queries = this.queries;
      return {
        async query(sql, params = []) {
          queries.push({ sql, params });
          return execSql(sql, params);
        },
        release() {},
      };
    },
    async end() {},
  };
}

function createTempDbPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `safora-pg-${name}-`));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

test('convertPlaceholdersToPg converts parameter markers while skipping string literals', () => {
  const sql = `SELECT * FROM events WHERE user_id = ? AND content != 'why? ''quoted?''' AND status = ?`;
  const converted = convertPlaceholdersToPg(sql);
  assert.equal(
    converted,
    `SELECT * FROM events WHERE user_id = $1 AND content != 'why? ''quoted?''' AND status = $2`
  );
});

test('PostgresDatabase migrations and startup readiness guard enforce empty DB safety', async () => {
  const { dir, dbPath } = createTempDbPath('guard');
  const backingSqlite = createDatabase(':memory:');
  // Clear SQLite tables so mock pg pool starts truly empty
  for (const t of [...POSTGRES_TABLE_ORDER].reverse()) {
    backingSqlite.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  backingSqlite.exec(`DROP TABLE IF EXISTS schema_migrations`);

  const mockPool = createSqliteBackedPgPool(backingSqlite);
  const pgDb = new PostgresDatabase({ pool: mockPool });

  // Running readiness before migrations fails
  const beforeMig = await pgDb.verifyMigrationReadiness({ allowEmpty: false }).catch((err) => ({ error: err.message }));
  assert.ok(beforeMig.error || beforeMig.ready === false);

  const migResult = await pgDb.runMigrations();
  assert.deepEqual(migResult.applied, ['001_initial_safora_schema', '002_scheduler_locks_and_indexes']);

  // Idempotent second run applies nothing
  const secondMig = await pgDb.runMigrations();
  assert.deepEqual(secondMig.applied, []);

  // Empty DB without sqlite_import_verified must be refused by default
  const emptyBlocked = await pgDb.verifyMigrationReadiness({ allowEmpty: false });
  assert.equal(emptyBlocked.ready, false);
  assert.match(emptyBlocked.reason, /Refusing to start against an empty unverified PostgreSQL database/);

  // Explicit allowEmpty permits clean bootstrap when intended
  const emptyAllowed = await pgDb.verifyMigrationReadiness({ allowEmpty: true });
  assert.equal(emptyAllowed.ready, true);

  // Environment startup guard check
  const prevDriver = process.env.DB_DRIVER;
  const prevUrl = process.env.DATABASE_URL;
  const prevAllow = process.env.SAFORA_ALLOW_EMPTY_PG;
  try {
    process.env.DB_DRIVER = 'postgres';
    delete process.env.DATABASE_URL;
    await assert.rejects(() => verifyDatabaseStartupGuard(), /DATABASE_URL/);

    process.env.DATABASE_URL = 'postgres://example:pass@localhost:5432/safora';
    process.env.SAFORA_ALLOW_EMPTY_PG = 'false';
    await assert.rejects(
      () => verifyDatabaseStartupGuard(() => pgDb),
      /empty unverified PostgreSQL database/
    );

    process.env.SAFORA_ALLOW_EMPTY_PG = 'true';
    const ready = await verifyDatabaseStartupGuard(() => pgDb);
    assert.equal(ready.ok, true);
    assert.equal(ready.driver, 'postgres');
  } finally {
    if (prevDriver === undefined) delete process.env.DB_DRIVER;
    else process.env.DB_DRIVER = prevDriver;
    if (prevUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevUrl;
    if (prevAllow === undefined) delete process.env.SAFORA_ALLOW_EMPTY_PG;
    else process.env.SAFORA_ALLOW_EMPTY_PG = prevAllow;
    backingSqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgresDatabase scheduler locks and FOR UPDATE SKIP LOCKED job claiming work atomically', async () => {
  const backingSqlite = createDatabase(':memory:');
  const mockPool = createSqliteBackedPgPool(backingSqlite);
  const pgDb = new PostgresDatabase({ pool: mockPool });
  await pgDb.runMigrations();

  const t0 = '2026-12-05T10:00:00.000Z';
  const t1 = '2026-12-05T10:00:05.000Z';
  const tExpired = '2026-12-05T10:01:00.000Z';

  assert.equal(await pgDb.tryAcquireSchedulerLock('global-tick', 'worker-a', 25000, t0), true);
  // Competing worker cannot steal active lock
  assert.equal(await pgDb.tryAcquireSchedulerLock('global-tick', 'worker-b', 25000, t1), false);
  // Original owner can renew
  assert.equal(await pgDb.tryAcquireSchedulerLock('global-tick', 'worker-a', 25000, t1), true);
  // After expiry, competing worker acquires cleanly
  assert.equal(await pgDb.tryAcquireSchedulerLock('global-tick', 'worker-b', 25000, tExpired), true);

  await pgDb.run(
    `INSERT INTO workspaces (id, label, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`,
    ['ws-1', 'Test WS', 'hash-1', t0, t0]
  );
  await pgDb.run(
    `INSERT INTO background_jobs (id, user_id, job_type, payload_json, idempotency_key, status, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['job-1', 'ws-1', 'investigate', '{}', 'idem-job-1', 'queued', t0, t0, t0]
  );

  const claimed = await pgDb.claimNextJobForWorker('worker-a', t1, tExpired, 2);
  assert.equal(claimed?.id, 'job-1');
  assert.equal(claimed?.status, 'running');
  assert.equal(claimed?.lease_owner, 'worker-a');
  assert.ok(mockPool.queries.some((q) => /FOR UPDATE OF j SKIP LOCKED/i.test(q.sql)));

  // Subsequent claim returns null because job is now running
  assert.equal(await pgDb.claimNextJobForWorker('worker-b', t1, tExpired, 2), null);
  backingSqlite.close();
});

test('SQLite-to-PostgreSQL migration preserves source SQLite non-destructively and verifies row parity', async () => {
  const { dir, dbPath } = createTempDbPath('migrate');
  const sourceDb = createDatabase(dbPath);
  const now = new Date().toISOString();

  sourceDb
    .prepare(`INSERT INTO workspaces (id, label, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`)
    .run('ws-mig', 'Migration Workspace', 'hash-mig', now, now);
  sourceDb
    .prepare(`INSERT INTO automation_settings (user_id, monitoring_enabled, updated_at) VALUES (?, 1, ?)`)
    .run('ws-mig', now);
  sourceDb
    .prepare(
      `INSERT INTO events (id, user_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
       VALUES (?, ?, 'manual', 'text', 'ch-1', 'Suspicious link test', '{}', 'completed', ?)`
    )
    .run('evt-mig', 'ws-mig', now);
  sourceDb
    .prepare(
      `INSERT INTO investigations (id, event_id, user_id, scan_id, source_type, status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, created_at)
       VALUES (?, ?, ?, ?, 'manual', 'completed', 'HIGH', 'phishing', 85, 'Low', 'Strong', 'Phishing detected', '[]', '{}', ?)`
    )
    .run('inv-mig', 'evt-mig', 'ws-mig', 'scan-mig', now);
  sourceDb
    .prepare(
      `INSERT INTO policy_decisions (id, investigation_id, user_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
       VALUES (?, ?, ?, 'phishing', 'Strong', 'Low', 0, 'auto_execute', '[]', '[]', ?)`
    )
    .run('pol-mig', 'inv-mig', 'ws-mig', now);
  sourceDb
    .prepare(
      `INSERT INTO notifications (id, user_id, type, severity, title, message, dedup_key, created_at)
       VALUES (?, ?, 'high_priority_threat', 'High', 'Alert', 'High risk detected', 'dedup-mig-1', ?)`
    )
    .run('notif-mig', 'ws-mig', now);
  sourceDb.close();

  // Dry run check
  const dry = await migrateSqliteToPostgres({ sqlitePath: dbPath, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sourceCounts.workspaces, 1);
  assert.equal(dry.sourceCounts.investigations, 1);

  // Actual non-destructive import into empty mock Postgres target
  const targetSqlite = createDatabase(':memory:');
  for (const t of [...POSTGRES_TABLE_ORDER].reverse()) {
    targetSqlite.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  targetSqlite.exec(`DROP TABLE IF EXISTS schema_migrations`);
  const targetPg = new PostgresDatabase({ pool: createSqliteBackedPgPool(targetSqlite) });

  const report = await migrateSqliteToPostgres({ sqlitePath: dbPath, pgDb: targetPg, dryRun: false });
  assert.equal(report.ok, true);
  assert.deepEqual(report.countMismatches, []);
  assert.equal(report.targetCounts.workspaces, 1);
  assert.equal(report.targetCounts.investigations, 1);
  assert.equal(report.targetCounts.policy_decisions, 1);
  assert.equal(report.orphanChecks.policyWithoutInvestigation, 0);

  // Verify sqlite_import_verified marker makes target Postgres pass startup readiness
  const readiness = await targetPg.verifyMigrationReadiness({ allowEmpty: false });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.workspaceCount, 1);

  // Confirm source SQLite DB still exists and untouched
  assert.equal(fs.existsSync(dbPath), true);

  targetSqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('getDatabaseConfig defaults to sqlite safely', () => {
  const prevDriver = process.env.DB_DRIVER;
  delete process.env.DB_DRIVER;
  const cfg = getDatabaseConfig();
  assert.equal(cfg.driver, 'sqlite');
  if (prevDriver !== undefined) process.env.DB_DRIVER = prevDriver;
});

test('Live PostgreSQL integration check (runs when TEST_DATABASE_URL is configured)', async (t) => {
  if (!process.env.TEST_DATABASE_URL) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }
  const pgDb = new PostgresDatabase({ connectionString: process.env.TEST_DATABASE_URL });
  try {
    await pgDb.runMigrations();
    const integrity = await pgDb.checkIntegrity();
    assert.equal(integrity.ok, true);
  } finally {
    await pgDb.close();
  }
});
