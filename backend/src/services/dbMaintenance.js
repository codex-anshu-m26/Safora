import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDb } from '../db/database.js';
import { logEvent } from '../utils/logger.js';
import { geminiClient } from './geminiService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BACKUP_DIR = path.resolve(__dirname, '../../data/backups');

export class DbMaintenanceService {
  constructor(db = defaultDb, backupDir = DEFAULT_BACKUP_DIR) {
    this.db = db;
    this.backupDir = backupDir;
  }

  checkIntegrity() {
    try {
      const rows = this.db.prepare('PRAGMA integrity_check').all();
      const result = rows?.[0]?.integrity_check || 'unknown';
      const ok = result === 'ok';
      return { ok, result, checkedAt: new Date().toISOString() };
    } catch (err) {
      return {
        ok: false,
        result: err?.message || 'integrity_check_failed',
        checkedAt: new Date().toISOString(),
      };
    }
  }

  createBackup({ maxBackupsToKeep = 5 } = {}) {
    fs.mkdirSync(this.backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `safora-backup-${stamp}.db`;
    const targetPath = path.join(this.backupDir, filename);

    // SQLite VACUUM INTO creates a clean, consistent online snapshot even under WAL concurrency
    const escapedPath = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escapedPath}'`);

    const files = fs
      .readdirSync(this.backupDir)
      .filter((f) => f.startsWith('safora-backup-') && f.endsWith('.db'))
      .sort()
      .reverse();

    for (const old of files.slice(maxBackupsToKeep)) {
      fs.unlinkSync(path.join(this.backupDir, old));
    }

    const stat = fs.statSync(targetPath);
    logEvent('info', 'db_maintenance', 'backup_created', {
      filename,
      sizeBytes: stat.size,
    });

    return {
      ok: true,
      filename,
      sizeBytes: stat.size,
      createdAt: new Date().toISOString(),
      retainedBackups: Math.min(files.length, maxBackupsToKeep),
    };
  }

  pruneExpiredAcrossWorkspaces() {
    const workspaces = this.db.prepare('SELECT id, retention_days FROM workspaces').all();
    let totalPruned = 0;

    for (const ws of workspaces) {
      const days = Math.min(Math.max(1, Number(ws.retention_days) || 30), 365);
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const r1 = this.db
        .prepare('DELETE FROM events WHERE user_id = ? AND created_at < ?')
        .run(ws.id, cutoff);
      const r2 = this.db
        .prepare('DELETE FROM notifications WHERE user_id = ? AND read = 1 AND created_at < ?')
        .run(ws.id, cutoff);
      const r3 = this.db
        .prepare(
          `DELETE FROM background_jobs WHERE user_id = ? AND status = 'completed' AND completed_at < ?`
        )
        .run(ws.id, cutoff);
      totalPruned += Number(r1.changes || 0) + Number(r2.changes || 0) + Number(r3.changes || 0);
    }

    if (totalPruned > 0) {
      logEvent('info', 'db_maintenance', 'retention_pruned', { totalPruned });
    }
    return { totalPruned };
  }

  getMetrics(userId = null, providerClient = geminiClient) {
    const scopeSql = userId ? 'WHERE user_id = ?' : '';
    const params = userId ? [userId] : [];

    const jobCounts = this.db
      .prepare(
        `SELECT status, COUNT(*) as cnt FROM background_jobs ${scopeSql} GROUP BY status`
      )
      .all(...params);
    const jobsByStatus = { queued: 0, running: 0, retrying: 0, completed: 0, dead_letter: 0 };
    for (const r of jobCounts) jobsByStatus[r.status] = Number(r.cnt);

    const recoveringRow = this.db
      .prepare(
        userId
          ? `SELECT COUNT(*) as cnt FROM background_jobs WHERE user_id = ? AND status = 'retrying' AND checkpoint_json IS NOT NULL`
          : `SELECT COUNT(*) as cnt FROM background_jobs WHERE status = 'retrying' AND checkpoint_json IS NOT NULL`
      )
      .get(...params);

    const invStats = this.db
      .prepare(
        `SELECT
           COUNT(*) as total,
           SUM(CASE WHEN pre_filtered = 1 THEN 1 ELSE 0 END) as pre_filtered,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_count,
           SUM(CASE WHEN status = 'incomplete' THEN 1 ELSE 0 END) as incomplete_count,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_count,
           MAX(completed_at) as last_completed_at,
           MAX(CASE WHEN pre_filtered = 0 AND status = 'completed' THEN completed_at ELSE NULL END) as last_ai_completed_at
         FROM investigations ${scopeSql}`
      )
      .get(...params);

    const invRows = this.db
      .prepare(`SELECT agent_summary_json, report_json FROM investigations ${scopeSql}`)
      .all(...params);
    const agentStats = {
      detective: { completed: 0, failed: 0 },
      evidence: { completed: 0, failed: 0 },
      guardian: { completed: 0, failed: 0 },
    };
    for (const r of invRows) {
      let summary = null;
      if (r.agent_summary_json) {
        try {
          summary = JSON.parse(r.agent_summary_json);
        } catch {
          summary = null;
        }
      } else if (r.report_json) {
        try {
          const rep = JSON.parse(r.report_json);
          summary = {
            detective: rep?.agents?.detective?.status,
            evidence: rep?.agents?.evidence?.status,
            guardian: rep?.agents?.guardian?.status,
          };
        } catch {
          summary = null;
        }
      }
      if (!summary) continue;
      for (const agentKey of ['detective', 'evidence', 'guardian']) {
        const st = summary[agentKey];
        if (st === 'completed') agentStats[agentKey].completed += 1;
        else if (st === 'failed') agentStats[agentKey].failed += 1;
      }
    }

    const deliveryCounts = this.db
      .prepare(
        `SELECT status, COUNT(*) as cnt FROM notification_deliveries ${scopeSql} GROUP BY status`
      )
      .all(...params);
    const deliveriesByStatus = {
      queued: 0,
      delivered: 0,
      failed: 0,
      not_configured: 0,
      skipped: 0,
    };
    for (const d of deliveryCounts) deliveriesByStatus[d.status] = Number(d.cnt);

    const workers = this.db
      .prepare('SELECT * FROM worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 5')
      .all();

    return {
      jobsByStatus,
      queueLength: jobsByStatus.queued + jobsByStatus.retrying,
      runningInvestigations: jobsByStatus.running,
      recoveringJobs: Number(recoveringRow?.cnt || 0),
      deadLetterJobs: jobsByStatus.dead_letter,
      totalInvestigations: Number(invStats?.total || 0),
      completedInvestigations: Number(invStats?.completed_count || 0),
      incompleteInvestigations: Number(invStats?.incomplete_count || 0),
      failedInvestigations: Number(invStats?.failed_count || 0) + Number(jobsByStatus.dead_letter || 0),
      preFilteredInvestigations: Number(invStats?.pre_filtered || 0),
      lastInvestigationAt: invStats?.last_completed_at || null,
      lastAiInvestigationAt: invStats?.last_ai_completed_at || null,
      agentStats,
      provider: providerClient?.getStatus?.() || null,
      deliveriesByStatus,
      workers,
    };
  }
}

export const dbMaintenance = new DbMaintenanceService();
