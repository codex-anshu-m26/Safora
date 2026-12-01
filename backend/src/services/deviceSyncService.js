import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

const CLAIM_TTL_MS = 5 * 60 * 1000;
const MAX_CLAIM_ATTEMPTS = 5;
const MAX_DEVICES = 50;
const MAX_SCANS_PER_DEVICE = 50;
const CLAIM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sha256Buffer(value) {
  return createHash('sha256').update(String(value)).digest();
}

function generateClaimCode() {
  let code = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) code += '-';
    code += CLAIM_ALPHABET[randomInt(0, CLAIM_ALPHABET.length)];
  }
  return code;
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

export class DeviceSyncService {
  constructor({ maxDevices = MAX_DEVICES, claimTtlMs = CLAIM_TTL_MS } = {}) {
    this.devices = new Map();
    this.maxDevices = maxDevices;
    this.claimTtlMs = claimTtlMs;
  }

  _pruneStaleUnclaimed(now = Date.now()) {
    for (const [id, record] of this.devices.entries()) {
      const isPendingOnly = !record.companionConnected && record.scans.length === 0;
      const claimExpired = !record.claimCodeHash || now > record.claimExpiresAtMs;
      if (isPendingOnly && claimExpired) {
        this.devices.delete(id);
      }
    }
  }

  createPairing({ deviceLabel = 'SAFORA Companion' } = {}) {
    const now = Date.now();
    this._pruneStaleUnclaimed(now);

    if (this.devices.size >= this.maxDevices) {
      // Only evict an unclaimed, scan-less pending pairing—never an active companion device
      let evictableId = null;
      for (const [id, record] of this.devices.entries()) {
        if (!record.companionConnected && record.scans.length === 0) {
          evictableId = id;
          break;
        }
      }
      if (!evictableId) {
        return {
          ok: false,
          error:
            'Maximum active paired devices reached. Disconnect an unused device before pairing a new one.',
        };
      }
      this.devices.delete(evictableId);
    }

    const deviceId = randomUUID();
    const deviceToken = randomBytes(32).toString('hex');
    const claimCode = generateClaimCode();
    const claimExpiresAt = new Date(now + this.claimTtlMs).toISOString();

    const record = {
      deviceId,
      deviceLabel,
      pairedAt: new Date(now).toISOString(),
      companionConnected: false,
      companionLabel: null,
      tokenHashes: [sha256Buffer(deviceToken)],
      claimCodeHash: sha256Buffer(claimCode),
      claimExpiresAtMs: now + this.claimTtlMs,
      claimAttempts: 0,
      scans: [],
    };

    this.devices.set(deviceId, record);

    return {
      ok: true,
      deviceId,
      deviceLabel,
      deviceToken,
      claimCode,
      claimExpiresAt,
    };
  }

  claimPairing({ deviceId, claimCode, deviceLabel = null }) {
    if (
      typeof deviceId !== 'string' ||
      !deviceId.trim() ||
      typeof claimCode !== 'string' ||
      !claimCode.trim()
    ) {
      return { ok: false, error: 'Invalid or expired pairing code.' };
    }

    const record = this.devices.get(deviceId.trim());
    if (!record || !record.claimCodeHash) {
      return { ok: false, error: 'Invalid or expired pairing code.' };
    }

    const now = Date.now();
    if (now > record.claimExpiresAtMs || record.claimAttempts >= MAX_CLAIM_ATTEMPTS) {
      record.claimCodeHash = null;
      return { ok: false, error: 'Invalid or expired pairing code.' };
    }

    const candidateHash = sha256Buffer(claimCode.trim().toUpperCase());
    if (
      candidateHash.length === record.claimCodeHash.length &&
      timingSafeEqual(candidateHash, record.claimCodeHash)
    ) {
      const companionToken = randomBytes(32).toString('hex');
      record.tokenHashes.push(sha256Buffer(companionToken));
      record.claimCodeHash = null; // Single-use only
      record.companionConnected = true;
      if (deviceLabel) {
        record.companionLabel = deviceLabel;
      }
      return {
        ok: true,
        deviceId: record.deviceId,
        deviceLabel: record.companionLabel || record.deviceLabel,
        companionToken,
      };
    }

    // Isolate failed attempts strictly to the specified deviceId
    record.claimAttempts++;
    if (record.claimAttempts >= MAX_CLAIM_ATTEMPTS) {
      record.claimCodeHash = null;
    }
    return { ok: false, error: 'Invalid or expired pairing code.' };
  }

  verifyToken(candidateToken) {
    if (typeof candidateToken !== 'string' || candidateToken.length === 0) {
      return null;
    }
    const candidateHash = sha256Buffer(candidateToken);

    for (const record of this.devices.values()) {
      for (const storedHash of record.tokenHashes) {
        if (
          candidateHash.length === storedHash.length &&
          timingSafeEqual(candidateHash, storedHash)
        ) {
          return record;
        }
      }
    }
    return null;
  }

  recordScan(deviceId, publicJob) {
    const record = this.devices.get(deviceId);
    if (!record || !publicJob) return false;

    const sanitizedReport = sanitizeFinalReportForSync(publicJob.finalReport);

    // Data minimization: do NOT store raw message text or messagePreview in synced records
    const syncedEntry = {
      id: publicJob.id,
      scanId: publicJob.id,
      source: publicJob.source || 'notification',
      sourceApp: publicJob.sourceApp || null,
      createdAt: publicJob.createdAt,
      completedAt: publicJob.completedAt || null,
      savedAt: publicJob.completedAt || publicJob.createdAt,
      status: publicJob.status,
      executionMode: publicJob.mode,
      concernLevel: sanitizedReport?.concernLevel || 'INCONCLUSIVE',
      incompleteAssessment: Boolean(sanitizedReport?.incompleteAssessment),
      messageLength: publicJob.messageLength || 0,
      agentStatuses: {
        detective: publicJob.agents?.detective?.status || 'pending',
        evidence: publicJob.agents?.evidence?.status || 'pending',
        guardian: publicJob.agents?.guardian?.status || 'pending',
      },
      toolCount: Array.isArray(publicJob.toolTraces) ? publicJob.toolTraces.length : 0,
      reviewRoundsCount: Array.isArray(publicJob.reviewRounds) ? publicJob.reviewRounds.length : 0,
      error: publicJob.error ? redactSensitiveText(publicJob.error) : null,
      finalReport: sanitizedReport,
    };

    record.scans = [
      syncedEntry,
      ...record.scans.filter((s) => s.id !== syncedEntry.id),
    ].slice(0, MAX_SCANS_PER_DEVICE);

    return true;
  }

  listScans(candidateToken, { source = null, concernLevel = null, limit = 30 } = {}) {
    const record = this.verifyToken(candidateToken);
    if (!record) return null;

    let items = record.scans;
    if (source && source !== 'all') {
      items = items.filter((s) => s.source === source);
    }
    if (concernLevel && concernLevel !== 'ALL') {
      items = items.filter((s) => s.concernLevel === concernLevel);
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), MAX_SCANS_PER_DEVICE);

    return {
      deviceId: record.deviceId,
      deviceLabel: record.companionLabel || record.deviceLabel,
      pairedAt: record.pairedAt,
      companionConnected: record.companionConnected,
      totalStored: record.scans.length,
      scans: items.slice(0, safeLimit),
    };
  }

  disconnect(candidateToken) {
    const record = this.verifyToken(candidateToken);
    if (!record) return false;
    record.scans = [];
    record.tokenHashes = [];
    record.claimCodeHash = null;
    this.devices.delete(record.deviceId);
    return true;
  }
}

export const deviceSyncService = new DeviceSyncService();
