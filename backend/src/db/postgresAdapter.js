import pg from 'pg';
import { POSTGRES_MIGRATIONS, POSTGRES_TABLE_ORDER } from './postgresSchema.js';

const { Pool } = pg;

export function convertPlaceholdersToPg(sql) {
  let out = '';
  let idx = 1;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      continue;
    }
    if (ch === '?' && !inSingleQuote) {
      out += `$${idx++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export class PostgresDatabase {
  constructor({ connectionString = process.env.DATABASE_URL, pool = null } = {}) {
    this.driver = 'postgres';
    this._closed = false;
    if (pool) {
      this.pool = pool;
    } else {
      if (!connectionString) {
        throw new Error('DATABASE_URL is required for PostgresDatabase.');
      }
      const needsSsl =
        process.env.PGSSLMODE !== 'disable' &&
        !/localhost|127\.0\.0\.1/i.test(connectionString);
      this.pool = new Pool({
        connectionString,
        max: Number(process.env.PG_POOL_MAX || 10),
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 20000),
        ...(needsSsl ? { ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}),
      });
    }
    if (typeof this.pool?.on === 'function') {
      this.pool.on('error', (err) => {
        console.warn(
          '[SAFORA][pg-pool] Idle database client error:',
          err?.message || 'connection recycled'
        );
      });
    }
  }

  async query(sql, params = []) {
    const pgSql = convertPlaceholdersToPg(sql);
    return this.pool.query(pgSql, params);
  }

  async get(sql, params = []) {
    const res = await this.query(sql, params);
    return res.rows?.[0] || null;
  }

  async all(sql, params = []) {
    const res = await this.query(sql, params);
    return res.rows || [];
  }

  async run(sql, params = []) {
    const res = await this.query(sql, params);
    return { changes: Number(res.rowCount || 0) };
  }

  async withTransaction(fn) {
    const client = await this.pool.connect();
    const tx = {
      query: (sql, params = []) => client.query(convertPlaceholdersToPg(sql), params),
      get: async (sql, params = []) => {
        const res = await client.query(convertPlaceholdersToPg(sql), params);
        return res.rows?.[0] || null;
      },
      all: async (sql, params = []) => {
        const res = await client.query(convertPlaceholdersToPg(sql), params);
        return res.rows || [];
      },
      run: async (sql, params = []) => {
        const res = await client.query(convertPlaceholdersToPg(sql), params);
        return { changes: Number(res.rowCount || 0) };
      },
    };
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async runMigrations() {
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        metadata_json TEXT
      )`
    );

    const applied = [];
    for (const migration of POSTGRES_MIGRATIONS) {
      const existing = await this.get(`SELECT id FROM schema_migrations WHERE id = ?`, [migration.id]);
      if (existing) continue;

      await this.withTransaction(async (tx) => {
        for (const stmt of migration.statements) {
          await tx.query(stmt);
        }
        await tx.run(
          `INSERT INTO schema_migrations (id, description, applied_at, metadata_json) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [migration.id, migration.description, new Date().toISOString(), JSON.stringify({ automated: true })]
        );
      });
      applied.push(migration.id);
    }
    return { applied };
  }

  async tryAcquireSchedulerLock(lockName, ownerId, ttlMs = 25000, nowIso = new Date().toISOString()) {
    const expiresAt = new Date(new Date(nowIso).getTime() + ttlMs).toISOString();
    const res = await this.run(
      `INSERT INTO scheduler_locks (lock_name, owner_id, acquired_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (lock_name) DO UPDATE SET
         owner_id = excluded.owner_id,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE scheduler_locks.owner_id = excluded.owner_id OR scheduler_locks.expires_at <= ?`,
      [lockName, ownerId, nowIso, expiresAt, nowIso]
    );
    return res.changes > 0;
  }

  async claimNextJobForWorker(workerId, nowIso, leaseExpiresIso, maxConcurrentPerUser = 2) {
    return this.withTransaction(async (tx) => {
      const candidate = await tx.get(
        `SELECT j.* FROM background_jobs j
         WHERE j.status IN ('queued', 'retrying')
           AND j.next_run_at <= ?
           AND (
             SELECT COUNT(*) FROM background_jobs r
             WHERE r.user_id = j.user_id AND r.status = 'running'
           ) < ?
         ORDER BY j.created_at ASC
         LIMIT 1
         FOR UPDATE OF j SKIP LOCKED`,
        [nowIso, maxConcurrentPerUser]
      );
      if (!candidate) return null;

      const nextAttempt = Number(candidate.attempts || 0) + 1;
      await tx.run(
        `UPDATE background_jobs
         SET status = 'running', attempts = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ?`,
        [nextAttempt, workerId, leaseExpiresIso, nowIso, candidate.id]
      );
      return { ...candidate, status: 'running', attempts: nextAttempt, lease_owner: workerId };
    });
  }

  async verifyMigrationReadiness({ allowEmpty = false } = {}) {
    const migrations = await this.all(`SELECT id, applied_at FROM schema_migrations ORDER BY applied_at ASC`);
    const ids = new Set(migrations.map((m) => m.id));
    const schemaReady = POSTGRES_MIGRATIONS.every((m) => ids.has(m.id));
    if (!schemaReady) {
      return {
        ready: false,
        reason: 'PostgreSQL schema migrations have not been applied. Run migration script first.',
      };
    }

    const wsCountRow = await this.get(`SELECT COUNT(*)::int AS cnt FROM workspaces`);
    const hasImportStamp = ids.has('sqlite_import_verified');
    if (!allowEmpty && !hasImportStamp && Number(wsCountRow?.cnt || 0) === 0) {
      return {
        ready: false,
        reason:
          'Refusing to start against an empty unverified PostgreSQL database. Run sqlite-to-postgres migration or set SAFORA_ALLOW_EMPTY_PG=true.',
      };
    }

    return {
      ready: true,
      appliedMigrations: [...ids],
      workspaceCount: Number(wsCountRow?.cnt || 0),
    };
  }

  async checkIntegrity() {
    try {
      await this.query('SELECT 1');
      const counts = {};
      for (const tbl of POSTGRES_TABLE_ORDER) {
        const r = await this.get(`SELECT COUNT(*)::int AS cnt FROM ${tbl}`);
        counts[tbl] = Number(r?.cnt || 0);
      }
      return { ok: true, driver: 'postgres', counts, checkedAt: new Date().toISOString() };
    } catch (err) {
      return {
        ok: false,
        driver: 'postgres',
        result: err?.message || 'postgres_check_failed',
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    await this.pool.end();
  }
}
