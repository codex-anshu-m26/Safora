import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { getDatabaseConfig } from '../src/db/databaseConfig.js';
import { PostgresDatabase } from '../src/db/postgresAdapter.js';
import { POSTGRES_MIGRATIONS, POSTGRES_TABLE_ORDER } from '../src/db/postgresSchema.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';

test('Phase P7 Readiness: Syntax check on separate runtime entrypoints (server, worker, scheduler, migrate)', () => {
  for (const scriptPath of [
    'backend/src/server.js',
    'backend/src/worker.js',
    'backend/src/scheduler.js',
    'backend/scripts/migrate-sqlite-to-postgres.js',
  ]) {
    assert.equal(fs.existsSync(scriptPath), true, `Expected runtime script to exist: ${scriptPath}`);
    const check = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
    assert.equal(check.status, 0, `Syntax check failed for ${scriptPath}: ${check.stderr}`);
  }
});

test('Phase P7 Readiness: Schema migrations, FK integrity, retention pruning & separate worker/scheduler lifecycle (SQLite)', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const auth = new WorkspaceAuthService(db);

  try {
    // 1. All 15 canonical tables exist and integrity check passes
    const integrity = await db.checkIntegrity();
    assert.equal(integrity.ok, true);
    assert.equal(Object.keys(integrity.counts).length, POSTGRES_TABLE_ORDER.length);
    assert.equal(POSTGRES_MIGRATIONS.length >= 2, true);

    // 2. Worker and scheduler operate with distinct isolated roles and shut down cleanly
    const workerProc = new BackgroundJobWorker({ db, workerId: 'p7-worker-only' });
    const schedulerProc = new BackgroundJobWorker({ db, workerId: 'p7-scheduler-only' });

    await workerProc.start({ role: 'worker' });
    await schedulerProc.start({ role: 'scheduler' });

    const wHealth = await workerProc.getWorkerHealth();
    const sHealth = await schedulerProc.getWorkerHealth();
    assert.equal(wHealth.role, 'worker');
    assert.equal(wHealth.pollRunning, true);
    assert.equal(wHealth.schedulerRunning, false);

    assert.equal(sHealth.role, 'scheduler');
    assert.equal(sHealth.pollRunning, false);
    assert.equal(sHealth.schedulerRunning, true);

    await workerProc.stop(50);
    await schedulerProc.stop(50);

    const postStopHealth = await workerProc.getWorkerHealth();
    assert.ok(postStopHealth.workers.some((w) => w.worker_id === 'p7-worker-only' && w.status === 'stopped'));
    assert.ok(postStopHealth.workers.some((w) => w.worker_id === 'p7-scheduler-only' && w.status === 'stopped'));

    // 3. Retention pruning removes old events beyond retention_days while preserving active data
    const { workspace } = await auth.createWorkspace({ label: 'P7 Retention Test' });
    const oldDate = new Date(Date.now() - 40 * 86400 * 1000).toISOString();
    const freshDate = new Date().toISOString();
    await db.run(
      `INSERT INTO events (id, user_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
       VALUES ('evt-old', ?, 'manual', 'text', 'h-old', 'old', '{}', 'completed', ?)`,
      [workspace.id, oldDate]
    );
    await db.run(
      `INSERT INTO events (id, user_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
       VALUES ('evt-fresh', ?, 'manual', 'text', 'h-fresh', 'fresh', '{}', 'completed', ?)`,
      [workspace.id, freshDate]
    );
    const pruneRes = await auth.pruneExpiredData(workspace.id);
    assert.equal(pruneRes.prunedEvents, 1);
    const remaining = await db.all(`SELECT id FROM events WHERE user_id = ?`, [workspace.id]);
    assert.deepEqual(
      remaining.map((r) => r.id),
      ['evt-fresh']
    );

    // 4. Production database config default safety
    const prevAllowEmpty = process.env.SAFORA_ALLOW_EMPTY_PG;
    delete process.env.SAFORA_ALLOW_EMPTY_PG;
    try {
      const cfg = getDatabaseConfig();
      assert.equal(cfg.allowEmptyPg, false);
    } finally {
      if (prevAllowEmpty !== undefined) process.env.SAFORA_ALLOW_EMPTY_PG = prevAllowEmpty;
    }
  } finally {
    await db.close();
  }
});

test('Phase P7 Readiness Live Neon PostgreSQL: migrations, indexes, FK integrity & connection pool verification', async (t) => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  const pg = new PostgresDatabase({ connectionString: testDbUrl });
  try {
    const readiness = await pg.verifyMigrationReadiness();
    assert.equal(readiness.ready, true);
    assert.ok(readiness.appliedMigrations.includes('001_initial_safora_schema'));
    assert.ok(readiness.appliedMigrations.includes('002_scheduler_locks_and_indexes'));
    assert.ok(readiness.appliedMigrations.includes('003_device_sync_and_interactive_scans'));

    const integrity = await pg.checkIntegrity();
    assert.equal(integrity.ok, true);
    assert.equal(integrity.driver, 'postgres');
    assert.equal(Object.keys(integrity.counts).length, POSTGRES_TABLE_ORDER.length);

    const indexes = await pg.all(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
    );
    const idxNames = new Set(indexes.map((r) => r.indexname));
    assert.ok(idxNames.has('idx_jobs_status_next'));
    assert.ok(idxNames.has('idx_jobs_lease'));
    assert.ok(idxNames.has('idx_events_user_hash'));
    assert.ok(idxNames.has('idx_notif_deliveries_status'));
    assert.ok(idxNames.has('idx_device_pairings_workspace'));
    assert.ok(idxNames.has('idx_device_scans_unique'));
    assert.ok(idxNames.has('idx_interactive_scans_workspace'));
  } finally {
    await pg.close();
  }
});
