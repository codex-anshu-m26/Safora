import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';

const CLAIM_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_CLAIM_ATTEMPTS = 5;
const MAX_DEVICES = 50;
const MAX_SCANS_PER_DEVICE = 50;
const CLAIM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function timingSafeEqualHex(candidatePlaintext, storedHex) {
  if (typeof candidatePlaintext !== 'string' || typeof storedHex !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(storedHex)) return false;
  const candidateBuf = createHash('sha256').update(candidatePlaintext).digest();
  const storedBuf = Buffer.from(storedHex, 'hex');
  return candidateBuf.length === storedBuf.length && timingSafeEqual(candidateBuf, storedBuf);
}

function generateClaimCode() {
  let code = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) code += '-';
    code += CLAIM_ALPHABET[randomInt(0, CLAIM_ALPHABET.length)];
  }
  return code;
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function redactSensitiveText(text) {
  if (typeof text !== 'string') return '';
  return text
    // Mask email addresses
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    // Mask OTP / PIN / verification codes next to keywords
    .replace(
      /\b(otp|one[- ]time password|passcode|pin|cvv|verification code|code)\s*(?:is|:|#|-)?\s*\d{4,8}\b/gi,
      '$1 [REDACTED_CODE]'
    )
    // Mask card / bank / Aadhaar / phone-like digit sequences (9+ digits allowing spaces/hyphens)
    .replace(/(?:\+?\d[\d\s-]{7,}\d)/g, (match) => {
      const digitsOnly = match.replace(/\D/g, '');
      return digitsOnly.length >= 9 ? '[REDACTED_NUMBER]' : match;
    });
}

function sanitizeFinalReportForSync(finalReport) {
  if (!finalReport) return null;

  return {
    scanId: finalReport.scanId,
    createdAt: finalReport.createdAt,
    completedAt: finalReport.completedAt,
    executionMode: finalReport.executionMode,
    source: finalReport.source || 'notification',
    sourceApp: finalReport.sourceApp || null,
    modelUsed: finalReport.modelUsed,
    incompleteAssessment: Boolean(finalReport.incompleteAssessment),
    incompleteReason: finalReport.incompleteReason || null,
    concernLevel: finalReport.concernLevel || 'INCONCLUSIVE',
    messageSummary: redactSensitiveText(finalReport.messageSummary || ''),
    warningSignals: (finalReport.warningSignals || []).map((sig) => ({
      name: sig.name,
      severity: sig.severity,
      explanation: redactSensitiveText(sig.explanation || ''),
      supportingExcerpt: sig.supportingExcerpt
        ? redactSensitiveText(sig.supportingExcerpt)
        : null,
      source: sig.source,
    })),
    evidenceQuotes: (finalReport.evidenceQuotes || []).map((q) => redactSensitiveText(q)),
    factsVsInterpretations: {
      directlyObserved: (finalReport.factsVsInterpretations?.directlyObserved || []).map((v) =>
        redactSensitiveText(v)
      ),
      inferred: (finalReport.factsVsInterpretations?.inferred || []).map((v) =>
        redactSensitiveText(v)
      ),
      unverified: (finalReport.factsVsInterpretations?.unverified || []).map((v) =>
        redactSensitiveText(v)
      ),
    },
    missingInformation: (finalReport.missingInformation || []).map((v) =>
      redactSensitiveText(v)
    ),
    guardianReview: finalReport.guardianReview
      ? {
          verdict: finalReport.guardianReview.verdict,
          critique: redactSensitiveText(finalReport.guardianReview.critique || ''),
          corrections: (finalReport.guardianReview.corrections || []).map((c) =>
            redactSensitiveText(c)
          ),
          reviewRoundsCount: finalReport.guardianReview.reviewRoundsCount,
        }
      : null,
    safetyRecommendations: finalReport.safetyRecommendations || [],
    safeNextSteps: finalReport.safeNextSteps || [],
    transparency: finalReport.transparency
      ? {
          verified: (finalReport.transparency.verified || []).map((v) => redactSensitiveText(v)),
          inferred: (finalReport.transparency.inferred || []).map((v) => redactSensitiveText(v)),
          unknownOrUncertain: (finalReport.transparency.unknownOrUncertain || []).map((v) =>
            redactSensitiveText(v)
          ),
          uncertaintyNotes: (finalReport.transparency.uncertaintyNotes || []).map((v) =>
            redactSensitiveText(v)
          ),
          limitations: finalReport.transparency.limitations || [],
        }
      : null,
    limitations: finalReport.limitations || [],
  };
}

function hydrateSyncedScanRow(row) {
  return {
    id: row.scan_id,
    scanId: row.scan_id,
    source: row.source,
    sourceApp: row.source_app || null,
    createdAt: row.created_at,
    completedAt: row.completed_at || null,
    savedAt: row.saved_at,
    status: row.status,
    executionMode: row.execution_mode,
    concernLevel: row.concern_level,
    incompleteAssessment: Boolean(row.incomplete_assessment),
    messageLength: Number(row.message_length || 0),
    agentStatuses: safeJsonParse(row.agent_statuses_json, {
      detective: 'pending',
      evidence: 'pending',
      guardian: 'pending',
    }),
    toolCount: Number(row.tool_count || 0),
    reviewRoundsCount: Number(row.review_rounds_count || 0),
    error: row.error || null,
    finalReport: safeJsonParse(row.final_report_json, null),
  };
}

export class DeviceSyncService {
  constructor({
    db = null,
    maxDevices = MAX_DEVICES,
    claimTtlMs = CLAIM_TTL_MS,
    tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
    maxScansPerDevice = MAX_SCANS_PER_DEVICE,
  } = {}) {
    this._explicitDb = db ? resolveAsyncDatabase(db) : null;
    this.maxDevices = maxDevices;
    this.claimTtlMs = claimTtlMs;
    this.tokenTtlMs = tokenTtlMs;
    this.maxScansPerDevice = maxScansPerDevice;
    this._deviceWriteQueues = new Map();
  }

  get db() {
    return this._explicitDb || resolveAsyncDatabase(null);
  }

  set db(value) {
    this._explicitDb = value ? resolveAsyncDatabase(value) : null;
  }

  setRuntimeDb(runtimeDb) {
    this._explicitDb = runtimeDb ? resolveAsyncDatabase(runtimeDb) : null;
  }

  _enqueueDeviceWrite(deviceId, task) {
    const prev = this._deviceWriteQueues.get(deviceId) || Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.catch(() => {});
    this._deviceWriteQueues.set(deviceId, tail);
    tail.finally(() => {
      if (this._deviceWriteQueues.get(deviceId) === tail) {
        this._deviceWriteQueues.delete(deviceId);
      }
    });
    return next;
  }

  async flushPendingWrites() {
    const pending = [...this._deviceWriteQueues.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  async createPairing({ deviceLabel = 'SAFORA Companion', workspaceId = null } = {}) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const claimExpiresAt = new Date(nowMs + this.claimTtlMs).toISOString();
    const tokenExpiresAt =
      this.tokenTtlMs === null || this.tokenTtlMs === undefined
        ? null
        : new Date(nowMs + Number(this.tokenTtlMs)).toISOString();

    const scopedWorkspaceId =
      typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;

    const deviceId = randomUUID();
    const tokenId = randomUUID();
    const deviceToken = randomBytes(32).toString('hex');
    const claimCode = generateClaimCode();
    const tokenHash = sha256Hex(deviceToken);
    const claimCodeHash = sha256Hex(claimCode);

    return this.db.withTransaction(async (tx) => {
      const wsClause = scopedWorkspaceId ? 'd.workspace_id = ?' : 'd.workspace_id IS NULL';
      const wsParams = scopedWorkspaceId ? [scopedWorkspaceId] : [];

      // Prune stale unclaimed pairings with no synced scans in the same workspace scope
      const staleRows = await tx.all(
        `SELECT d.id FROM device_pairings d
         WHERE ${wsClause}
           AND d.companion_connected = 0
           AND (d.claim_code_hash IS NULL OR d.claim_expires_at <= ?)
           AND NOT EXISTS (SELECT 1 FROM device_synced_scans s WHERE s.device_id = d.id)`,
        [...wsParams, nowIso]
      );
      for (const r of staleRows) {
        await tx.run(`DELETE FROM device_pairings WHERE id = ?`, [r.id]);
      }

      const countRow = await tx.get(
        `SELECT COUNT(*) AS cnt FROM device_pairings d WHERE ${wsClause}`,
        wsParams
      );
      if (Number(countRow?.cnt || 0) >= this.maxDevices) {
        // Only evict an unclaimed, scan-less pending pairing in the same scope
        const evictable = await tx.get(
          `SELECT d.id FROM device_pairings d
           WHERE ${wsClause}
             AND d.companion_connected = 0
             AND NOT EXISTS (SELECT 1 FROM device_synced_scans s WHERE s.device_id = d.id)
           ORDER BY d.paired_at ASC
           LIMIT 1`,
          wsParams
        );
        if (!evictable) {
          return {
            ok: false,
            error:
              'Maximum active paired devices reached. Disconnect an unused device before pairing a new one.',
          };
        }
        await tx.run(`DELETE FROM device_pairings WHERE id = ?`, [evictable.id]);
      }

      await tx.run(
        `INSERT INTO device_pairings
         (id, workspace_id, device_label, companion_label, companion_connected, claim_code_hash, claim_expires_at, claim_attempts, paired_at, updated_at)
         VALUES (?, ?, ?, NULL, 0, ?, ?, 0, ?, ?)`,
        [deviceId, scopedWorkspaceId, deviceLabel, claimCodeHash, claimExpiresAt, nowIso, nowIso]
      );

      await tx.run(
        `INSERT INTO device_tokens
         (id, device_id, workspace_id, token_hash, token_role, created_at, expires_at, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, 'owner', ?, ?, NULL, NULL)`,
        [tokenId, deviceId, scopedWorkspaceId, tokenHash, nowIso, tokenExpiresAt]
      );

      return {
        ok: true,
        deviceId,
        workspaceId: scopedWorkspaceId,
        deviceLabel,
        deviceToken,
        claimCode,
        claimExpiresAt,
      };
    });
  }

  async claimPairing({ deviceId, claimCode, deviceLabel = null, workspaceId = null }) {
    if (
      typeof deviceId !== 'string' ||
      !deviceId.trim() ||
      typeof claimCode !== 'string' ||
      !claimCode.trim()
    ) {
      return { ok: false, error: 'Invalid or expired pairing code.' };
    }

    const trimmedId = deviceId.trim();
    const normalizedCode = claimCode.trim().toUpperCase();
    const scopedWorkspaceId =
      typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;

    return this.db.withTransaction(async (tx) => {
      const lockClause = this.db.driver === 'postgres' ? ' FOR UPDATE' : '';
      const row = scopedWorkspaceId
        ? await tx.get(
            `SELECT * FROM device_pairings WHERE id = ? AND workspace_id = ?${lockClause}`,
            [trimmedId, scopedWorkspaceId]
          )
        : await tx.get(`SELECT * FROM device_pairings WHERE id = ?${lockClause}`, [trimmedId]);

      if (!row || !row.claim_code_hash) {
        return { ok: false, error: 'Invalid or expired pairing code.' };
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const claimExpired =
        !row.claim_expires_at || Date.parse(row.claim_expires_at) <= nowMs;
      const attempts = Number(row.claim_attempts || 0);

      if (claimExpired || attempts >= MAX_CLAIM_ATTEMPTS) {
        await tx.run(
          `UPDATE device_pairings SET claim_code_hash = NULL, updated_at = ? WHERE id = ?`,
          [nowIso, row.id]
        );
        return { ok: false, error: 'Invalid or expired pairing code.' };
      }

      if (timingSafeEqualHex(normalizedCode, row.claim_code_hash)) {
        const companionToken = randomBytes(32).toString('hex');
        const companionTokenHash = sha256Hex(companionToken);
        const tokenExpiresAt =
          this.tokenTtlMs === null || this.tokenTtlMs === undefined
            ? null
            : new Date(nowMs + Number(this.tokenTtlMs)).toISOString();

        const consumed = await tx.run(
          `UPDATE device_pairings
           SET claim_code_hash = NULL,
               companion_connected = 1,
               companion_label = COALESCE(?, companion_label),
               updated_at = ?
           WHERE id = ?
             AND claim_code_hash = ?
             AND claim_attempts < ?`,
          [
            deviceLabel || null,
            nowIso,
            row.id,
            row.claim_code_hash,
            MAX_CLAIM_ATTEMPTS,
          ]
        );
        if (!consumed.changes) {
          return { ok: false, error: 'Invalid or expired pairing code.' };
        }

        await tx.run(
          `INSERT INTO device_tokens
           (id, device_id, workspace_id, token_hash, token_role, created_at, expires_at, revoked_at, last_used_at)
           VALUES (?, ?, ?, ?, 'companion', ?, ?, NULL, NULL)`,
          [
            randomUUID(),
            row.id,
            row.workspace_id || null,
            companionTokenHash,
            nowIso,
            tokenExpiresAt,
          ]
        );

        return {
          ok: true,
          deviceId: row.id,
          workspaceId: row.workspace_id || null,
          deviceLabel: deviceLabel || row.companion_label || row.device_label,
          companionToken,
        };
      }

      const nextAttempts = attempts + 1;
      await tx.run(
        `UPDATE device_pairings
         SET claim_attempts = ?,
             claim_code_hash = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          nextAttempts,
          nextAttempts >= MAX_CLAIM_ATTEMPTS ? null : row.claim_code_hash,
          nowIso,
          row.id,
        ]
      );
      return { ok: false, error: 'Invalid or expired pairing code.' };
    });
  }

  async verifyToken(candidateToken, { workspaceId = null } = {}) {
    if (typeof candidateToken !== 'string' || candidateToken.length === 0) {
      return null;
    }

    const candidateHashHex = sha256Hex(candidateToken);
    const scopedWorkspaceId =
      typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;

    const row = scopedWorkspaceId
      ? await this.db.get(
          `SELECT t.id AS token_id, t.device_id, t.workspace_id, t.token_hash, t.token_role, t.expires_at, t.revoked_at,
                  d.device_label, d.companion_label, d.companion_connected, d.paired_at, d.workspace_id AS pairing_workspace_id
           FROM device_tokens t
           JOIN device_pairings d ON d.id = t.device_id
           WHERE t.token_hash = ? AND d.workspace_id = ?`,
          [candidateHashHex, scopedWorkspaceId]
        )
      : await this.db.get(
          `SELECT t.id AS token_id, t.device_id, t.workspace_id, t.token_hash, t.token_role, t.expires_at, t.revoked_at,
                  d.device_label, d.companion_label, d.companion_connected, d.paired_at, d.workspace_id AS pairing_workspace_id
           FROM device_tokens t
           JOIN device_pairings d ON d.id = t.device_id
           WHERE t.token_hash = ?`,
          [candidateHashHex]
        );

    if (!row || row.revoked_at) {
      return null;
    }

    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }

    if (!timingSafeEqualHex(candidateToken, row.token_hash)) {
      return null;
    }

    const nowIso = new Date().toISOString();
    await this.db
      .run(`UPDATE device_tokens SET last_used_at = ? WHERE id = ?`, [nowIso, row.token_id])
      .catch(() => {});

    return {
      deviceId: row.device_id,
      workspaceId: row.pairing_workspace_id || row.workspace_id || null,
      deviceLabel: row.companion_label || row.device_label,
      ownerLabel: row.device_label,
      companionLabel: row.companion_label || null,
      companionConnected: Boolean(row.companion_connected),
      pairedAt: row.paired_at,
      tokenRole: row.token_role,
      tokenId: row.token_id,
    };
  }

  async listDevicesForWorkspace(workspaceId) {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      return [];
    }
    const cleanWs = workspaceId.trim();
    const rows = await this.db.all(
      `SELECT d.id, d.workspace_id, d.device_label, d.companion_label, d.companion_connected,
              d.claim_expires_at, d.paired_at, d.updated_at,
              (SELECT COUNT(*) FROM device_synced_scans s WHERE s.device_id = d.id AND s.workspace_id = ?) AS scan_count
       FROM device_pairings d
       WHERE d.workspace_id = ?
       ORDER BY d.paired_at DESC`,
      [cleanWs, cleanWs]
    );

    return rows.map((r) => ({
      deviceId: r.id,
      workspaceId: r.workspace_id,
      deviceLabel: r.companion_label || r.device_label,
      ownerLabel: r.device_label,
      companionLabel: r.companion_label || null,
      companionConnected: Boolean(r.companion_connected),
      claimExpiresAt: r.claim_expires_at || null,
      pairedAt: r.paired_at,
      updatedAt: r.updated_at,
      scanCount: Number(r.scan_count || 0),
    }));
  }

  async recordScan(deviceId, publicJob) {
    if (typeof deviceId !== 'string' || !deviceId.trim() || !publicJob?.id) {
      return false;
    }
    const cleanDeviceId = deviceId.trim();

    return this._enqueueDeviceWrite(cleanDeviceId, async () => {
      return this.db.withTransaction(async (tx) => {
        const pairing = await tx.get(
          `SELECT id, workspace_id FROM device_pairings WHERE id = ?`,
          [cleanDeviceId]
        );
        if (!pairing) return false;

        const sanitizedReport = sanitizeFinalReportForSync(publicJob.finalReport);
        const nowIso = new Date().toISOString();
        const savedAt = publicJob.completedAt || publicJob.createdAt || nowIso;

        const agentStatusesJson = JSON.stringify({
          detective: publicJob.agents?.detective?.status || 'pending',
          evidence: publicJob.agents?.evidence?.status || 'pending',
          guardian: publicJob.agents?.guardian?.status || 'pending',
        });
        const redactedError = publicJob.error ? redactSensitiveText(publicJob.error) : null;
        const concernLevel = sanitizedReport?.concernLevel || 'INCONCLUSIVE';
        const incompleteAssessment = sanitizedReport?.incompleteAssessment ? 1 : 0;
        const finalReportJson = sanitizedReport ? JSON.stringify(sanitizedReport) : null;

        await tx.run(
          `INSERT INTO device_synced_scans
           (id, device_id, workspace_id, scan_id, source, source_app, status, execution_mode,
            concern_level, incomplete_assessment, message_length, agent_statuses_json,
            tool_count, review_rounds_count, error, final_report_json,
            created_at, completed_at, saved_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(device_id, scan_id) DO UPDATE SET
             status = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.status
               ELSE excluded.status
             END,
             concern_level = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.concern_level
               ELSE excluded.concern_level
             END,
             incomplete_assessment = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.incomplete_assessment
               ELSE excluded.incomplete_assessment
             END,
             agent_statuses_json = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.agent_statuses_json
               ELSE excluded.agent_statuses_json
             END,
             tool_count = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.tool_count
               ELSE excluded.tool_count
             END,
             review_rounds_count = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.review_rounds_count
               ELSE excluded.review_rounds_count
             END,
             error = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.error
               ELSE excluded.error
             END,
             final_report_json = COALESCE(excluded.final_report_json, device_synced_scans.final_report_json),
             completed_at = COALESCE(excluded.completed_at, device_synced_scans.completed_at),
             saved_at = CASE
               WHEN device_synced_scans.status IN ('completed', 'failed')
                 AND excluded.status IN ('queued', 'running')
               THEN device_synced_scans.saved_at
               ELSE excluded.saved_at
             END,
             updated_at = excluded.updated_at`,
          [
            randomUUID(),
            cleanDeviceId,
            pairing.workspace_id || null,
            publicJob.id,
            publicJob.source || 'notification',
            publicJob.sourceApp || null,
            publicJob.status,
            publicJob.mode || 'demo',
            concernLevel,
            incompleteAssessment,
            Number(publicJob.messageLength || 0),
            agentStatusesJson,
            Array.isArray(publicJob.toolTraces) ? publicJob.toolTraces.length : 0,
            Array.isArray(publicJob.reviewRounds) ? publicJob.reviewRounds.length : 0,
            redactedError,
            finalReportJson,
            publicJob.createdAt || nowIso,
            publicJob.completedAt || null,
            savedAt,
            nowIso,
          ]
        );

        // Enforce per-device MAX_SCANS_PER_DEVICE cap cleanly
        const keepRows = await tx.all(
          `SELECT id FROM device_synced_scans
           WHERE device_id = ?
           ORDER BY saved_at DESC, created_at DESC, id DESC`,
          [cleanDeviceId]
        );
        if (keepRows.length > this.maxScansPerDevice) {
          for (const extra of keepRows.slice(this.maxScansPerDevice)) {
            await tx.run(`DELETE FROM device_synced_scans WHERE id = ?`, [extra.id]);
          }
        }

        return true;
      });
    });
  }

  async _queryDeviceScans({ device, source = null, concernLevel = null, limit = 30 }) {
    const clauses = ['device_id = ?'];
    const params = [device.deviceId];

    if (device.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(device.workspaceId);
    }

    const totalRow = await this.db.get(
      `SELECT COUNT(*) AS cnt FROM device_synced_scans WHERE ${clauses.join(' AND ')}`,
      params
    );

    if (source && source !== 'all') {
      clauses.push('source = ?');
      params.push(source);
    }
    if (concernLevel && concernLevel !== 'ALL') {
      clauses.push('concern_level = ?');
      params.push(concernLevel);
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), this.maxScansPerDevice);
    const rows = await this.db.all(
      `SELECT * FROM device_synced_scans
       WHERE ${clauses.join(' AND ')}
       ORDER BY saved_at DESC, created_at DESC
       LIMIT ?`,
      [...params, safeLimit]
    );

    return {
      deviceId: device.deviceId,
      workspaceId: device.workspaceId || null,
      deviceLabel: device.deviceLabel,
      pairedAt: device.pairedAt,
      companionConnected: device.companionConnected,
      totalStored: Number(totalRow?.cnt || 0),
      scans: rows.map(hydrateSyncedScanRow),
    };
  }

  async listScans(candidateToken, { workspaceId = null, source = null, concernLevel = null, limit = 30 } = {}) {
    const device = await this.verifyToken(candidateToken, { workspaceId });
    if (!device) return null;
    return this._queryDeviceScans({ device, source, concernLevel, limit });
  }

  async listScansForWorkspaceDevice({
    deviceId,
    workspaceId,
    source = null,
    concernLevel = null,
    limit = 30,
  }) {
    if (
      typeof deviceId !== 'string' ||
      !deviceId.trim() ||
      typeof workspaceId !== 'string' ||
      !workspaceId.trim()
    ) {
      return null;
    }

    const row = await this.db.get(
      `SELECT * FROM device_pairings WHERE id = ? AND workspace_id = ?`,
      [deviceId.trim(), workspaceId.trim()]
    );
    if (!row) return null;

    return this._queryDeviceScans({
      device: {
        deviceId: row.id,
        workspaceId: row.workspace_id,
        deviceLabel: row.companion_label || row.device_label,
        pairedAt: row.paired_at,
        companionConnected: Boolean(row.companion_connected),
      },
      source,
      concernLevel,
      limit,
    });
  }

  async disconnect(candidateToken, { workspaceId = null } = {}) {
    const device = await this.verifyToken(candidateToken, { workspaceId });
    if (!device) return false;

    const nowIso = new Date().toISOString();
    return this.db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`,
        [nowIso, device.deviceId]
      );
      const res = device.workspaceId
        ? await tx.run(`DELETE FROM device_pairings WHERE id = ? AND workspace_id = ?`, [
            device.deviceId,
            device.workspaceId,
          ])
        : await tx.run(`DELETE FROM device_pairings WHERE id = ?`, [device.deviceId]);
      return res.changes > 0;
    });
  }

  async disconnectDeviceForWorkspace({ deviceId, workspaceId }) {
    if (
      typeof deviceId !== 'string' ||
      !deviceId.trim() ||
      typeof workspaceId !== 'string' ||
      !workspaceId.trim()
    ) {
      return false;
    }

    const nowIso = new Date().toISOString();
    return this.db.withTransaction(async (tx) => {
      const existing = await tx.get(
        `SELECT id FROM device_pairings WHERE id = ? AND workspace_id = ?`,
        [deviceId.trim(), workspaceId.trim()]
      );
      if (!existing) return false;

      await tx.run(
        `UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND workspace_id = ?`,
        [nowIso, existing.id, workspaceId.trim()]
      );
      const res = await tx.run(
        `DELETE FROM device_pairings WHERE id = ? AND workspace_id = ?`,
        [existing.id, workspaceId.trim()]
      );
      return res.changes > 0;
    });
  }
}

export const deviceSyncService = new DeviceSyncService();
