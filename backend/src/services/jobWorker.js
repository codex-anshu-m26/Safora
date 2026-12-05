import { randomUUID } from 'node:crypto';
import { defaultDb } from '../db/database.js';
import { getDatabaseConfig } from '../db/databaseConfig.js';
import { orchestrator } from '../orchestrator/orchestrator.js';
import { executeRegisteredTool } from '../tools/toolRegistry.js';
import { evaluatePolicy } from './policyEngine.js';
import { responseExecutor } from './responseExecutor.js';
import { notificationService } from './notificationService.js';
import { workspaceAuthService } from './workspaceAuthService.js';
import { ingestionService } from './ingestionService.js';
import { dbMaintenance } from './dbMaintenance.js';
import { automationBus } from './automationBus.js';
import { getGeminiConfig, geminiClient } from './geminiService.js';
import { redactSensitiveText } from './deviceSyncService.js';
import { logEvent } from '../utils/logger.js';

export class BackgroundJobWorker {
  constructor({
    db = defaultDb,
    orch = orchestrator,
    executor = responseExecutor,
    notifier = notificationService,
    auth = workspaceAuthService,
    ingestion = ingestionService,
    maintenance = dbMaintenance,
    gemini = geminiClient,
    workerId = `safora-worker-${process.pid}-${randomUUID().slice(0, 6)}`,
    pollIntervalMs = 1500,
    schedulerIntervalMs = 10000,
    baseRetryDelayMs = 2000,
    defaultJobTimeoutMs = 45000,
    maxConcurrentPerUser = 2,
    maxConcurrentInvestigations = Number(process.env.MAX_CONCURRENT_INVESTIGATIONS || 3),
    maxCircuitDeferrals = Number(process.env.MAX_CIRCUIT_DEFERRALS || 4),
  } = {}) {
    this.db = db;
    this.orch = orch;
    this.executor = executor;
    this.notifier = notifier;
    this.auth = auth;
    this.ingestion = ingestion;
    this.maintenance = maintenance;
    this.geminiClient = gemini;
    this.geminiClient?.attachDb?.(this.db);
    this.workerId = workerId;
    this.pollIntervalMs = pollIntervalMs;
    this.schedulerIntervalMs = schedulerIntervalMs;
    this.baseRetryDelayMs = baseRetryDelayMs;
    this.defaultJobTimeoutMs = defaultJobTimeoutMs;
    this.maxConcurrentPerUser = maxConcurrentPerUser;
    this.maxConcurrentInvestigations = Math.max(1, Number(maxConcurrentInvestigations) || 3);
    this.maxCircuitDeferrals = Math.max(0, Number(maxCircuitDeferrals) || 0);

    this.startedAt = new Date().toISOString();
    this.processedTotal = 0;
    this.failedTotal = 0;
    this.lastError = null;
    this.pollTimer = null;
    this.schedulerTimer = null;
    this.activeJobs = new Set();
    this.activeEventIds = new Set();
    this.inFlightPromises = new Set();
    this.stopping = false;
    this.role = 'all';
    this._isPolling = false;
    this._isScheduling = false;
    this.schedulerLockTtlMs = Math.max(5000, Number(process.env.SCHEDULER_LOCK_TTL_MS || 25000));
    this.staleHeartbeatMs = Math.max(15000, Number(process.env.WORKER_STALE_MS || 60000));
  }

  tryAcquireSchedulerLock(
    lockName = 'safora-global-scheduler',
    ttlMs = this.schedulerLockTtlMs,
    nowMs = Date.now()
  ) {
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + Math.max(1000, ttlMs)).toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO scheduler_locks (lock_name, owner_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lock_name) DO UPDATE SET
           owner_id = excluded.owner_id,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at
         WHERE scheduler_locks.owner_id = excluded.owner_id
            OR scheduler_locks.expires_at <= ?`
      )
      .run(lockName, this.workerId, nowIso, expiresIso, nowIso);
    return Number(res?.changes || 0) > 0;
  }

  _upsertHeartbeat(status = 'running', lastError = this.lastError) {
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO worker_heartbeats
           (worker_id, status, started_at, last_heartbeat_at, active_jobs_count, processed_total, failed_total, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(worker_id) DO UPDATE SET
             status = excluded.status,
             last_heartbeat_at = excluded.last_heartbeat_at,
             active_jobs_count = excluded.active_jobs_count,
             processed_total = excluded.processed_total,
             failed_total = excluded.failed_total,
             last_error = excluded.last_error`
        )
        .run(
          this.workerId,
          status,
          this.startedAt,
          now,
          this.activeJobs.size,
          this.processedTotal,
          this.failedTotal,
          lastError
        );
    } catch {
      // Ignore heartbeat write error if DB is closing during shutdown
    }
  }

  recoverInterruptedJobs() {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE background_jobs
         SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE status = 'running'`
      )
      .run(now);
    const count = Number(res.changes || 0);
    if (count > 0) {
      logEvent('info', 'worker', 'recovered_interrupted_jobs', { count, workerId: this.workerId });
    }
    return count;
  }

  reclaimExpiredLeases() {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE background_jobs
         SET status = 'retrying', lease_owner = NULL, lease_expires_at = NULL,
             last_error = COALESCE(last_error, 'Job lease expired before completion'),
             next_run_at = ?, updated_at = ?
         WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`
      )
      .run(now, now, now);
    const count = Number(res.changes || 0);
    if (count > 0) {
      logEvent('warn', 'worker', 'reclaimed_expired_leases', { count, workerId: this.workerId });
    }
    return count;
  }

  start({ role = process.env.WORKER_ROLE || 'all' } = {}) {
    const normalizedRole = ['worker', 'scheduler', 'all'].includes(role) ? role : 'all';
    this.role = normalizedRole;
    const runPoll = normalizedRole === 'all' || normalizedRole === 'worker';
    const runScheduler = normalizedRole === 'all' || normalizedRole === 'scheduler';

    this.stopping = false;
    this.startedAt = new Date().toISOString();
    if (runPoll) {
      this.recoverInterruptedJobs();
    }
    this._upsertHeartbeat('running');

    if (runPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this._upsertHeartbeat('running');
        if (this._isPolling) return;
        this.processDueJobs().catch((err) => {
          this.lastError = err?.message || 'Poll error';
          this._upsertHeartbeat('running', this.lastError);
          logEvent('error', 'worker', 'poll_error', { error: this.lastError });
        });
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    if (runScheduler && !this.schedulerTimer) {
      this.schedulerTimer = setInterval(async () => {
        if (this._isScheduling) return;
        this._isScheduling = true;
        try {
          this._upsertHeartbeat('running');
          await this.runScheduledMonitoringTick();
          await this.notifier.processPendingDeliveries().catch(() => {});
          this.maintenance.pruneExpiredAcrossWorkspaces();
        } catch (err) {
          this.lastError = err?.message || 'Scheduler error';
          logEvent('error', 'scheduler', 'tick_error', { error: this.lastError });
        } finally {
          this._isScheduling = false;
        }
      }, this.schedulerIntervalMs);
      this.schedulerTimer.unref?.();
    }

    logEvent('info', 'worker', 'started', { workerId: this.workerId, role: this.role });
  }

  async stop(graceMs = 5000) {
    this.stopping = true;
    this._upsertHeartbeat('stopping');

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise((r) => setTimeout(r, graceMs)),
      ]);
    }

    this._upsertHeartbeat('stopped');
    logEvent('info', 'worker', 'stopped', {
      workerId: this.workerId,
      processedTotal: this.processedTotal,
      failedTotal: this.failedTotal,
    });
  }

  getWorkerHealth() {
    const rows = this.db
      .prepare(`SELECT * FROM worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 10`)
      .all();
    const schedulerLocks = this.db
      .prepare(`SELECT * FROM scheduler_locks ORDER BY expires_at DESC LIMIT 5`)
      .all();
    const nowMs = Date.now();
    const staleWorkers = rows.filter(
      (row) =>
        row.status === 'running' &&
        Number.isFinite(Date.parse(row.last_heartbeat_at)) &&
        nowMs - Date.parse(row.last_heartbeat_at) > this.staleHeartbeatMs
    );
    return {
      currentWorkerId: this.workerId,
      role: this.role,
      databaseDriver: getDatabaseConfig().driver,
      embeddedRunning: Boolean(this.pollTimer || this.schedulerTimer) && !this.stopping,
      pollRunning: Boolean(this.pollTimer) && !this.stopping,
      schedulerRunning: Boolean(this.schedulerTimer) && !this.stopping,
      maxConcurrentInvestigations: this.maxConcurrentInvestigations,
      staleWorkersCount: staleWorkers.length,
      staleWorkers,
      schedulerLocks,
      workers: rows,
      provider: this.geminiClient?.getStatus?.() || null,
    };
  }

  async processDueJobs(agentOverrides = null) {
    if (this.stopping || this._isPolling) return 0;
    this._isPolling = true;
    try {

    this.reclaimExpiredLeases();
    const now = new Date().toISOString();
    const candidates = this.db
      .prepare(
        `SELECT * FROM background_jobs
         WHERE status IN ('queued', 'retrying') AND next_run_at <= ?
         ORDER BY created_at ASC LIMIT 12`
      )
      .all(now);

    let processed = 0;
    const batch = [];

    for (const jobRow of candidates) {
      if (this.activeJobs.size >= this.maxConcurrentInvestigations) break;
      if (this.activeJobs.has(jobRow.id)) continue;
      if (jobRow.event_id && this.activeEventIds.has(jobRow.event_id)) continue;

      const runningForUser = this.db
        .prepare(
          `SELECT COUNT(*) as cnt FROM background_jobs WHERE user_id = ? AND status = 'running'`
        )
        .get(jobRow.user_id);

      if (Number(runningForUser?.cnt || 0) >= this.maxConcurrentPerUser) {
        continue;
      }

      const nextAttempt = Number(jobRow.attempts || 0) + 1;
      const customJobTimeout =
        jobRow.timeout_ms && Number(jobRow.timeout_ms) !== 45000 ? Number(jobRow.timeout_ms) : null;
      const timeoutMs = customJobTimeout ?? this.defaultJobTimeoutMs;
      const leaseExpiresAt = new Date(Date.now() + timeoutMs).toISOString();

      // Atomic lease claim
      const claimRes = this.db
        .prepare(
          `UPDATE background_jobs
           SET status = 'running', attempts = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status IN ('queued', 'retrying')`
        )
        .run(nextAttempt, this.workerId, leaseExpiresAt, now, jobRow.id);

      if (!claimRes.changes) continue;

      this.activeJobs.add(jobRow.id);
      if (jobRow.event_id) this.activeEventIds.add(jobRow.event_id);
      processed++;

      const p = this._runJobWithTimeout(jobRow, nextAttempt, timeoutMs, agentOverrides).finally(() => {
        this.activeJobs.delete(jobRow.id);
        if (jobRow.event_id) this.activeEventIds.delete(jobRow.event_id);
        this.inFlightPromises.delete(p);
        this._upsertHeartbeat(this.stopping ? 'stopping' : 'running');
      });

      this.inFlightPromises.add(p);
      batch.push(p);
    }

      await Promise.all(batch);
      return processed;
    } finally {
      this._isPolling = false;
    }
  }

  async _runJobWithTimeout(jobRow, nextAttempt, timeoutMs, agentOverrides) {
    let timer = null;
    try {
      await Promise.race([
        this._executeSingleJob(jobRow, nextAttempt, agentOverrides),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Background job exceeded timeout (${timeoutMs}ms)`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      this.processedTotal++;
    } catch (err) {
      this.failedTotal++;
      this.lastError = err?.message || 'Job execution failed';
      await this._handleJobFailure(jobRow, nextAttempt, this.lastError);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _executeSingleJob(jobRow, nextAttempt, agentOverrides = null) {
    const now = new Date().toISOString();

    // Idempotency guard: if an investigation for this event already finalized, complete cleanly
    if (jobRow.event_id) {
      const existingInv = this.db
        .prepare(
          `SELECT id FROM investigations WHERE user_id = ? AND event_id = ? AND status IN ('completed', 'incomplete')`
        )
        .get(jobRow.user_id, jobRow.event_id);
      if (existingInv) {
        this.db
          .prepare(
            `UPDATE background_jobs
             SET status = 'completed', checkpoint_json = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
             WHERE id = ?`
          )
          .run(now, now, jobRow.id);
        return;
      }
    }

    if (jobRow.event_id) {
      this.db.prepare(`UPDATE events SET status = 'processing' WHERE id = ?`).run(jobRow.event_id);
    }

    automationBus.emitUserEvent(jobRow.user_id, 'job_updated', {
      jobId: jobRow.id,
      status: 'running',
      attempts: nextAttempt,
    });

    const payload = JSON.parse(jobRow.payload_json || '{}');
    const toolExec = agentOverrides?.executeTool || executeRegisteredTool;

    // Deterministic Pre-Filter (Phase 3): avoid invoking 3 LLM agents on irrelevant zero-signal text
    let preFiltered = false;
    let completedScan = null;

    if (!payload.forceFullInvestigation && payload.eventType !== 'url' && !agentOverrides?.detective) {
      const preCheck = await toolExec({
        toolName: 'analyzeMessageSignals',
        requestingAgent: 'Deterministic Pre-Filter',
        input: { message: payload.message },
      });

      if (preCheck.ok && preCheck.output.detectedCount === 0) {
        preFiltered = true;
        const completedAt = new Date().toISOString();
        const scanId = randomUUID();
        completedScan = {
          id: scanId,
          createdAt: now,
          completedAt,
          status: 'completed',
          mode: 'pre-filter',
          source: payload.sourceType || 'manual',
          sourceApp: payload.eventType || null,
          modelUsed: 'deterministic-prefilter',
          messageLength: payload.message.length,
          agents: {
            detective: { name: 'Detective', status: 'pending', activity: 'Skipped by deterministic pre-filter (0 signals).' },
            evidence: { name: 'Evidence', status: 'pending', activity: 'Skipped by deterministic pre-filter (0 signals).' },
            guardian: { name: 'Guardian', status: 'pending', activity: 'Skipped by deterministic pre-filter (0 signals).' },
          },
          toolTraces: [preCheck.trace],
          handoffs: [],
          reviewRounds: [],
          finalReport: {
            scanId,
            createdAt: now,
            completedAt,
            executionMode: 'pre-filter',
            source: payload.sourceType || 'manual',
            modelUsed: 'deterministic-prefilter',
            incompleteAssessment: false,
            concernLevel: 'LOW CONCERN',
            messageSummary:
              'Deterministic pre-filter detected 0 warning patterns; bypassed unnecessary 3-agent LLM calls.',
            warningSignals: [],
            evidenceQuotes: [],
            factsVsInterpretations: {
              directlyObserved: ['Deterministic analyzer found 0 suspicious pattern matches.'],
              inferred: ['Routine text without payment, credential, urgency, or link signals.'],
              unverified: ['Sender identity is not verified by automated text screening.'],
            },
            missingInformation: ['No external context provided.'],
            guardianReview: {
              verdict: 'APPROVE',
              critique: 'Pre-filter fast-path approved for zero-signal input.',
              corrections: [],
              reviewRoundsCount: 0,
            },
            safetyRecommendations: [
              {
                action: 'No suspicious wording detected; remain cautious if an unexpected request follows.',
                basis: 'Deterministic pre-filter result.',
                source: 'analyzeMessageSignals Pre-Filter',
              },
            ],
            safeNextSteps: [
              'No suspicious wording detected; remain cautious if an unexpected request follows.',
            ],
            transparency: {
              verified: ['Deterministic analyzer matched 0 high/medium warning rules.'],
              inferred: ['Routine message wording; 3-agent LLM investigation skipped to save compute.'],
              unknownOrUncertain: ['Sender identity cannot be confirmed from text alone.'],
              uncertaintyNotes: [],
              limitations: ['Pre-filter relies on deterministic pattern rules; always verify unusual requests.'],
            },
            limitations: ['Pre-filter relies on deterministic pattern rules; always verify unusual requests.'],
          },
        };
      }
    }

    if (!completedScan) {
      const gemini = getGeminiConfig();
      const useDemo = Boolean(payload.demoMode) || (!gemini.isConfigured && !agentOverrides?.detective);
      const resumeState = jobRow.checkpoint_json ? JSON.parse(jobRow.checkpoint_json) : null;
      const prevCircuitDeferrals = Number(resumeState?.circuitDeferrals || 0);

      const scanJob = this.orch.createJob({
        message: payload.message,
        demoMode: useDemo,
        source: payload.sourceType || 'notification',
        sourceApp: payload.eventType || null,
      });

      completedScan = await this.orch.runJob(scanJob.id, {
        ...(agentOverrides || {}),
        workspaceId: jobRow.user_id,
        eventId: jobRow.event_id || jobRow.id,
        geminiClient: this.geminiClient,
        resumeState,
        deferOnProviderFailure: true,
      });

      if (completedScan?.recoverableProviderFailure) {
        const isCircuitDeferred = completedScan.providerErrorCode === 'GEMINI_CIRCUIT_OPEN';
        const maxAttempts = Number(jobRow.max_attempts || 3);
        const nextCircuitDeferrals = isCircuitDeferred
          ? prevCircuitDeferrals + 1
          : prevCircuitDeferrals;

        const canDeferCircuit =
          isCircuitDeferred &&
          maxAttempts > 1 &&
          nextCircuitDeferrals <= this.maxCircuitDeferrals;
        const canRetryAttempt = !isCircuitDeferred && nextAttempt < maxAttempts;

        if (canDeferCircuit || canRetryAttempt) {
          const checkpointObj = {
            ...(completedScan.checkpointState || resumeState || {}),
            circuitDeferrals: nextCircuitDeferrals,
          };
          const savedCheckpoint = JSON.stringify(checkpointObj);
          const providerNextRetryMs = this.geminiClient?.getStatus?.()?.nextRetryAt
            ? new Date(this.geminiClient.getStatus().nextRetryAt).getTime()
            : 0;
          const retryDelayMs = Math.max(
            this.baseRetryDelayMs * Math.pow(2, nextAttempt - 1),
            Number(completedScan.retryAfterMs || 0)
          );
          const nextRunAt = new Date(
            Math.max(Date.now() + retryDelayMs, providerNextRetryMs)
          ).toISOString();
          const recordedAttempts = isCircuitDeferred
            ? Number(jobRow.attempts || 0)
            : nextAttempt;

          this.db
            .prepare(
              `UPDATE background_jobs
               SET status = 'retrying', attempts = ?, checkpoint_json = ?, lease_owner = NULL, lease_expires_at = NULL, last_error = ?, next_run_at = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(
              recordedAttempts,
              savedCheckpoint,
              completedScan.error || 'Provider temporarily unavailable.',
              nextRunAt,
              new Date().toISOString(),
              jobRow.id
            );

          this.auth.recordAudit(jobRow.user_id, {
            actor: 'system',
            action: isCircuitDeferred ? 'job_deferred_circuit_open' : 'investigation_checkpoint_retry',
            targetType: 'background_job',
            targetId: jobRow.id,
            outcome: 'retrying',
            details: {
              attempt: recordedAttempts,
              circuitDeferrals: nextCircuitDeferrals,
              nextRunAt,
              errorCode: completedScan.providerErrorCode,
              error: completedScan.error,
            },
          });

          automationBus.emitUserEvent(jobRow.user_id, 'job_updated', {
            jobId: jobRow.id,
            status: 'retrying',
            attempts: recordedAttempts,
            circuitDeferrals: nextCircuitDeferrals,
            nextRunAt,
            error: completedScan.error,
          });
          return;
        }

        // Retries or circuit deferrals exhausted -> safe deterministic fallback (never fabricate AI outputs)
        completedScan = await this.orch.buildDeterministicFallbackScan({
          message: payload.message,
          source: payload.sourceType || 'manual',
          sourceApp: payload.eventType || null,
          checkpointState: completedScan.checkpointState || resumeState,
          errMsg: completedScan.error || 'AI provider unavailable after bounded retries.',
          executeTool: toolExec,
        });
      }

      if (!completedScan?.finalReport || completedScan.status === 'failed') {
        throw new Error(completedScan?.error || 'Multi-agent investigation failed.');
      }
    }

    const settings = this.notifier.getSettings(jobRow.user_id);
    const sources = this.ingestion.listSources(jobRow.user_id);

    const policyResult = evaluatePolicy({
      job: completedScan,
      finalReport: completedScan.finalReport,
      settings,
      connectedSources: sources,
    });

    const agentSummary = {
      mode: completedScan.mode,
      preFiltered,
      detective: completedScan.agents?.detective?.status || 'pending',
      evidence: completedScan.agents?.evidence?.status || 'pending',
      guardian: completedScan.agents?.guardian?.status || 'pending',
    };
    const requiredAgentsCompleted =
      preFiltered ||
      (agentSummary.detective === 'completed' &&
        agentSummary.evidence === 'completed' &&
        agentSummary.guardian === 'completed');
    const invStatus =
      completedScan.status === 'incomplete' ||
      completedScan.finalReport?.incompleteAssessment ||
      !requiredAgentsCompleted
        ? 'incomplete'
        : 'completed';

    const investigationId = randomUUID();
    const completedAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO investigations
         (id, user_id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, pre_filtered, agent_summary_json, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        investigationId,
        jobRow.user_id,
        jobRow.event_id,
        completedScan.id,
        payload.sourceType || 'manual',
        invStatus,
        completedScan.finalReport.concernLevel,
        policyResult.riskClassification,
        policyResult.confidenceScore,
        policyResult.falsePositiveProbability,
        policyResult.evidenceQuality,
        redactSensitiveText(completedScan.finalReport.messageSummary || ''),
        JSON.stringify(completedScan.finalReport.warningSignals || []),
        JSON.stringify(completedScan),
        preFiltered ? 1 : 0,
        JSON.stringify(agentSummary),
        now,
        completedAt
      );

    const policyDecisionId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO policy_decisions
         (id, user_id, investigation_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        policyDecisionId,
        jobRow.user_id,
        investigationId,
        policyResult.riskClassification,
        policyResult.evidenceQuality,
        policyResult.falsePositiveProbability,
        policyResult.requiresApproval ? 1 : 0,
        policyResult.decision,
        JSON.stringify(policyResult.evaluatedRules),
        JSON.stringify(policyResult.proposedActions),
        completedAt
      );

    await this.executor.executePolicyPlan({
      userId: jobRow.user_id,
      investigation: {
        id: investigationId,
        concern_level: completedScan.finalReport.concernLevel,
      },
      policyDecisionId,
      policyResult,
      scheduleRecheckFn: (uid, inv) => this.scheduleRecheckJob(uid, inv.id, payload),
    });

    if (invStatus === 'incomplete' && completedScan.finalReport?.providerUnavailable) {
      await this.notifier.createNotification(jobRow.user_id, {
        type: 'provider_degraded',
        severity: 'warning',
        title: 'AI Provider Unavailable — Deterministic Fallback Used',
        message:
          'Gemini AI was unavailable; deterministic signal tools were used and assessment remains INCONCLUSIVE with sensitive actions held for review.',
        dedupKey: `provider-degraded:${investigationId}`,
        relatedId: investigationId,
      });
    }

    this.db
      .prepare(
        `UPDATE background_jobs
         SET status = 'completed', scan_id = ?, checkpoint_json = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
         WHERE id = ?`
      )
      .run(completedScan.id, completedAt, completedAt, jobRow.id);

    if (jobRow.event_id) {
      this.db
        .prepare(`UPDATE events SET status = ? WHERE id = ?`)
        .run(invStatus === 'incomplete' ? 'completed_partial' : 'completed', jobRow.event_id);
    }

    if (payload.sourceId) {
      this.ingestion.recordSourceSyncSuccess(payload.sourceId);
    }

    this.db
      .prepare(
        `UPDATE automation_settings SET last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`
      )
      .run(completedAt, completedAt, jobRow.user_id);

    automationBus.emitUserEvent(jobRow.user_id, 'investigation_completed', {
      investigationId,
      jobId: jobRow.id,
      preFiltered,
      concernLevel: completedScan.finalReport.concernLevel,
      riskClassification: policyResult.riskClassification,
    });
  }

  async _handleJobFailure(jobRow, nextAttempt, errMsg) {
    const failTime = new Date().toISOString();
    const payload = JSON.parse(jobRow.payload_json || '{}');

    if (payload.sourceId) {
      await this.ingestion.recordSourceSyncFailure(jobRow.user_id, payload.sourceId, errMsg);
    }

    if (nextAttempt < Number(jobRow.max_attempts || 3)) {
      const delayMs = this.baseRetryDelayMs * Math.pow(2, nextAttempt - 1);
      const nextRunAt = new Date(Date.now() + delayMs).toISOString();

      this.db
        .prepare(
          `UPDATE background_jobs
           SET status = 'retrying', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, next_run_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(errMsg, nextRunAt, failTime, jobRow.id);

      this.auth.recordAudit(jobRow.user_id, {
        actor: 'system',
        action: 'job_retry_scheduled',
        targetType: 'background_job',
        targetId: jobRow.id,
        outcome: 'retrying',
        details: { attempt: nextAttempt, nextRunAt, error: errMsg },
      });

      automationBus.emitUserEvent(jobRow.user_id, 'job_updated', {
        jobId: jobRow.id,
        status: 'retrying',
        attempts: nextAttempt,
        nextRunAt,
        error: errMsg,
      });
    } else {
      this.db
        .prepare(
          `UPDATE background_jobs
           SET status = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`
        )
        .run(errMsg, failTime, failTime, jobRow.id);

      if (jobRow.event_id) {
        this.db.prepare(`UPDATE events SET status = 'failed' WHERE id = ?`).run(jobRow.event_id);
      }

      this.auth.recordAudit(jobRow.user_id, {
        actor: 'system',
        action: 'job_moved_to_dead_letter',
        targetType: 'background_job',
        targetId: jobRow.id,
        outcome: 'dead_letter',
        details: { attempts: nextAttempt, error: errMsg },
      });

      await this.notifier.createNotification(jobRow.user_id, {
        type: 'job_failure',
        severity: 'high',
        title: 'Background Investigation Failed',
        message: `Job ${jobRow.id.slice(0, 8)} moved to dead-letter queue after ${nextAttempt} attempts: ${errMsg}`,
        dedupKey: `jobfail:${jobRow.id}`,
        relatedId: jobRow.id,
      });

      automationBus.emitUserEvent(jobRow.user_id, 'job_updated', {
        jobId: jobRow.id,
        status: 'dead_letter',
        attempts: nextAttempt,
        error: errMsg,
      });
    }
  }

  scheduleRecheckJob(userId, investigationId, payload, delayMs = 60 * 60 * 1000) {
    const id = randomUUID();
    const now = new Date().toISOString();
    const nextRunAt = new Date(Date.now() + delayMs).toISOString();
    const idempotencyKey = `${userId}:recheck:${investigationId}`;

    try {
      this.db
        .prepare(
          `INSERT INTO background_jobs
           (id, user_id, event_id, scan_id, job_type, status, attempts, max_attempts, next_run_at, last_error, idempotency_key, payload_json, created_at, updated_at)
           VALUES (?, ?, NULL, NULL, 'scheduled_recheck', 'queued', 0, 2, ?, NULL, ?, ?, ?, ?)`
        )
        .run(
          id,
          userId,
          nextRunAt,
          idempotencyKey,
          JSON.stringify({
            message: payload.message,
            sourceId: payload.sourceId || null,
            sourceType: payload.sourceType || 'scheduled_recheck',
            eventType: payload.eventType || 'recheck',
            demoMode: Boolean(payload.demoMode),
            forceFullInvestigation: true,
          }),
          now,
          now
        );
      return { id, nextRunAt };
    } catch {
      return null;
    }
  }

  retryDeadLetterJob(userId, jobId) {
    const row = this.db
      .prepare(`SELECT * FROM background_jobs WHERE user_id = ? AND id = ?`)
      .get(userId, jobId);
    if (!row) return { ok: false, error: 'Background job not found.' };
    if (row.status !== 'dead_letter') {
      return { ok: false, error: `Only dead_letter jobs can be retried (current: ${row.status}).` };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE background_jobs
         SET status = 'queued', attempts = 0, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ?, completed_at = NULL
         WHERE id = ?`
      )
      .run(now, now, jobId);

    this.auth.recordAudit(userId, {
      actor: 'user',
      action: 'dead_letter_job_retried',
      targetType: 'background_job',
      targetId: jobId,
      outcome: 'queued',
      details: {},
    });

    return { ok: true, jobId };
  }

  async runScheduledMonitoringTick({ bypassLock = false } = {}) {
    if (!bypassLock && !this.tryAcquireSchedulerLock()) {
      return 0;
    }
    const enabledSettings = this.db
      .prepare(`SELECT * FROM automation_settings WHERE monitoring_enabled = 1`)
      .all();

    const nowMs = Date.now();
    let enqueued = 0;

    for (const s of enabledSettings) {
      const intervalMs = Math.max(30, Number(s.schedule_interval_sec || 300)) * 1000;
      const lastRunMs = s.last_successful_run_at
        ? new Date(s.last_successful_run_at).getTime()
        : 0;

      if (nowMs - lastRunMs < intervalMs) {
        continue;
      }

      const scheduledSources = this.db
        .prepare(
          `SELECT * FROM connected_sources
           WHERE user_id = ? AND status = 'connected' AND source_type IN ('url_watcher', 'scheduled_url_check', 'api_integration')`
        )
        .all(s.user_id);

      for (const src of scheduledSources) {
        const cfg = JSON.parse(src.config_json || '{}');
        if (!cfg.targetUrl) continue;

        let payloadContent = `Scheduled safety check for authorized URL: ${cfg.targetUrl}`;
        let eventType = 'url';

        if (src.source_type === 'api_integration') {
          try {
            const resp = await fetch(cfg.targetUrl, {
              method: 'GET',
              redirect: 'manual',
              signal: AbortSignal.timeout(8000),
            });
            if (resp.status >= 300 && resp.status < 400) {
              throw new Error(`Blocked HTTP redirect (${resp.status}) on external feed.`);
            }
            if (!resp.ok) {
              throw new Error(`HTTP ${resp.status}`);
            }
            const raw = (await resp.text()).slice(0, 3500);
            payloadContent = raw || payloadContent;
            eventType = 'text';
          } catch (fetchErr) {
            await this.ingestion.recordSourceSyncFailure(
              s.user_id,
              src.id,
              fetchErr instanceof Error ? fetchErr.message : 'API poll failed'
            );
            continue;
          }
        }

        const res = this.ingestion.ingestEvent(s.user_id, {
          sourceId: src.id,
          sourceType: src.source_type,
          eventType,
          url: eventType === 'url' ? cfg.targetUrl : null,
          content: payloadContent,
          forceRescan: true,
        });
        if (res.ok && !res.duplicate) {
          enqueued++;
          // Store sourceId inside job payload so completion updates source sync timestamps
          this.db
            .prepare(`UPDATE background_jobs SET payload_json = ? WHERE id = ?`)
            .run(
              JSON.stringify({
                ...JSON.parse(
                  this.db
                    .prepare(`SELECT payload_json FROM background_jobs WHERE id = ?`)
                    .get(res.jobId).payload_json
                ),
                sourceId: src.id,
              }),
              res.jobId
            );
        }
      }

      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE automation_settings SET last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`
        )
        .run(nowIso, nowIso, s.user_id);

      automationBus.emitUserEvent(s.user_id, 'monitoring_tick', {
        timestamp: nowIso,
        enqueued,
      });
    }

    return enqueued;
  }

  listJobs(userId, limit = 40) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    return this.db
      .prepare(
        `SELECT id, event_id, scan_id, job_type, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, created_at, updated_at, completed_at
         FROM background_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .all(userId, safeLimit);
  }
}

export const backgroundWorker = new BackgroundJobWorker();
