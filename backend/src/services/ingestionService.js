import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';
import { preprocessMessage } from '../schemas/analysisSchemas.js';
import { redactSensitiveText } from './deviceSyncService.js';
import { workspaceAuthService } from './workspaceAuthService.js';
import { notificationService } from './notificationService.js';
import { automationBus } from './automationBus.js';

export const SUPPORTED_SOURCE_DEFINITIONS = {
  url_watcher: {
    sourceType: 'url_watcher',
    defaultLabel: 'Authorized URL Watcher',
    permissions: ['Analyze user-provided public URLs on schedule', 'Inspect URL structure & risk signals'],
    requiresCredentials: false,
  },
  webhook_feed: {
    sourceType: 'webhook_feed',
    defaultLabel: 'Authorized Webhook Feed',
    permissions: ['Receive signed webhook events pushed by your systems', 'Redact PII & run 3-agent scan'],
    requiresCredentials: false,
  },
  device_sync: {
    sourceType: 'device_sync',
    defaultLabel: 'Paired Device Sync',
    permissions: ['Receive scans authorized via paired device token', 'Store redacted report summaries'],
    requiresCredentials: false,
  },
  email_forwarding: {
    sourceType: 'email_forwarding',
    defaultLabel: 'Authorized Email Forward / Provider',
    permissions: ['Inspect explicitly forwarded suspicious email text', 'Requires external provider webhook/OAuth for inbox sync'],
    requiresCredentials: true,
  },
  api_integration: {
    sourceType: 'api_integration',
    defaultLabel: 'Configured External Feed API',
    permissions: ['Poll user-authorized public HTTPS threat/event feed', 'Requires explicit URL configuration'],
    requiresCredentials: false,
  },
  scheduled_url_check: {
    sourceType: 'scheduled_url_check',
    defaultLabel: 'Scheduled URL Monitor',
    permissions: ['Periodically re-evaluate authorized URLs', 'Never clicks or executes target pages'],
    requiresCredentials: false,
  },
};

export function validateSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    return { valid: false, error: 'Invalid URL syntax.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only http:// and https:// URLs are permitted.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded credentials are not permitted.' };
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('::ffff:') ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('0.') ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('169.254.') ||
    host.startsWith('192.168.') ||
    /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { valid: false, error: 'Private, loopback, metadata, or local-network URLs are blocked.' };
  }
  return { valid: true, normalizedUrl: parsed.toString(), hostname: rawHost };
}

export class IngestionService {
  constructor(db = null, auth = workspaceAuthService, notifier = notificationService) {
    this.db = resolveAsyncDatabase(db);
    this.auth = auth;
    this.notifier = notifier;
  }

  async listSources(userId) {
    const rows = await this.db.all(
      `SELECT id, user_id, source_type, label, status, permissions_json, config_json, last_event_at, last_success_at, next_scheduled_at, consecutive_failures, last_error, schedule_interval_sec, created_at, updated_at
       FROM connected_sources WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    );
    return rows.map((row) => ({
      id: row.id,
      sourceType: row.source_type,
      label: row.label,
      status: row.status,
      permissions: JSON.parse(row.permissions_json || '[]'),
      config: JSON.parse(row.config_json || '{}'),
      requiresExternalCredentials: Boolean(
        SUPPORTED_SOURCE_DEFINITIONS[row.source_type]?.requiresCredentials
      ),
      lastEventAt: row.last_event_at,
      lastSuccessAt: row.last_success_at,
      nextScheduledAt: row.next_scheduled_at,
      consecutiveFailures: Number(row.consecutive_failures || 0),
      lastError: row.last_error || null,
      scheduleIntervalSec: Number(row.schedule_interval_sec || 300),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async connectSource(userId, { sourceType, label, config = {}, scheduleIntervalSec = 300 }) {
    const def = SUPPORTED_SOURCE_DEFINITIONS[sourceType];
    if (!def) {
      throw new Error(`Unsupported source type: ${sourceType}`);
    }

    const sanitizedConfig = {};
    if (config.targetUrl) {
      const check = validateSafeExternalUrl(config.targetUrl);
      if (!check.valid) {
        throw new Error(check.error);
      }
      sanitizedConfig.targetUrl = check.normalizedUrl;
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const safeInterval = Math.min(Math.max(30, Number(scheduleIntervalSec) || 300), 86400);
    const isScheduled =
      sourceType === 'url_watcher' ||
      sourceType === 'scheduled_url_check' ||
      sourceType === 'api_integration';
    const nextScheduledAt = isScheduled
      ? new Date(Date.now() + safeInterval * 1000).toISOString()
      : null;

    let webhookSecret = null;
    let webhookSecretHash = null;
    if (sourceType === 'webhook_feed') {
      webhookSecret = randomBytes(24).toString('hex');
      webhookSecretHash = createHash('sha256').update(webhookSecret).digest('hex');
    }

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO connected_sources
         (id, user_id, source_type, label, status, permissions_json, config_json, webhook_secret_hash, next_scheduled_at, schedule_interval_sec, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          sourceType,
          label || def.defaultLabel,
          JSON.stringify(def.permissions),
          JSON.stringify(sanitizedConfig),
          webhookSecretHash,
          nextScheduledAt,
          safeInterval,
          now,
          now,
        ]
      );

      await this.auth.recordAudit(
        userId,
        {
          actor: 'user',
          action: 'integration_connected',
          targetType: 'connected_source',
          targetId: id,
          outcome: 'success',
          details: { sourceType, label: label || def.defaultLabel },
        },
        tx
      );
    });

    const sources = await this.listSources(userId);
    const created = sources.find((s) => s.id === id);
    return { source: created, webhookSecret };
  }

  async recordSourceSyncSuccess(sourceId) {
    const row = await this.db.get(`SELECT * FROM connected_sources WHERE id = ?`, [sourceId]);
    if (!row) return;
    const now = new Date().toISOString();
    const interval = Number(row.schedule_interval_sec || 300);
    const nextScheduled = new Date(Date.now() + interval * 1000).toISOString();
    await this.db.run(
      `UPDATE connected_sources
       SET last_success_at = ?, last_event_at = ?, next_scheduled_at = ?, consecutive_failures = 0, last_error = NULL, updated_at = ?
       WHERE id = ?`,
      [now, now, nextScheduled, now, sourceId]
    );
  }

  async recordSourceSyncFailure(userId, sourceId, errMsg) {
    const row = await this.db.get(
      `SELECT * FROM connected_sources WHERE user_id = ? AND id = ?`,
      [userId, sourceId]
    );
    if (!row) return;
    const failures = Number(row.consecutive_failures || 0) + 1;
    const now = new Date().toISOString();
    const nextStatus = failures >= 3 ? 'unavailable' : row.status;

    await this.db.run(
      `UPDATE connected_sources
       SET status = ?, consecutive_failures = ?, last_error = ?, updated_at = ?
       WHERE id = ?`,
      [nextStatus, failures, errMsg, now, sourceId]
    );

    if (nextStatus === 'unavailable' && row.status !== 'unavailable') {
      await this.notifier.createNotification(userId, {
        type: 'source_unavailable',
        severity: 'high',
        title: `Source Unavailable: ${row.label}`,
        message: `${row.label} became unavailable after ${failures} consecutive failures: ${errMsg}`,
        dedupKey: `source-unavail:${sourceId}:${now.slice(0, 13)}`,
        relatedId: sourceId,
      });
    }
  }

  async updateSourceStatus(userId, sourceId, nextStatus) {
    const existing = await this.db.get(
      `SELECT * FROM connected_sources WHERE user_id = ? AND id = ?`,
      [userId, sourceId]
    );
    if (!existing) {
      return null;
    }

    const now = new Date().toISOString();
    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE connected_sources SET status = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
        [nextStatus, now, userId, sourceId]
      );

      await this.auth.recordAudit(
        userId,
        {
          actor: 'user',
          action: `integration_${nextStatus}`,
          targetType: 'connected_source',
          targetId: sourceId,
          outcome: 'success',
          details: { sourceType: existing.source_type, label: existing.label },
        },
        tx
      );
    });

    if (nextStatus === 'disconnected') {
      await this.notifier.createNotification(userId, {
        type: 'integration_disconnected',
        severity: 'warning',
        title: `Integration Disconnected: ${existing.label}`,
        message: `${existing.label} (${existing.source_type}) was disconnected and will no longer ingest events.`,
        dedupKey: `disconnect:${sourceId}:${now.slice(0, 16)}`,
        relatedId: sourceId,
      });
    }

    const sources = await this.listSources(userId);
    return sources.find((s) => s.id === sourceId) || null;
  }

  async verifyWebhookSource(sourceId, secret) {
    if (typeof secret !== 'string' || !secret.trim()) return null;
    const row = await this.db.get(
      `SELECT * FROM connected_sources WHERE id = ? AND source_type = 'webhook_feed'`,
      [sourceId]
    );
    if (!row || row.status !== 'connected' || !row.webhook_secret_hash) {
      return null;
    }
    const candidateHash = createHash('sha256').update(secret.trim()).digest('hex');
    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(row.webhook_secret_hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    await this.recordSourceSyncSuccess(row.id);
    return row;
  }

  async ingestEvent(
    userId,
    {
      sourceId = null,
      sourceType = 'manual',
      eventType = 'text',
      content,
      url = null,
      demoMode = false,
      forceRescan = false,
      dedupWindowMs = 15 * 60 * 1000,
    }
  ) {
    if (sourceId) {
      const src = await this.db.get(
        `SELECT * FROM connected_sources WHERE user_id = ? AND id = ?`,
        [userId, sourceId]
      );
      if (!src) {
        return { ok: false, status: 404, error: 'Connected source not found.' };
      }
      if (src.status !== 'connected') {
        return {
          ok: false,
          status: 409,
          error: `Source "${src.label}" is currently ${src.status} and cannot ingest events.`,
        };
      }
    }

    let normalizedMessage = '';
    let validatedUrl = null;

    if (eventType === 'url' || url) {
      const check = validateSafeExternalUrl(url || content);
      if (!check.valid) {
        return { ok: false, status: 400, error: check.error };
      }
      validatedUrl = check.normalizedUrl;
      normalizedMessage = preprocessMessage(
        content && content !== validatedUrl
          ? `${content}\nURL under inspection: ${validatedUrl}`
          : `Inspect submitted URL for phishing, impersonation, or scam indicators: ${validatedUrl}`
      );
    } else {
      normalizedMessage = preprocessMessage(content);
    }

    if (normalizedMessage.length < 5 || normalizedMessage.length > 4000) {
      return {
        ok: false,
        status: 400,
        error: 'Normalized event content must be between 5 and 4000 characters.',
      };
    }

    const contentHash = createHash('sha256')
      .update(`${sourceType}|${eventType}|${normalizedMessage}`)
      .digest('hex');

    if (!forceRescan) {
      const cutoff = new Date(Date.now() - dedupWindowMs).toISOString();
      const dup = await this.db.get(
        `SELECT id, status FROM events WHERE user_id = ? AND content_hash = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
        [userId, contentHash, cutoff]
      );

      if (dup) {
        await this.auth.recordAudit(userId, {
          actor: 'system',
          action: 'duplicate_event_prevented',
          targetType: 'event',
          targetId: dup.id,
          outcome: 'skipped',
          details: { sourceType, eventType, contentHashPrefix: contentHash.slice(0, 12) },
        });
        return {
          ok: true,
          duplicate: true,
          existingEventId: dup.id,
          message: 'Duplicate event detected within deduplication window; skipped re-ingestion.',
        };
      }
    }

    const eventId = randomUUID();
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const redactedPreview = redactSensitiveText(normalizedMessage).slice(0, 140);
    const idempotencyKey = `${userId}:${eventId}:analysis`;

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO events (id, user_id, source_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        [
          eventId,
          userId,
          sourceId,
          sourceType,
          eventType,
          contentHash,
          redactedPreview,
          JSON.stringify({
            sourceType,
            eventType,
            url: validatedUrl,
            contentLength: normalizedMessage.length,
          }),
          now,
        ]
      );

      if (sourceId) {
        await tx.run(`UPDATE connected_sources SET last_event_at = ?, updated_at = ? WHERE id = ?`, [
          now,
          now,
          sourceId,
        ]);
      }

      await tx.run(
        `INSERT INTO background_jobs
         (id, user_id, event_id, scan_id, job_type, status, attempts, max_attempts, next_run_at, last_error, idempotency_key, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'ingestion_analysis', 'queued', 0, 3, ?, NULL, ?, ?, ?, ?)`,
        [
          jobId,
          userId,
          eventId,
          now,
          idempotencyKey,
          JSON.stringify({
            message: normalizedMessage,
            sourceType,
            eventType,
            demoMode: Boolean(demoMode),
          }),
          now,
          now,
        ]
      );

      await this.auth.recordAudit(
        userId,
        {
          actor: 'system',
          action: 'event_ingested',
          targetType: 'event',
          targetId: eventId,
          outcome: 'queued',
          details: { jobId, sourceType, eventType },
        },
        tx
      );
    });

    const eventRecord = await this.getEvent(userId, eventId);
    automationBus.emitUserEvent(userId, 'event_ingested', {
      event: eventRecord,
      jobId,
    });

    return {
      ok: true,
      duplicate: false,
      event: eventRecord,
      jobId,
    };
  }

  async getEvent(userId, eventId) {
    const row = await this.db.get(
      `SELECT id, source_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at
       FROM events WHERE user_id = ? AND id = ?`,
      [userId, eventId]
    );
    if (!row) return null;
    return {
      ...row,
      payload: JSON.parse(row.payload_json || '{}'),
    };
  }

  async listEvents(userId, limit = 40) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    const rows = await this.db.all(
      `SELECT id, source_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at
       FROM events WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      [userId, safeLimit]
    );
    return rows.map((row) => ({
      ...row,
      payload: JSON.parse(row.payload_json || '{}'),
    }));
  }
}

export const ingestionService = new IngestionService();
