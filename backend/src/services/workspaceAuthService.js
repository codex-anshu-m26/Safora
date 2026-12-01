import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { defaultDb } from '../db/database.js';

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export class WorkspaceAuthService {
  constructor(db = defaultDb) {
    this.db = db;
  }

  createWorkspace({ label = 'Default SAFORA Workspace' } = {}) {
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO workspaces (id, label, token_hash, retention_days, created_at, last_seen_at)
         VALUES (?, ?, ?, 30, ?, ?)`
      )
      .run(id, label, tokenHash, now, now);

    this.db
      .prepare(
        `INSERT INTO automation_settings (user_id, updated_at) VALUES (?, ?)`
      )
      .run(id, now);

    this.recordAudit(id, {
      actor: 'user',
      action: 'workspace_created',
      targetType: 'workspace',
      targetId: id,
      outcome: 'success',
      details: { label },
    });

    return {
      workspace: this.getWorkspaceById(id),
      workspaceToken: token,
    };
  }

  verifyWorkspaceToken(token) {
    if (typeof token !== 'string' || token.trim().length < 16) {
      return null;
    }
    const candidateHash = hashToken(token.trim());
    const row = this.db
      .prepare(`SELECT * FROM workspaces WHERE token_hash = ?`)
      .get(candidateHash);

    if (!row) return null;

    // Constant-time verification confirmation
    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(row.token_hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }

    const now = new Date().toISOString();
    this.db.prepare(`UPDATE workspaces SET last_seen_at = ? WHERE id = ?`).run(now, row.id);
    return this.getWorkspaceById(row.id);
  }

  getWorkspaceById(id) {
    const row = this.db
      .prepare(`SELECT id, label, retention_days, created_at, last_seen_at FROM workspaces WHERE id = ?`)
      .get(id);
    return row ? { ...row } : null;
  }

  updateRetention(userId, retentionDays) {
    const safeDays = Math.min(Math.max(1, Number(retentionDays) || 30), 365);
    this.db
      .prepare(`UPDATE workspaces SET retention_days = ? WHERE id = ?`)
      .run(safeDays, userId);
    this.recordAudit(userId, {
      actor: 'user',
      action: 'retention_updated',
      targetType: 'workspace',
      targetId: userId,
      outcome: 'success',
      details: { retentionDays: safeDays },
    });
    return this.getWorkspaceById(userId);
  }

  pruneExpiredData(userId) {
    const ws = this.getWorkspaceById(userId);
    if (!ws) return { prunedEvents: 0 };
    const cutoff = new Date(Date.now() - ws.retention_days * 24 * 60 * 60 * 1000).toISOString();
    const res = this.db
      .prepare(`DELETE FROM events WHERE user_id = ? AND created_at < ?`)
      .run(userId, cutoff);
    this.db
      .prepare(`DELETE FROM notifications WHERE user_id = ? AND read = 1 AND created_at < ?`)
      .run(userId, cutoff);
    return { prunedEvents: Number(res.changes || 0) };
  }

  recordAudit(userId, { actor, action, targetType, targetId, outcome, details = {} }) {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, user_id, actor, action, target_type, target_id, outcome, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, userId, actor, action, targetType, targetId, outcome, JSON.stringify(details), now);
    return id;
  }

  listAuditLogs(userId, limit = 50) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    return this.db
      .prepare(
        `SELECT id, actor, action, target_type, target_id, outcome, details_json, created_at
         FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .all(userId, safeLimit)
      .map((row) => ({
        ...row,
        details: JSON.parse(row.details_json || '{}'),
      }));
  }
}

export const workspaceAuthService = new WorkspaceAuthService();
