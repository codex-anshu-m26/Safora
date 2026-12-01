import { randomUUID } from 'node:crypto';
import { defaultDb } from '../db/database.js';
import { automationBus } from './automationBus.js';
import { logEvent } from '../utils/logger.js';

const TYPE_PREF_MAP = {
  high_priority_threat: 'notify_high_priority',
  investigation_complete: 'notify_completion',
  investigation_incomplete: 'notify_job_failure',
  pending_approval: 'notify_approval',
  integration_disconnected: 'notify_integration_disconnect',
  source_unavailable: 'notify_integration_disconnect',
  job_failure: 'notify_job_failure',
  provider_degraded: 'notify_job_failure',
  worker_failure: 'notify_job_failure',
};

export class NotificationService {
  constructor(db = defaultDb, { emailRetryDelayMs = 5000 } = {}) {
    this.db = db;
    this.emailRetryDelayMs = emailRetryDelayMs;
  }

  getSettings(userId) {
    const row = this.db
      .prepare(`SELECT * FROM automation_settings WHERE user_id = ?`)
      .get(userId);
    if (!row) return null;
    return {
      userId: row.user_id,
      monitoringEnabled: Boolean(row.monitoring_enabled),
      scheduleIntervalSec: row.schedule_interval_sec,
      riskThreshold: row.risk_threshold,
      autoExecuteLowRisk: Boolean(row.auto_execute_low_risk),
      requireApprovalSensitive: Boolean(row.require_approval_sensitive),
      notifyHighPriority: Boolean(row.notify_high_priority),
      notifyCompletion: Boolean(row.notify_completion),
      notifyApproval: Boolean(row.notify_approval),
      notifyIntegrationDisconnect: Boolean(row.notify_integration_disconnect),
      notifyJobFailure: Boolean(row.notify_job_failure),
      emailNotificationsEnabled: Boolean(row.email_notifications_enabled),
      emailProviderConfigured: Boolean(process.env.EMAIL_WEBHOOK_URL),
      lastSuccessfulRunAt: row.last_successful_run_at,
      updatedAt: row.updated_at,
    };
  }

  async createNotification(
    userId,
    { type, severity = 'info', title, message, dedupKey, relatedId = null }
  ) {
    const settingsRow = this.db
      .prepare(`SELECT * FROM automation_settings WHERE user_id = ?`)
      .get(userId);

    const prefColumn = TYPE_PREF_MAP[type];
    if (settingsRow && prefColumn && settingsRow[prefColumn] === 0) {
      return { created: false, skippedReason: 'disabled_by_preference' };
    }

    const existing = this.db
      .prepare(`SELECT id FROM notifications WHERE user_id = ? AND dedup_key = ?`)
      .get(userId, dedupKey);
    if (existing) {
      return { created: false, skippedReason: 'duplicate_prevented', id: existing.id };
    }

    const emailProviderConfigured = Boolean(process.env.EMAIL_WEBHOOK_URL?.trim());
    const wantEmail = Boolean(settingsRow?.email_notifications_enabled);

    let initialEmailStatus = 'not_configured';
    if (!wantEmail) {
      initialEmailStatus = emailProviderConfigured ? 'skipped' : 'not_configured';
    } else if (emailProviderConfigured) {
      initialEmailStatus = 'queued';
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO notifications (id, user_id, type, severity, title, message, dedup_key, related_id, read, email_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(id, userId, type, severity, title, message, dedupKey, relatedId, initialEmailStatus, now);

    // Record persistent in-app delivery (delivered immediately upon DB commit)
    this.db
      .prepare(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'in_app', 'delivered', 1, 1, ?, ?, ?)`
      )
      .run(randomUUID(), id, userId, now, now, now);

    // Queue persistent email delivery separately if enabled & provider configured
    this.db
      .prepare(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'email', ?, 0, 3, ?, ?, NULL)`
      )
      .run(randomUUID(), id, userId, initialEmailStatus, now, now);

    if (initialEmailStatus === 'queued') {
      await this.processPendingDeliveries();
    }

    const record = this.getById(userId, id);
    automationBus.emitUserEvent(userId, 'notification_created', record);
    return { created: true, notification: record };
  }

  async processPendingDeliveries({ fetchFn = fetch } = {}) {
    const now = new Date().toISOString();
    const due = this.db
      .prepare(
        `SELECT d.*, n.type as notif_type, n.severity, n.title, n.message
         FROM notification_deliveries d
         JOIN notifications n ON n.id = d.notification_id
         WHERE d.channel = 'email' AND d.status = 'queued' AND d.next_retry_at <= ?
         ORDER BY d.created_at ASC LIMIT 10`
      )
      .all(now);

    let delivered = 0;
    const webhookUrl = process.env.EMAIL_WEBHOOK_URL?.trim();

    for (const row of due) {
      const nextAttempt = Number(row.attempts || 0) + 1;
      const attemptTime = new Date().toISOString();

      if (!webhookUrl) {
        this.db
          .prepare(
            `UPDATE notification_deliveries SET status = 'not_configured', last_error = 'No EMAIL_WEBHOOK_URL configured' WHERE id = ?`
          )
          .run(row.id);
        this.db
          .prepare(`UPDATE notifications SET email_status = 'not_configured' WHERE id = ?`)
          .run(row.notification_id);
        continue;
      }

      try {
        const res = await fetchFn(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            notificationId: row.notification_id,
            userId: row.user_id,
            type: row.notif_type,
            severity: row.severity,
            title: row.title,
            message: row.message,
          }),
        });

        if (!res.ok) {
          throw new Error(`Provider returned HTTP ${res.status}`);
        }

        // Only mark delivered after provider confirms 2xx delivery
        this.db
          .prepare(
            `UPDATE notification_deliveries
             SET status = 'delivered', attempts = ?, provider_response = ?, delivered_at = ?
             WHERE id = ?`
          )
          .run(nextAttempt, `HTTP ${res.status}`, attemptTime, row.id);
        this.db
          .prepare(`UPDATE notifications SET email_status = 'delivered' WHERE id = ?`)
          .run(row.notification_id);
        delivered++;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Email delivery error';
        if (nextAttempt < Number(row.max_attempts || 3)) {
          const nextRetryAt = new Date(
            Date.now() + this.emailRetryDelayMs * nextAttempt
          ).toISOString();
          this.db
            .prepare(
              `UPDATE notification_deliveries SET attempts = ?, last_error = ?, next_retry_at = ? WHERE id = ?`
            )
            .run(nextAttempt, errMsg, nextRetryAt, row.id);
        } else {
          this.db
            .prepare(
              `UPDATE notification_deliveries SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?`
            )
            .run(nextAttempt, errMsg, row.id);
          this.db
            .prepare(`UPDATE notifications SET email_status = 'failed' WHERE id = ?`)
            .run(row.notification_id);
          logEvent('warn', 'notifications', 'email_delivery_failed', {
            notificationId: row.notification_id,
            error: errMsg,
          });
        }
      }
    }

    return delivered;
  }

  getById(userId, id) {
    const row = this.db
      .prepare(`SELECT * FROM notifications WHERE user_id = ? AND id = ?`)
      .get(userId, id);
    return row ? this._format(row) : null;
  }

  list(userId, { unreadOnly = false, limit = 40 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    const rows = unreadOnly
      ? this.db
          .prepare(
            `SELECT * FROM notifications WHERE user_id = ? AND read = 0 ORDER BY created_at DESC LIMIT ?`
          )
          .all(userId, safeLimit)
      : this.db
          .prepare(
            `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
          )
          .all(userId, safeLimit);

    const unreadRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM notifications WHERE user_id = ? AND read = 0`)
      .get(userId);

    const deliveryRows = this.db
      .prepare(
        `SELECT status, COUNT(*) as cnt FROM notification_deliveries WHERE user_id = ? GROUP BY status`
      )
      .all(userId);
    const deliverySummary = { delivered: 0, queued: 0, failed: 0, not_configured: 0, skipped: 0 };
    for (const d of deliveryRows) deliverySummary[d.status] = Number(d.cnt);

    return {
      unreadCount: Number(unreadRow?.cnt || 0),
      deliverySummary,
      notifications: rows.map((r) => this._format(r)),
    };
  }

  markRead(userId, id) {
    const res = this.db
      .prepare(`UPDATE notifications SET read = 1 WHERE user_id = ? AND id = ?`)
      .run(userId, id);
    return Number(res.changes || 0) > 0;
  }

  markAllRead(userId) {
    const res = this.db
      .prepare(`UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0`)
      .run(userId);
    return Number(res.changes || 0);
  }

  _format(row) {
    return {
      id: row.id,
      type: row.type,
      severity: row.severity,
      title: row.title,
      message: row.message,
      relatedId: row.related_id,
      read: Boolean(row.read),
      emailStatus: row.email_status,
      createdAt: row.created_at,
    };
  }
}

export const notificationService = new NotificationService();
