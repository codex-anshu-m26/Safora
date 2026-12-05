import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export class WorkspaceAuthService {
  constructor(db = null) {
    this.db = resolveAsyncDatabase(db);
  }

  async createWorkspace({ label = 'Default SAFORA Workspace' } = {}) {
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const now = new Date().toISOString();

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO workspaces (id, label, token_hash, retention_days, created_at, last_seen_at)
         VALUES (?, ?, ?, 30, ?, ?)`,
        [id, label, tokenHash, now, now]
      );

      await tx.run(
        `INSERT INTO automation_settings (user_id, updated_at) VALUES (?, ?)`,
        [id, now]
      );

      await this.recordAudit(
        id,
        {
          actor: 'user',
          action: 'workspace_created',
          targetType: 'workspace',
          targetId: id,
          outcome: 'success',
          details: { label },
        },
        tx
      );
    });

    return {
      workspace: await this.getWorkspaceById(id),
      workspaceToken: token,
    };
  }

  async verifyWorkspaceToken(token) {
    if (typeof token !== 'string' || token.trim().length < 16) {
      return null;
    }
    const candidateHash = hashToken(token.trim());
    const row = await this.db.get(`SELECT * FROM workspaces WHERE token_hash = ?`, [candidateHash]);

    if (!row) return null;

    // Constant-time verification confirmation
    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(row.token_hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }

    const now = new Date().toISOString();
    await this.db.run(`UPDATE workspaces SET last_seen_at = ? WHERE id = ?`, [now, row.id]);
    return this.getWorkspaceById(row.id);
  }

  async getWorkspaceById(id) {
    const row = await this.db.get(
      `SELECT id, label, retention_days, created_at, last_seen_at FROM workspaces WHERE id = ?`,
      [id]
    );
    return row ? { ...row } : null;
  }

  async updateRetention(userId, retentionDays) {
    const safeDays = Math.min(Math.max(1, Number(retentionDays) || 30), 365);
    await this.db.withTransaction(async (tx) => {
      await tx.run(`UPDATE workspaces SET retention_days = ? WHERE id = ?`, [safeDays, userId]);
      await this.recordAudit(
        userId,
        {
          actor: 'user',
          action: 'retention_updated',
          targetType: 'workspace',
          targetId: userId,
          outcome: 'success',
          details: { retentionDays: safeDays },
        },
        tx
      );
    });
    return this.getWorkspaceById(userId);
  }

  async pruneExpiredData(userId) {
    const ws = await this.getWorkspaceById(userId);
    if (!ws) return { prunedEvents: 0 };
    const cutoff = new Date(Date.now() - ws.retention_days * 24 * 60 * 60 * 1000).toISOString();
    const prunedEvents = await this.db.withTransaction(async (tx) => {
      const res = await tx.run(`DELETE FROM events WHERE user_id = ? AND created_at < ?`, [
        userId,
        cutoff,
      ]);
      await tx.run(`DELETE FROM notifications WHERE user_id = ? AND read = 1 AND created_at < ?`, [
        userId,
        cutoff,
      ]);
      return Number(res.changes || 0);
    });
    return { prunedEvents };
  }

  async recordAudit(userId, { actor, action, targetType, targetId, outcome, details = {} }, tx = null) {
    const executor = tx || this.db;
    const id = randomUUID();
    const now = new Date().toISOString();
    await executor.run(
      `INSERT INTO audit_logs (id, user_id, actor, action, target_type, target_id, outcome, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, actor, action, targetType, targetId, outcome, JSON.stringify(details), now]
    );
    return id;
  }

  async listAuditLogs(userId, limit = 50) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const rows = await this.db.all(
      `SELECT id, actor, action, target_type, target_id, outcome, details_json, created_at
       FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      [userId, safeLimit]
    );
    return rows.map((row) => ({
      ...row,
      details: JSON.parse(row.details_json || '{}'),
    }));
  }
}

export const workspaceAuthService = new WorkspaceAuthService();
