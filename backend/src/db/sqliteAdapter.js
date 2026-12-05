import { createDatabase, DEFAULT_DB_PATH } from './database.js';
import { POSTGRES_TABLE_ORDER } from './postgresSchema.js';

export class SqliteDatabase {
  constructor({ dbPath = process.env.SAFORA_DB_PATH?.trim() || DEFAULT_DB_PATH, db = null } = {}) {
    this.driver = 'sqlite';
    this.dbPath = dbPath;
    this._db = db;
    this._closed = false;
    this._txTail = Promise.resolve();
  }

  _ensureOpen() {
    if (this._closed) {
      throw new Error('SqliteDatabase connection has been closed.');
    }
    if (!this._db) {
      this._db = createDatabase(this.dbPath);
    }
    return this._db;
  }

  get raw() {
    return this._ensureOpen();
  }

  async query(sql, params = []) {
    const db = this._ensureOpen();
    const stmt = db.prepare(sql);
    const trimmed = String(sql || '').trim();
    if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const rows = stmt.all(...params);
      return { rows, rowCount: rows.length };
    }
    const res = stmt.run(...params);
    return { rows: [], rowCount: Number(res?.changes || 0) };
  }

  async get(sql, params = []) {
    const row = this._ensureOpen().prepare(sql).get(...params);
    return row ?? null;
  }

  async all(sql, params = []) {
    return this._ensureOpen().prepare(sql).all(...params);
  }

  async run(sql, params = []) {
    const res = this._ensureOpen().prepare(sql).run(...params);
    return { changes: Number(res?.changes || 0) };
  }

  async withTransaction(fn) {
    const runTx = async () => {
      const db = this._ensureOpen();
      const tx = {
        query: async (sql, params = []) => this.query(sql, params),
        get: async (sql, params = []) => {
          const row = db.prepare(sql).get(...params);
          return row ?? null;
        },
        all: async (sql, params = []) => db.prepare(sql).all(...params),
        run: async (sql, params = []) => {
          const res = db.prepare(sql).run(...params);
          return { changes: Number(res?.changes || 0) };
        },
      };

      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(tx);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error if transaction already ended
        }
        throw err;
      }
    };

    const next = this._txTail.then(runTx, runTx);
    this._txTail = next.catch(() => {});
    return next;
  }

  async runMigrations() {
    this._ensureOpen();
    return { applied: ['sqlite_schema_ready'] };
  }

  async tryAcquireSchedulerLock(
    lockName,
    ownerId,
    ttlMs = 25000,
    nowIso = new Date().toISOString()
  ) {
    const expiresAt = new Date(new Date(nowIso).getTime() + Math.max(1000, ttlMs)).toISOString();
    const res = await this.run(
      `INSERT INTO scheduler_locks (lock_name, owner_id, acquired_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(lock_name) DO UPDATE SET
         owner_id = excluded.owner_id,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE scheduler_locks.owner_id = excluded.owner_id
          OR scheduler_locks.expires_at <= ?`,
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
         LIMIT 1`,
        [nowIso, maxConcurrentPerUser]
      );
      if (!candidate) return null;

      const nextAttempt = Number(candidate.attempts || 0) + 1;
      const res = await tx.run(
        `UPDATE background_jobs
         SET status = 'running', attempts = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('queued', 'retrying')`,
        [nextAttempt, workerId, leaseExpiresIso, nowIso, candidate.id]
      );
      if (!res.changes) return null;
      return { ...candidate, status: 'running', attempts: nextAttempt, lease_owner: workerId };
    });
  }

  async verifyMigrationReadiness() {
    const wsRow = await this.get(`SELECT COUNT(*) AS cnt FROM workspaces`);
    return {
      ready: true,
      driver: 'sqlite',
      appliedMigrations: ['sqlite_schema_ready'],
      workspaceCount: Number(wsRow?.cnt || 0),
    };
  }

  async checkIntegrity() {
    try {
      const rows = await this.all('PRAGMA integrity_check');
      const result = rows?.[0]?.integrity_check || 'unknown';
      const counts = {};
      for (const tbl of POSTGRES_TABLE_ORDER) {
        const r = await this.get(`SELECT COUNT(*) AS cnt FROM ${tbl}`);
        counts[tbl] = Number(r?.cnt || 0);
      }
      return {
        ok: result === 'ok',
        driver: 'sqlite',
        result,
        counts,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        ok: false,
        driver: 'sqlite',
        result: err?.message || 'sqlite_check_failed',
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async close() {
    this._closed = true;
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }
}
