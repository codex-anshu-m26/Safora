import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { PostgresDatabase } from '../src/db/postgresAdapter.js';
import {
  closeRuntimeDatabase,
  getDatabaseConfig,
  getRuntimeDatabase,
  verifyDatabaseStartupGuard,
} from '../src/db/databaseConfig.js';
import { closeDefaultDb, defaultDb, getDefaultDb } from '../src/db/database.js';
import { createApp } from '../src/app.js';

const execFileAsync = promisify(execFile);

function withEnv(vars, fn) {
  const snapshot = {};
  for (const [k, v] of Object.entries(vars)) {
    snapshot[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, prev] of Object.entries(snapshot)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    });
}

test('SqliteDatabase implements full async adapter contract matching PostgresDatabase', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-sqlite-contract-'));
  const dbPath = path.join(dir, 'contract.db');
  const db = new SqliteDatabase({ dbPath });

  try {
    assert.equal(db.driver, 'sqlite');
    // Lazy open: file should not exist before first operation
    assert.equal(fs.existsSync(dbPath), false);

    const mig = await db.runMigrations();
    assert.deepEqual(mig.applied, ['sqlite_schema_ready']);
    assert.equal(fs.existsSync(dbPath), true);

    const now = '2026-12-05T12:00:00.000Z';
    const insertRes = await db.run(
      `INSERT INTO workspaces (id, label, token_hash, retention_days, created_at, last_seen_at)
       VALUES (?, ?, ?, 30, ?, ?)`,
      ['ws-c1', 'Contract Workspace', 'hash-c1', now, now]
    );
    assert.equal(insertRes.changes, 1);

    const row = await db.get(`SELECT * FROM workspaces WHERE id = ?`, ['ws-c1']);
    assert.equal(row?.label, 'Contract Workspace');
    assert.equal(await db.get(`SELECT * FROM workspaces WHERE id = ?`, ['missing']), null);

    const allRows = await db.all(`SELECT id FROM workspaces ORDER BY id`);
    assert.equal(allRows.length, 1);

    // Transaction rollback leaves no partial writes
    await assert.rejects(
      () =>
        db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO workspaces (id, label, token_hash, retention_days, created_at, last_seen_at)
             VALUES (?, ?, ?, 30, ?, ?)`,
            ['ws-rollback', 'Should Rollback', 'hash-rb', now, now]
          );
          throw new Error('intentional rollback');
        }),
      /intentional rollback/
    );
    assert.equal(await db.get(`SELECT id FROM workspaces WHERE id = ?`, ['ws-rollback']), null);

    // Scheduler lock acquisition & expiry takeover
    const t0 = '2026-12-05T12:00:00.000Z';
    const t1 = '2026-12-05T12:00:05.000Z';
    const tExpired = '2026-12-05T12:01:00.000Z';
    assert.equal(await db.tryAcquireSchedulerLock('sched-c1', 'owner-a', 25000, t0), true);
    assert.equal(await db.tryAcquireSchedulerLock('sched-c1', 'owner-b', 25000, t1), false);
    assert.equal(await db.tryAcquireSchedulerLock('sched-c1', 'owner-a', 25000, t1), true);
    assert.equal(await db.tryAcquireSchedulerLock('sched-c1', 'owner-b', 25000, tExpired), true);

    // Atomic worker job claim respects maxConcurrentPerUser
    await db.run(
      `INSERT INTO background_jobs (id, user_id, job_type, payload_json, idempotency_key, status, next_run_at, created_at, updated_at)
       VALUES (?, ?, 'investigate', '{}', ?, 'queued', ?, ?, ?)`,
      ['job-c1', 'ws-c1', 'idem-c1', t0, t0, t0]
    );
    await db.run(
      `INSERT INTO background_jobs (id, user_id, job_type, payload_json, idempotency_key, status, next_run_at, created_at, updated_at)
       VALUES (?, ?, 'investigate', '{}', ?, 'queued', ?, ?, ?)`,
      ['job-c2', 'ws-c1', 'idem-c2', t0, t0, t0]
    );

    const claimed1 = await db.claimNextJobForWorker('worker-1', t1, tExpired, 1);
    assert.equal(claimed1?.id, 'job-c1');
    assert.equal(claimed1?.status, 'running');
    assert.equal(claimed1?.lease_owner, 'worker-1');

    // Second job blocked by maxConcurrentPerUser=1
    const claimed2 = await db.claimNextJobForWorker('worker-2', t1, tExpired, 1);
    assert.equal(claimed2, null);

    // Integrity check & readiness check
    const readiness = await db.verifyMigrationReadiness();
    assert.equal(readiness.ready, true);
    assert.equal(readiness.workspaceCount, 1);

    const integrity = await db.checkIntegrity();
    assert.equal(integrity.ok, true);
    assert.equal(integrity.driver, 'sqlite');
    assert.equal(integrity.counts.workspaces, 1);
    assert.equal(integrity.counts.background_jobs, 2);

    // Graceful idempotent close rejects post-close access cleanly
    await db.close();
    await db.close();
    await assert.rejects(() => db.get('SELECT 1'), /closed/);
  } finally {
    await db.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getRuntimeDatabase selects driver by DB_DRIVER and shuts down cleanly without touching safora.db in postgres mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-driver-sel-'));
  const untouchedSqlitePath = path.join(dir, 'must-not-be-created.db');

  try {
    await closeRuntimeDatabase();
    closeDefaultDb();

    // 1. Default / sqlite driver returns SqliteDatabase lazily
    await withEnv(
      {
        DB_DRIVER: 'sqlite',
        SAFORA_DB_PATH: untouchedSqlitePath,
        DATABASE_URL: null,
      },
      async () => {
        assert.equal(getDatabaseConfig().driver, 'sqlite');
        const rt = getRuntimeDatabase({ fresh: true });
        assert.equal(rt.driver, 'sqlite');
        assert.ok(rt instanceof SqliteDatabase);
        // Lazy adapter hasn't created file until first query
        assert.equal(fs.existsSync(untouchedSqlitePath), false);
        await rt.close();
      }
    );

    // 2. Postgres driver selects PostgresDatabase, refuses defaultDb, and NEVER opens SQLite
    await withEnv(
      {
        DB_DRIVER: 'postgres',
        SAFORA_DB_PATH: untouchedSqlitePath,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/safora_test',
      },
      async () => {
        assert.equal(getDatabaseConfig().driver, 'postgres');
        const rt = getRuntimeDatabase();
        assert.equal(rt.driver, 'postgres');
        assert.ok(rt instanceof PostgresDatabase);

        // Accessing defaultDb in postgres mode fails explicitly without creating SQLite file
        assert.throws(() => getDefaultDb(), /SQLite defaultDb is disabled when DB_DRIVER=postgres/);
        assert.throws(() => defaultDb.prepare('SELECT 1'), /SQLite defaultDb is disabled/);
        assert.equal(fs.existsSync(untouchedSqlitePath), false);

        // Singleton pool closes cleanly
        await closeRuntimeDatabase();
        await rt.close();
      }
    );

    // 3. Separate fresh Node child process importing app/worker/gemini under DB_DRIVER=postgres
    // confirms module graph evaluation NEVER creates untouchedSqlitePath
    const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const appUrl = pathToFileURL(path.join(backendDir, 'src', 'app.js')).href;
    const workerUrl = pathToFileURL(path.join(backendDir, 'src', 'services', 'jobWorker.js')).href;
    const geminiUrl = pathToFileURL(path.join(backendDir, 'src', 'services', 'geminiService.js')).href;
    const dbCfgUrl = pathToFileURL(path.join(backendDir, 'src', 'db', 'databaseConfig.js')).href;
    const probeScript = `
      import fs from 'node:fs';
      import ${JSON.stringify(appUrl)};
      import ${JSON.stringify(workerUrl)};
      import ${JSON.stringify(geminiUrl)};
      import { getRuntimeDatabase, closeRuntimeDatabase } from ${JSON.stringify(dbCfgUrl)};
      const db = getRuntimeDatabase();
      if (db.driver !== 'postgres') throw new Error('Expected postgres driver');
      await closeRuntimeDatabase();
      if (fs.existsSync(process.env.SAFORA_DB_PATH)) {
        throw new Error('SQLite file was unexpectedly created in postgres mode');
      }
      console.log(JSON.stringify({ ok: true, driver: db.driver, sqliteExists: false }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', probeScript],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          DB_DRIVER: 'postgres',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/safora_test',
          SAFORA_DB_PATH: untouchedSqlitePath,
        },
      }
    );
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.driver, 'postgres');
    assert.equal(parsed.sqliteExists, false);
    assert.equal(fs.existsSync(untouchedSqlitePath), false);
  } finally {
    await closeRuntimeDatabase().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp injects runtimeDb and serves /api/health and /api/worker/health cleanly in postgres mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-app-pg-'));
  const untouchedSqlitePath = path.join(dir, 'no-sqlite.db');

  try {
    await withEnv(
      {
        DB_DRIVER: 'postgres',
        SAFORA_DB_PATH: untouchedSqlitePath,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/safora_test',
      },
      async () => {
        const fakePgDb = {
          driver: 'postgres',
          async checkIntegrity() {
            return {
              ok: true,
              driver: 'postgres',
              counts: { workspaces: 6 },
              checkedAt: '2026-12-05T00:00:00.000Z',
            };
          },
          async close() {},
        };

        const app = createApp({ db: fakePgDb });
        assert.equal(app.locals.db, fakePgDb);

        const invokeGet = (routePath) =>
          new Promise((resolve, reject) => {
            const req = {
              method: 'GET',
              url: routePath,
              originalUrl: routePath,
              headers: {},
              query: {},
              params: {},
              ip: '127.0.0.1',
              get() {
                return undefined;
              },
              on() {
                return this;
              },
            };
            const res = {
              statusCode: 200,
              headers: {},
              setHeader(k, v) {
                this.headers[k] = v;
              },
              getHeader(k) {
                return this.headers[k];
              },
              removeHeader() {},
              status(code) {
                this.statusCode = code;
                return this;
              },
              json(payload) {
                resolve({ status: this.statusCode, body: payload });
                return this;
              },
              end() {
                resolve({ status: this.statusCode, body: null });
              },
            };
            app(req, res, (err) => (err ? reject(err) : resolve({ status: 404, body: null })));
          });

        const health = await invokeGet('/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.databaseDriver, 'postgres');

        const workerHealth = await invokeGet('/api/worker/health');
        assert.equal(workerHealth.status, 200);
        assert.equal(workerHealth.body.integrity.ok, true);
        assert.equal(workerHealth.body.integrity.driver, 'postgres');
        assert.equal(fs.existsSync(untouchedSqlitePath), false);
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Live PostgreSQL P0 adapter contract against TEST_DATABASE_URL preserves existing rows', async (t) => {
  if (!process.env.TEST_DATABASE_URL) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  let db = null;
  await withEnv(
    {
      DB_DRIVER: 'postgres',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      SAFORA_ALLOW_EMPTY_PG: 'false',
    },
    async () => {
      db = getRuntimeDatabase({ fresh: true });
      assert.equal(db.driver, 'postgres');

      const guard = await verifyDatabaseStartupGuard(db);
      assert.equal(guard.ok, true);
      assert.equal(guard.driver, 'postgres');

      const wsCount = await db.get('SELECT COUNT(*)::int AS cnt FROM workspaces');
      assert.ok(Number(wsCount?.cnt || 0) >= 0);

      const wsRows = await db.all('SELECT id FROM workspaces LIMIT 10');
      assert.ok(Array.isArray(wsRows));

      // Verify transaction rollback leaves zero probe rows
      const probeLock = `p0-rollback-${Date.now()}`;
      await assert.rejects(
        () =>
          db.withTransaction(async (tx) => {
            await tx.run(
              `INSERT INTO scheduler_locks (lock_name, owner_id, acquired_at, expires_at) VALUES (?, ?, ?, ?)`,
              [probeLock, 'probe', '2026-12-05T00:00:00.000Z', '2026-12-05T00:01:00.000Z']
            );
            throw new Error('force_pg_rollback');
          }),
        /force_pg_rollback/
      );
      const afterRb = await db.get(`SELECT lock_name FROM scheduler_locks WHERE lock_name = ?`, [probeLock]);
      assert.equal(afterRb, null);

      // Verify lock contract using isolated temporary lock key and clean removal
      const lockKey = `p0-contract-lock-${Date.now()}`;
      try {
        assert.equal(await db.tryAcquireSchedulerLock(lockKey, 'owner-1', 25000), true);
        assert.equal(await db.tryAcquireSchedulerLock(lockKey, 'owner-2', 25000), false);
      } finally {
        await db.run(`DELETE FROM scheduler_locks WHERE lock_name = ?`, [lockKey]);
      }

      const integrity = await db.checkIntegrity();
      assert.equal(integrity.ok, true);
      assert.equal(integrity.driver, 'postgres');

      await db.close();
      await db.close();
    }
  );
});
