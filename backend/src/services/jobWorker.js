import { randomUUID } from 'node:crypto';
import { getDatabaseConfig, resolveAsyncDatabase } from '../db/databaseConfig.js';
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
    db = null,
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
    schedulerLockTtlMs = null,
    baseRetryDelayMs = 2000,
    defaultJobTimeoutMs = 45000,
    maxConcurrentPerUser = 2,
    maxConcurrentInvestigations = Number(process.env.MAX_CONCURRENT_INVESTIGATIONS || 3),
    maxCircuitDeferrals = Number(process.env.MAX_CIRCUIT_DEFERRALS || 4),
  } = {}) {
    this._explicitDb = db ? resolveAsyncDatabase(db) : null;
    this.orch = orch;
    this.executor = executor;
    this.notifier = notifier;
    this.auth = auth;
    this.ingestion = ingestion;
    this.maintenance = maintenance;
    this.geminiClient = gemini;
    if (this._explicitDb) {
      this.geminiClient?.attachDb?.(this._explicitDb);
      this.orch?.setRuntimeDb?.(this._explicitDb);
    }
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
    this.schedulerLockTtlMs = schedulerLockTtlMs
      ? Math.max(1000, Number(schedulerLockTtlMs))
      : Math.max(5000, Number(process.env.SCHEDULER_LOCK_TTL_MS || 25000));
    this.staleHeartbeatMs = Math.max(15000, Number(process.env.WORKER_STALE_MS || 60000));
    this.runtimeDb = this._explicitDb;
  }

  get db() {
    return this._explicitDb || resolveAsyncDatabase(null);
  }

  set db(value) {
    this._explicitDb = value ? resolveAsyncDatabase(value) : null;
  }

  setRuntimeDb(runtimeDb) {
    if (!runtimeDb) {
      this._explicitDb = null;
      this.runtimeDb = null;
      return;
    }
    this._explicitDb = resolveAsyncDatabase(runtimeDb);
    this.runtimeDb = this._explicitDb;
    this.geminiClient?.attachDb?.(this._explicitDb);
    this.orch?.setRuntimeDb?.(this._explicitDb);
  }

  async tryAcquireSchedulerLock(
    lockName = 'safora-global-scheduler',
    ttlMs = this.schedulerLockTtlMs,
    nowMs = Date.now()
  ) {
    const nowIso = new Date(nowMs).toISOString();
    return this.db.tryAcquireSchedulerLock(lockName, this.workerId, ttlMs, nowIso);
  }

  async _upsertHeartbeat(status = 'running', lastError = this.lastError) {
    const now = new Date().toISOString();
    try {
      await this.db.run(
        `INSERT INTO worker_heartbeats
         (worker_id, status, started_at, last_heartbeat_at, active_jobs_count, processed_total, failed_total, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           status = excluded.status,
           last_heartbeat_at = excluded.last_heartbeat_at,
           active_jobs_count = excluded.active_jobs_count,
           processed_total = excluded.processed_total,
           failed_total = excluded.failed_total,
           last_error = excluded.last_error`,
        [
          this.workerId,
          status,
          this.startedAt,
          now,
          this.activeJobs.size,
          this.processedTotal,
          this.failedTotal,
          lastError,
        ]
      );
    } catch {
      // Ignore heartbeat write error if DB is closing during shutdown
    }
  }

  async recoverInterruptedJobs() {
    const now = new Date().toISOString();
    const res = await this.db.run(
      `UPDATE background_jobs
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE status = 'running'
         AND (lease_owner IS NULL OR lease_owner = ?)`,
      [now, this.workerId]
    );
    const count = Number(res.changes || 0);
    if (count > 0) {
      logEvent('info', 'worker', 'recovered_interrupted_jobs', { count, workerId: this.workerId });
    }
    return count;
  }

  async reclaimExpiredLeases() {
    const now = new Date().toISOString();
    const res = await this.db.run(
      `UPDATE background_jobs
       SET status = 'retrying', lease_owner = NULL, lease_expires_at = NULL,
           last_error = COALESCE(last_error, 'Job lease expired before completion'),
           next_run_at = ?, updated_at = ?
       WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      [now, now, now]
    );
    const count = Number(res.changes || 0);
    if (count > 0) {
      logEvent('warn', 'worker', 'reclaimed_expired_leases', { count, workerId: this.workerId });
    }
    return count;
  }

  async start({ role = process.env.WORKER_ROLE || 'all' } = {}) {
    const normalizedRole = ['worker', 'scheduler', 'all'].includes(role) ? role : 'all';
    this.role = normalizedRole;
    const runPoll = normalizedRole === 'all' || normalizedRole === 'worker';
    const runScheduler = normalizedRole === 'all' || normalizedRole === 'scheduler';

    this.stopping = false;
    this.startedAt = new Date().toISOString();
    if (runPoll) {
      await this.recoverInterruptedJobs();
    }
    await this._upsertHeartbeat('running');

    if (runPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.stopping) return;
        this._upsertHeartbeat('running').catch(() => {});
        if (this._isPolling) return;
        this.processDueJobs().catch((err) => {
          this.lastError = err?.message || 'Poll error';
          this._upsertHeartbeat('running', this.lastError).catch(() => {});
          logEvent('error', 'worker', 'poll_error', { error: this.lastError });
        });
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    if (runScheduler && !this.schedulerTimer) {
      this.schedulerTimer = setInterval(async () => {
        if (this.stopping || this._isScheduling) return;
        this._isScheduling = true;
        try {
          await this._upsertHeartbeat('running');
          await this.runScheduledMonitoringTick();
          await this.notifier.processPendingDeliveries().catch(() => {});
          await this.maintenance.pruneExpiredAcrossWorkspaces().catch(() => {});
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

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    await this._upsertHeartbeat('stopping');

    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise((r) => setTimeout(r, graceMs)),
      ]);
    }

    await this._upsertHeartbeat('stopped');
    logEvent('info', 'worker', 'stopped', {
      workerId: this.workerId,
      processedTotal: this.processedTotal,
      failedTotal: this.failedTotal,
    });
  }

  async getWorkerHealth() {
    const activeDriver = this.db?.driver || this.runtimeDb?.driver || getDatabaseConfig().driver;
    let rows = [];
    let schedulerLocks = [];
    try {
      rows = await this.db.all(`SELECT * FROM worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 10`);
      schedulerLocks = await this.db.all(`SELECT * FROM scheduler_locks ORDER BY expires_at DESC LIMIT 5`);
    } catch {
      rows = [];
      schedulerLocks = [];
    }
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
      databaseDriver: activeDriver,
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
      await this.reclaimExpiredLeases();
      const nowIso = new Date().toISOString();

      let processed = 0;
      const batch = [];

      while (!this.stopping && this.activeJobs.size < this.maxConcurrentInvestigations) {
        const defaultLeaseExpiresAt = new Date(Date.now() + this.defaultJobTimeoutMs).toISOString();
        const jobRow = await this.db.claimNextJobForWorker(
          this.workerId,
          nowIso,
          defaultLeaseExpiresAt,
          this.maxConcurrentPerUser
        );
        if (!jobRow) break;

        const nextAttempt = Number(jobRow.attempts || 1);
        const customJobTimeout =
          jobRow.timeout_ms && Number(jobRow.timeout_ms) !== 45000 ? Number(jobRow.timeout_ms) : null;
        const timeoutMs = customJobTimeout ?? this.defaultJobTimeoutMs;

        if (customJobTimeout !== null) {
          const customLeaseExpiresAt = new Date(Date.now() + timeoutMs).toISOString();
          await this.db.run(
            `UPDATE background_jobs SET lease_expires_at = ? WHERE id = ? AND lease_owner = ?`,
            [customLeaseExpiresAt, jobRow.id, this.workerId]
          );
        }

        this.activeJobs.add(jobRow.id);
        if (jobRow.event_id) this.activeEventIds.add(jobRow.event_id);
        processed++;

        const p = this._runJobWithTimeout(jobRow, nextAttempt, timeoutMs, agentOverrides).finally(
          async () => {
            this.activeJobs.delete(jobRow.id);
            if (jobRow.event_id) this.activeEventIds.delete(jobRow.event_id);
            this.inFlightPromises.delete(p);
            if (!this.stopping) {
              await this._upsertHeartbeat('running').catch(() => {});
            }
          }
        );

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
      const existingInv = await this.db.get(
        `SELECT id FROM investigations WHERE user_id = ? AND event_id = ? AND status IN ('completed', 'incomplete')`,
        [jobRow.user_id, jobRow.event_id]
      );
      if (existingInv) {
        await this.db.run(
          `UPDATE background_jobs
           SET status = 'completed', checkpoint_json = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
           WHERE id = ?`,
          [now, now, jobRow.id]
        );
        return;
      }
    }

    if (jobRow.event_id) {
      await this.db.run(`UPDATE events SET status = 'processing' WHERE id = ?`, [jobRow.event_id]);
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

      const scanJob = await this.orch.createJob({
        message: payload.message,
        demoMode: useDemo,
        source: payload.sourceType || 'notification',
        sourceApp: payload.eventType || null,
        workspaceId: jobRow.user_id,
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
            ? Math.max(0, nextAttempt - 1)
            : nextAttempt;

          await this.db.run(
            `UPDATE background_jobs
             SET status = 'retrying', attempts = ?, checkpoint_json = ?, lease_owner = NULL, lease_expires_at = NULL, last_error = ?, next_run_at = ?, updated_at = ?
             WHERE id = ?`,
            [
              recordedAttempts,
              savedCheckpoint,
              completedScan.error || 'Provider temporarily unavailable.',
              nextRunAt,
              new Date().toISOString(),
              jobRow.id,
            ]
          );

          await this.auth.recordAudit(jobRow.user_id, {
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
          workspaceId: jobRow.user_id,
          checkpointState: completedScan.checkpointState || resumeState,
          errMsg: completedScan.error || 'AI provider unavailable after bounded retries.',
          executeTool: toolExec,
        });
      }

      if (!completedScan?.finalReport || completedScan.status === 'failed') {
        throw new Error(completedScan?.error || 'Multi-agent investigation failed.');
      }
    }

    const settings = await this.notifier.getSettings(jobRow.user_id);
    const sources = await this.ingestion.listSources(jobRow.user_id);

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
    const policyDecisionId = randomUUID();
    const completedAt = new Date().toISOString();

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO investigations
         (id, user_id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, pre_filtered, agent_summary_json, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
          completedAt,
        ]
      );

      await tx.run(
        `INSERT INTO policy_decisions
         (id, user_id, investigation_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
          completedAt,
        ]
      );
    });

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

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE background_jobs
         SET status = 'completed', scan_id = ?, checkpoint_json = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
         WHERE id = ?`,
        [completedScan.id, completedAt, completedAt, jobRow.id]
      );

      if (jobRow.event_id) {
        await tx.run(`UPDATE events SET status = ? WHERE id = ?`, [
          invStatus === 'incomplete' ? 'completed_partial' : 'completed',
          jobRow.event_id,
        ]);
      }

      await tx.run(
        `UPDATE automation_settings SET last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`,
        [completedAt, completedAt, jobRow.user_id]
      );
    });

    if (payload.sourceId) {
      await this.ingestion.recordSourceSyncSuccess(payload.sourceId);
    }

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

      await this.db.run(
        `UPDATE background_jobs
         SET status = 'retrying', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`,
        [errMsg, nextRunAt, failTime, jobRow.id]
      );

      await this.auth.recordAudit(jobRow.user_id, {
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
      await this.db.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE background_jobs
           SET status = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`,
          [errMsg, failTime, failTime, jobRow.id]
        );

        if (jobRow.event_id) {
          await tx.run(`UPDATE events SET status = 'failed' WHERE id = ?`, [jobRow.event_id]);
        }
      });

      await this.auth.recordAudit(jobRow.user_id, {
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

  async scheduleRecheckJob(userId, investigationId, payload, delayMs = 60 * 60 * 1000) {
    const id = randomUUID();
    const now = new Date().toISOString();
    const nextRunAt = new Date(Date.now() + delayMs).toISOString();
    const idempotencyKey = `${userId}:recheck:${investigationId}`;

    try {
      await this.db.run(
        `INSERT INTO background_jobs
         (id, user_id, event_id, scan_id, job_type, status, attempts, max_attempts, next_run_at, last_error, idempotency_key, payload_json, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 'scheduled_recheck', 'queued', 0, 2, ?, NULL, ?, ?, ?, ?)`,
        [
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
          now,
        ]
      );
      return { id, nextRunAt };
    } catch {
      return null;
    }
  }

  async retryDeadLetterJob(userId, jobId) {
    const row = await this.db.get(
      `SELECT * FROM background_jobs WHERE user_id = ? AND id = ?`,
      [userId, jobId]
    );
    if (!row) return { ok: false, error: 'Background job not found.' };
    if (row.status !== 'dead_letter') {
      return { ok: false, error: `Only dead_letter jobs can be retried (current: ${row.status}).` };
    }
    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE background_jobs
       SET status = 'queued', attempts = 0, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ?, completed_at = NULL
       WHERE id = ?`,
      [now, now, jobId]
    );

    await this.auth.recordAudit(userId, {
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
    if (!bypassLock && !(await this.tryAcquireSchedulerLock())) {
      return 0;
    }
    const enabledSettings = await this.db.all(
      `SELECT * FROM automation_settings WHERE monitoring_enabled = 1`
    );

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

      const scheduledSources = await this.db.all(
        `SELECT * FROM connected_sources
         WHERE user_id = ? AND status = 'connected' AND source_type IN ('url_watcher', 'scheduled_url_check', 'api_integration')`,
        [s.user_id]
      );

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

        const res = await this.ingestion.ingestEvent(s.user_id, {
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
          const createdJob = await this.db.get(
            `SELECT payload_json FROM background_jobs WHERE id = ?`,
            [res.jobId]
          );
          if (createdJob) {
            await this.db.run(`UPDATE background_jobs SET payload_json = ? WHERE id = ?`, [
              JSON.stringify({
                ...JSON.parse(createdJob.payload_json || '{}'),
                sourceId: src.id,
              }),
              res.jobId,
            ]);
          }
        }
      }

      const nowIso = new Date().toISOString();
      await this.db.run(
        `UPDATE automation_settings SET last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`,
        [nowIso, nowIso, s.user_id]
      );

      automationBus.emitUserEvent(s.user_id, 'monitoring_tick', {
        timestamp: nowIso,
        enqueued,
      });
    }

    return enqueued;
  }

  async listJobs(userId, limit = 40) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
    return this.db.all(
      `SELECT id, event_id, scan_id, job_type, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, created_at, updated_at, completed_at
       FROM background_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      [userId, safeLimit]
    );
  }
}

export const backgroundWorker = new BackgroundJobWorker();
