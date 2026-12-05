import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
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

export function getEmailProviderInfo() {
  const resendKey = process.env.RESEND_API_KEY?.trim() || '';
  const smtpHost = process.env.SMTP_HOST?.trim() || '';
  const smtpUser = process.env.SMTP_USER?.trim() || '';
  const smtpPass = process.env.SMTP_PASS?.trim() || '';
  const emailFrom = process.env.EMAIL_FROM?.trim() || '';
  const emailTo = process.env.EMAIL_TO?.trim() || '';
  const webhookUrl = process.env.EMAIL_WEBHOOK_URL?.trim() || '';

  if (resendKey && emailFrom && emailTo) {
    return {
      configured: true,
      provider: 'resend',
      recipientConfigured: true,
    };
  }
  if (smtpHost && smtpUser && smtpPass && emailFrom && emailTo) {
    return {
      configured: true,
      provider: 'smtp',
      recipientConfigured: true,
    };
  }
  if (webhookUrl) {
    return {
      configured: true,
      provider: 'webhook',
      recipientConfigured: true,
    };
  }

  return {
    configured: false,
    provider: resendKey ? 'resend_incomplete' : smtpHost ? 'smtp_incomplete' : 'none',
    recipientConfigured: Boolean(emailTo),
  };
}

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
    const providerInfo = getEmailProviderInfo();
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
      emailProviderConfigured: providerInfo.configured,
      emailProvider: providerInfo.provider,
      lastSuccessfulRunAt: row.last_successful_run_at,
      updatedAt: row.updated_at,
    };
  }

  async createNotification(
    userId,
    { type, severity = 'info', title, message, dedupKey, relatedId = null, bypassPreferences = false },
    { fetchFn = fetch, smtpTransport = null } = {}
  ) {
    const settingsRow = this.db
      .prepare(`SELECT * FROM automation_settings WHERE user_id = ?`)
      .get(userId);

    const prefColumn = TYPE_PREF_MAP[type];
    if (!bypassPreferences && settingsRow && prefColumn && settingsRow[prefColumn] === 0) {
      return { created: false, skippedReason: 'disabled_by_preference' };
    }

    const existing = this.db
      .prepare(`SELECT id FROM notifications WHERE user_id = ? AND dedup_key = ?`)
      .get(userId, dedupKey);
    if (existing) {
      return { created: false, skippedReason: 'duplicate_prevented', id: existing.id };
    }

    const providerInfo = getEmailProviderInfo();
    const wantEmail = bypassPreferences || Boolean(settingsRow?.email_notifications_enabled);

    let initialEmailStatus = 'not_configured';
    if (!wantEmail) {
      initialEmailStatus = providerInfo.configured ? 'skipped' : 'not_configured';
    } else if (providerInfo.configured) {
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

    // Queue persistent email delivery separately without duplicating channel delivery rows
    const existingEmailDelivery = this.db
      .prepare(`SELECT id FROM notification_deliveries WHERE notification_id = ? AND channel = 'email'`)
      .get(id);
    if (!existingEmailDelivery) {
      this.db
        .prepare(
          `INSERT INTO notification_deliveries
           (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
           VALUES (?, ?, ?, 'email', ?, 0, 3, ?, ?, NULL)`
        )
        .run(randomUUID(), id, userId, initialEmailStatus, now, now);
    }

    if (initialEmailStatus === 'queued') {
      await this.processPendingDeliveries({ fetchFn, smtpTransport });
    }

    const record = this.getById(userId, id);
    automationBus.emitUserEvent(userId, 'notification_created', record);
    return { created: true, notification: record };
  }

  async _sendViaConfiguredProvider(row, { fetchFn = fetch, smtpTransport = null } = {}) {
    const providerInfo = getEmailProviderInfo();
    if (!providerInfo.configured) {
      return { ok: false, unconfigured: true, error: 'No complete email provider configured.' };
    }

    if (providerInfo.provider === 'resend') {
      const apiKey = process.env.RESEND_API_KEY.trim();
      const from = process.env.EMAIL_FROM.trim();
      const to = process.env.EMAIL_TO.trim();
      const res = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': `safora-${row.notification_id}`,
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          from,
          to: [to],
          subject: `[SAFORA ${String(row.severity || 'info').toUpperCase()}] ${row.title}`,
          text: `${row.title}\n\n${row.message}\n\nNotification ID: ${row.notification_id}\nType: ${row.notif_type}`,
        }),
      });
      if (!res.ok) {
        throw new Error(`Resend returned HTTP ${res.status}`);
      }
      const json = await res.json().catch(() => ({}));
      return {
        ok: true,
        provider: 'resend',
        providerResponse: `Resend HTTP ${res.status}${json?.id ? ` (${json.id})` : ''}`,
      };
    }

    if (providerInfo.provider === 'smtp') {
      const from = process.env.EMAIL_FROM.trim();
      const to = process.env.EMAIL_TO.trim();
      const port = Number(process.env.SMTP_PORT || 587);
      const secure = process.env.SMTP_SECURE === 'true' || port === 465;
      const transport =
        smtpTransport ||
        nodemailer.createTransport({
          host: process.env.SMTP_HOST.trim(),
          port,
          secure,
          auth: {
            user: process.env.SMTP_USER.trim(),
            pass: process.env.SMTP_PASS.trim(),
          },
          connectionTimeout: 8000,
          socketTimeout: 10000,
        });

      const info = await transport.sendMail({
        from,
        to,
        subject: `[SAFORA ${String(row.severity || 'info').toUpperCase()}] ${row.title}`,
        text: `${row.title}\n\n${row.message}\n\nNotification ID: ${row.notification_id}\nType: ${row.notif_type}`,
        headers: {
          'X-SAFORA-Notification-ID': row.notification_id,
        },
      });
      return {
        ok: true,
        provider: 'smtp',
        providerResponse: `SMTP accepted${info?.messageId ? ` (${info.messageId})` : ''}`,
      };
    }

    // Webhook fallback mode (EMAIL_WEBHOOK_URL)
    const webhookUrl = process.env.EMAIL_WEBHOOK_URL.trim();
    const res = await fetchFn(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Safora-Idempotency-Key': `safora-${row.notification_id}`,
      },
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
    return {
      ok: true,
      provider: 'webhook',
      providerResponse: `HTTP ${res.status}`,
    };
  }

  async processPendingDeliveries({ fetchFn = fetch, smtpTransport = null } = {}) {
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
    const providerInfo = getEmailProviderInfo();

    for (const row of due) {
      const nextAttempt = Number(row.attempts || 0) + 1;
      const attemptTime = new Date().toISOString();

      if (!providerInfo.configured) {
        this.db
          .prepare(
            `UPDATE notification_deliveries SET status = 'not_configured', last_error = 'No complete email provider configured' WHERE id = ?`
          )
          .run(row.id);
        this.db
          .prepare(`UPDATE notifications SET email_status = 'not_configured' WHERE id = ?`)
          .run(row.notification_id);
        continue;
      }

      try {
        const dispatch = await this._sendViaConfiguredProvider(row, { fetchFn, smtpTransport });
        this.db
          .prepare(
            `UPDATE notification_deliveries
             SET status = 'delivered', attempts = ?, provider_response = ?, last_error = NULL, delivered_at = ?
             WHERE id = ?`
          )
          .run(nextAttempt, dispatch.providerResponse, attemptTime, row.id);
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
            provider: providerInfo.provider,
            error: errMsg,
          });
        }
      }
    }

    return delivered;
  }

  async sendTestEmail(userId, { fetchFn = fetch, smtpTransport = null } = {}) {
    const providerInfo = getEmailProviderInfo();
    if (!providerInfo.configured) {
      return {
        ok: false,
        status: 400,
        configured: false,
        provider: providerInfo.provider,
        error:
          'Email provider is not configured. Configure RESEND_API_KEY + EMAIL_FROM + EMAIL_TO, SMTP_HOST/SMTP_USER/SMTP_PASS + EMAIL_FROM + EMAIL_TO, or EMAIL_WEBHOOK_URL.',
      };
    }

    const dedupKey = `test-email:${randomUUID()}`;
    const id = randomUUID();
    const now = new Date().toISOString();
    const title = 'SAFORA Test Email Verification';
    const message =
      'This is an authorized SAFORA test notification verifying email delivery pipeline connectivity.';

    this.db
      .prepare(
        `INSERT INTO notifications (id, user_id, type, severity, title, message, dedup_key, related_id, read, email_status, created_at)
         VALUES (?, ?, 'investigation_complete', 'info', ?, ?, ?, NULL, 0, 'queued', ?)`
      )
      .run(id, userId, title, message, dedupKey, now);

    this.db
      .prepare(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'in_app', 'delivered', 1, 1, ?, ?, ?)`
      )
      .run(randomUUID(), id, userId, now, now, now);

    const deliveryId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'email', 'queued', 0, 1, ?, ?, NULL)`
      )
      .run(deliveryId, id, userId, now, now);

    await this.processPendingDeliveries({ fetchFn, smtpTransport });
    const deliveryRow = this.db
      .prepare(`SELECT status, provider_response, last_error FROM notification_deliveries WHERE id = ?`)
      .get(deliveryId);
    const record = this.getById(userId, id);
    automationBus.emitUserEvent(userId, 'notification_created', record);

    return {
      ok: deliveryRow?.status === 'delivered',
      status: deliveryRow?.status === 'delivered' ? 200 : 502,
      configured: true,
      provider: providerInfo.provider,
      notificationId: id,
      emailStatus: deliveryRow?.status || 'failed',
      providerResponse: deliveryRow?.provider_response || null,
      error: deliveryRow?.last_error || null,
    };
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
      emailProvider: getEmailProviderInfo(),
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
