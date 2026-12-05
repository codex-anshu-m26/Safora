import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';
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
  constructor(db = null, { emailRetryDelayMs = 5000 } = {}) {
    this.db = resolveAsyncDatabase(db);
    this.emailRetryDelayMs = emailRetryDelayMs;
  }

  async getSettings(userId) {
    const row = await this.db.get(`SELECT * FROM automation_settings WHERE user_id = ?`, [userId]);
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
    const settingsRow = await this.db.get(`SELECT * FROM automation_settings WHERE user_id = ?`, [
      userId,
    ]);

    const prefColumn = TYPE_PREF_MAP[type];
    if (!bypassPreferences && settingsRow && prefColumn && settingsRow[prefColumn] === 0) {
      return { created: false, skippedReason: 'disabled_by_preference' };
    }

    const existing = await this.db.get(
      `SELECT id FROM notifications WHERE user_id = ? AND dedup_key = ?`,
      [userId, dedupKey]
    );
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

    const inserted = await this.db.withTransaction(async (tx) => {
      const insertNotif = await tx.run(
        `INSERT INTO notifications (id, user_id, type, severity, title, message, dedup_key, related_id, read, email_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (user_id, dedup_key) DO NOTHING`,
        [id, userId, type, severity, title, message, dedupKey, relatedId, initialEmailStatus, now]
      );
      if (!insertNotif.changes) {
        return false;
      }

      // Record persistent in-app delivery
      await tx.run(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'in_app', 'delivered', 1, 1, ?, ?, ?)`,
        [randomUUID(), id, userId, now, now, now]
      );

      // Queue persistent email delivery separately without duplicating channel delivery rows
      const existingEmailDelivery = await tx.get(
        `SELECT id FROM notification_deliveries WHERE notification_id = ? AND channel = 'email'`,
        [id]
      );
      if (!existingEmailDelivery) {
        await tx.run(
          `INSERT INTO notification_deliveries
           (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
           VALUES (?, ?, ?, 'email', ?, 0, 3, ?, ?, NULL)`,
          [randomUUID(), id, userId, initialEmailStatus, now, now]
        );
      }
      return true;
    });

    if (!inserted) {
      const raceExisting = await this.db.get(
        `SELECT id FROM notifications WHERE user_id = ? AND dedup_key = ?`,
        [userId, dedupKey]
      );
      return { created: false, skippedReason: 'duplicate_prevented', id: raceExisting?.id || null };
    }

    if (initialEmailStatus === 'queued') {
      await this.processPendingDeliveries({ fetchFn, smtpTransport });
    }

    const record = await this.getById(userId, id);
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
    const due = await this.db.all(
      `SELECT d.*, n.type as notif_type, n.severity, n.title, n.message
       FROM notification_deliveries d
       JOIN notifications n ON n.id = d.notification_id
       WHERE d.channel = 'email' AND d.status = 'queued' AND d.next_retry_at <= ?
       ORDER BY d.created_at ASC LIMIT 10`,
      [now]
    );

    let delivered = 0;
    const providerInfo = getEmailProviderInfo();

    for (const row of due) {
      const nextAttempt = Number(row.attempts || 0) + 1;
      const attemptTime = new Date().toISOString();

      if (!providerInfo.configured) {
        await this.db.withTransaction(async (tx) => {
          await tx.run(
            `UPDATE notification_deliveries SET status = 'not_configured', last_error = 'No complete email provider configured' WHERE id = ?`,
            [row.id]
          );
          await tx.run(`UPDATE notifications SET email_status = 'not_configured' WHERE id = ?`, [
            row.notification_id,
          ]);
        });
        continue;
      }

      try {
        const dispatch = await this._sendViaConfiguredProvider(row, { fetchFn, smtpTransport });
        await this.db.withTransaction(async (tx) => {
          await tx.run(
            `UPDATE notification_deliveries
             SET status = 'delivered', attempts = ?, provider_response = ?, last_error = NULL, delivered_at = ?
             WHERE id = ?`,
            [nextAttempt, dispatch.providerResponse, attemptTime, row.id]
          );
          await tx.run(`UPDATE notifications SET email_status = 'delivered' WHERE id = ?`, [
            row.notification_id,
          ]);
        });
        delivered++;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Email delivery error';
        if (nextAttempt < Number(row.max_attempts || 3)) {
          const nextRetryAt = new Date(
            Date.now() + this.emailRetryDelayMs * nextAttempt
          ).toISOString();
          await this.db.run(
            `UPDATE notification_deliveries SET attempts = ?, last_error = ?, next_retry_at = ? WHERE id = ?`,
            [nextAttempt, errMsg, nextRetryAt, row.id]
          );
        } else {
          await this.db.withTransaction(async (tx) => {
            await tx.run(
              `UPDATE notification_deliveries SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?`,
              [nextAttempt, errMsg, row.id]
            );
            await tx.run(`UPDATE notifications SET email_status = 'failed' WHERE id = ?`, [
              row.notification_id,
            ]);
          });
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
    const deliveryId = randomUUID();
    const now = new Date().toISOString();
    const title = 'SAFORA Test Email Verification';
    const message =
      'This is an authorized SAFORA test notification verifying email delivery pipeline connectivity.';

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO notifications (id, user_id, type, severity, title, message, dedup_key, related_id, read, email_status, created_at)
         VALUES (?, ?, 'investigation_complete', 'info', ?, ?, ?, NULL, 0, 'queued', ?)`,
        [id, userId, title, message, dedupKey, now]
      );

      await tx.run(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'in_app', 'delivered', 1, 1, ?, ?, ?)`,
        [randomUUID(), id, userId, now, now, now]
      );

      await tx.run(
        `INSERT INTO notification_deliveries
         (id, notification_id, user_id, channel, status, attempts, max_attempts, next_retry_at, created_at, delivered_at)
         VALUES (?, ?, ?, 'email', 'queued', 0, 1, ?, ?, NULL)`,
        [deliveryId, id, userId, now, now]
      );
    });

    await this.processPendingDeliveries({ fetchFn, smtpTransport });
    const deliveryRow = await this.db.get(
      `SELECT status, provider_response, last_error FROM notification_deliveries WHERE id = ?`,
      [deliveryId]
    );
    const record = await this.getById(userId, id);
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

  async getById(userId, id) {
    const row = await this.db.get(`SELECT * FROM notifications WHERE user_id = ? AND id = ?`, [
      userId,
      id,
    ]);
    return row ? this._format(row) : null;
  }

  async list(userId, { unreadOnly = false, limit = 40 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    const rows = unreadOnly
      ? await this.db.all(
          `SELECT * FROM notifications WHERE user_id = ? AND read = 0 ORDER BY created_at DESC LIMIT ?`,
          [userId, safeLimit]
        )
      : await this.db.all(
          `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
          [userId, safeLimit]
        );

    const unreadRow = await this.db.get(
      `SELECT COUNT(*) as cnt FROM notifications WHERE user_id = ? AND read = 0`,
      [userId]
    );

    const deliveryRows = await this.db.all(
      `SELECT status, COUNT(*) as cnt FROM notification_deliveries WHERE user_id = ? GROUP BY status`,
      [userId]
    );
    const deliverySummary = { delivered: 0, queued: 0, failed: 0, not_configured: 0, skipped: 0 };
    for (const d of deliveryRows) deliverySummary[d.status] = Number(d.cnt);

    const recentDeliveryRows = await this.db.all(
      `SELECT d.id, d.notification_id, d.channel, d.status, d.attempts, d.max_attempts,
              d.next_retry_at, d.last_error, d.provider_response, d.created_at, d.delivered_at,
              n.title AS notification_title, n.type AS notification_type, n.severity
       FROM notification_deliveries d
       JOIN notifications n ON n.id = d.notification_id
       WHERE d.user_id = ?
       ORDER BY d.created_at DESC
       LIMIT 30`,
      [userId]
    );

    return {
      unreadCount: Number(unreadRow?.cnt || 0),
      deliverySummary,
      emailProvider: getEmailProviderInfo(),
      notifications: rows.map((r) => this._format(r)),
      deliveries: recentDeliveryRows.map((d) => ({
        id: d.id,
        notificationId: d.notification_id,
        notificationTitle: d.notification_title,
        notificationType: d.notification_type,
        severity: d.severity,
        channel: d.channel,
        status: d.status,
        attempts: Number(d.attempts || 0),
        maxAttempts: Number(d.max_attempts || 3),
        nextRetryAt: d.next_retry_at,
        lastError: d.last_error || null,
        providerResponse: d.provider_response || null,
        createdAt: d.created_at,
        deliveredAt: d.delivered_at || null,
      })),
    };
  }

  async retryDelivery(userId, deliveryId, { fetchFn = fetch, smtpTransport = null } = {}) {
    const row = await this.db.get(
      `SELECT * FROM notification_deliveries WHERE user_id = ? AND id = ?`,
      [userId, deliveryId]
    );
    if (!row) {
      return { ok: false, status: 404, error: 'Notification delivery record not found.' };
    }
    if (row.channel !== 'email') {
      return { ok: false, status: 400, error: 'Only email channel deliveries can be retried.' };
    }
    if (!['failed', 'not_configured'].includes(row.status)) {
      return {
        ok: false,
        status: 400,
        error: `Only failed or unconfigured deliveries can be retried (current: ${row.status}).`,
      };
    }

    const providerInfo = getEmailProviderInfo();
    if (!providerInfo.configured) {
      return {
        ok: false,
        status: 400,
        configured: false,
        provider: providerInfo.provider,
        error: 'Email provider is not configured on the server.',
      };
    }

    const now = new Date().toISOString();
    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE notification_deliveries
         SET status = 'queued', attempts = 0, max_attempts = ?, next_retry_at = ?, last_error = NULL
         WHERE id = ? AND user_id = ?`,
        [Math.max(Number(row.max_attempts || 3), 1), now, deliveryId, userId]
      );
      await tx.run(`UPDATE notifications SET email_status = 'queued' WHERE id = ? AND user_id = ?`, [
        row.notification_id,
        userId,
      ]);
    });

    await this.processPendingDeliveries({ fetchFn, smtpTransport });
    const updated = await this.db.get(
      `SELECT * FROM notification_deliveries WHERE user_id = ? AND id = ?`,
      [userId, deliveryId]
    );

    const ok = updated?.status === 'delivered';
    return {
      ok,
      status: ok ? 200 : 502,
      configured: true,
      provider: providerInfo.provider,
      delivery: updated
        ? {
            id: updated.id,
            notificationId: updated.notification_id,
            channel: updated.channel,
            status: updated.status,
            attempts: Number(updated.attempts || 0),
            maxAttempts: Number(updated.max_attempts || 3),
            providerResponse: updated.provider_response || null,
            lastError: updated.last_error || null,
            deliveredAt: updated.delivered_at || null,
          }
        : null,
      error: ok ? null : updated?.last_error || 'Delivery retry failed.',
    };
  }

  async markRead(userId, id) {
    const res = await this.db.run(
      `UPDATE notifications SET read = 1 WHERE user_id = ? AND id = ?`,
      [userId, id]
    );
    return Number(res.changes || 0) > 0;
  }

  async markAllRead(userId) {
    const res = await this.db.run(
      `UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0`,
      [userId]
    );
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
