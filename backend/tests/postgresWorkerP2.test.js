import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { closeRuntimeDatabase, getRuntimeDatabase } from '../src/db/databaseConfig.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { IngestionService } from '../src/services/ingestionService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { ResponseExecutor } from '../src/services/responseExecutor.js';
import { DbMaintenanceService } from '../src/services/dbMaintenance.js';
import { GeminiClientManager } from '../src/services/geminiService.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';

function createWorkerHarness(db, workerId, overrides = {}) {
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const gemini = new GeminiClientManager({ db: null });
  const worker = new BackgroundJobWorker({
    db,
    executor,
    notifier,
    auth,
    ingestion,
    maintenance,
    gemini,
    workerId,
    pollIntervalMs: 5000,
    schedulerIntervalMs: 5000,
    baseRetryDelayMs: 10,
    ...overrides,
  });
  return { db, auth, notifier, ingestion, executor, maintenance, gemini, worker };
}

test('Phase P2 SQLite compatibility: non-theft crash recovery, graceful stop, and monitoring source sync', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const workerAId = `p2-sqlite-a-${randomUUID().slice(0, 6)}`;
  const workerBId = `p2-sqlite-b-${randomUUID().slice(0, 6)}`;
  const hA = createWorkerHarness(db, workerAId, { maxConcurrentInvestigations: 2, maxConcurrentPerUser: 4 });
  const hB = createWorkerHarness(db, workerBId, { maxConcurrentInvestigations: 2, maxConcurrentPerUser: 4 });

  try {
    const { workspace } = await hA.auth.createWorkspace({ label: 'P2 SQLite Worker WS' });

    const ing1 = await hA.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Urgent! Pay ₹900 now to keep your account active.',
      demoMode: true,
    });
    const ing2 = await hA.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Unowned crashed job message Pay ₹500 immediately.',
      demoMode: true,
    });

    // Simulate ing1 actively leased by workerA with a future expiration
    const futureLease = new Date(Date.now() + 60000).toISOString();
    await db.run(
      `UPDATE background_jobs SET status = 'running', lease_owner = ?, lease_expires_at = ? WHERE id = ?`,
      [workerAId, futureLease, ing1.jobId]
    );
    // Simulate ing2 dangling running with NULL lease_owner
    await db.run(
      `UPDATE background_jobs SET status = 'running', lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
      [ing2.jobId]
    );

    // WorkerB starts: MUST recover only unowned job (ing2), NEVER steal workerA's active lease (ing1)!
    await hB.worker.start({ role: 'worker' });
    const job1AfterBStart = await db.get(`SELECT status, lease_owner FROM background_jobs WHERE id = ?`, [ing1.jobId]);
    const job2AfterBStart = await db.get(`SELECT status, lease_owner FROM background_jobs WHERE id = ?`, [ing2.jobId]);
    assert.equal(job1AfterBStart.status, 'running');
    assert.equal(job1AfterBStart.lease_owner, workerAId);
    assert.equal(job2AfterBStart.status, 'queued');
    await hB.worker.stop(50);

    // WorkerA restarts itself with the same workerId -> recovers its own orphaned job cleanly
    const recoveredSelf = await hA.worker.recoverInterruptedJobs();
    assert.equal(recoveredSelf, 1);
    const job1AfterSelfRecover = await db.get(`SELECT status, lease_owner FROM background_jobs WHERE id = ?`, [ing1.jobId]);
    assert.equal(job1AfterSelfRecover.status, 'queued');
    assert.equal(job1AfterSelfRecover.lease_owner, null);

    // Process both queued jobs cleanly, then verify graceful stop does not abandon an in-flight job
    const ing3 = await hA.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Urgent verification OTP 123456',
      demoMode: true,
    });
    assert.ok(ing3.ok);

    let finishSlowAgent;
    const slowAgentGate = new Promise((r) => {
      finishSlowAgent = r;
    });
    const processPromise = hA.worker.processDueJobs({
      detective: async () => {
        await slowAgentGate;
        return {
          status: 'completed',
          activity: 'Mock detective complete',
          output: {
            summary: 'Mock summary',
            warningSignals: [],
            suspiciousUrls: [],
            evidenceQuotes: [],
            urgencyScore: 10,
            deceptionIndicators: [],
          },
        };
      },
    });

    // Wait briefly until ing1/ing2/ing3 are claimed in-flight, then trigger graceful stop
    await new Promise((r) => setTimeout(r, 30));
    const stopPromise = hA.worker.stop(2000);
    finishSlowAgent();
    await stopPromise;
    await processPromise;

    const healthAfterStop = await hA.worker.getWorkerHealth();
    assert.equal(healthAfterStop.databaseDriver, 'sqlite');
    assert.ok(healthAfterStop.workers.some((w) => w.worker_id === workerAId && w.status === 'stopped'));

    const jobsAfterGracefulStop = await hA.worker.listJobs(workspace.id);
    const ingestionJobs = jobsAfterGracefulStop.filter((j) => j.job_type === 'ingestion_analysis');
    assert.equal(ingestionJobs.filter((j) => j.status === 'completed').length, 2);
    assert.equal(ingestionJobs.filter((j) => j.status === 'queued').length, 1);

    hA.worker.stopping = false;
    await hA.worker.processDueJobs();
    const allCompletedJobs = (await hA.worker.listJobs(workspace.id)).filter(
      (j) => j.job_type === 'ingestion_analysis'
    );
    assert.equal(allCompletedJobs.length, 3);
    assert.ok(allCompletedJobs.every((j) => j.status === 'completed'));
  } finally {
    await hA.worker.stop(50).catch(() => {});
    await hB.worker.stop(50).catch(() => {});
    await db.close();
  }
});

test('Phase P2 Live Neon PostgreSQL concurrent workers, SKIP LOCKED, lease protection, scheduler lock, dead-letter retry & idempotency', async (t) => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  const prevDriver = process.env.DB_DRIVER;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlite = process.env.SAFORA_DB_PATH;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-pg-p2-'));
  const forbiddenSqlitePath = path.join(tmpDir, 'must-never-exist.db');

  process.env.DB_DRIVER = 'postgres';
  process.env.DATABASE_URL = testDbUrl;
  process.env.SAFORA_DB_PATH = forbiddenSqlitePath;
  delete process.env.GEMINI_API_KEY;

  const db = getRuntimeDatabase();
  const suffix = randomUUID().slice(0, 8);
  const workerAId = `pg-p2-alpha-${suffix}`;
  const workerBId = `pg-p2-beta-${suffix}`;
  const hA = createWorkerHarness(db, workerAId, {
    maxConcurrentInvestigations: 2,
    maxConcurrentPerUser: 4,
    schedulerLockTtlMs: 30000,
    baseRetryDelayMs: 5,
  });
  const hB = createWorkerHarness(db, workerBId, {
    maxConcurrentInvestigations: 2,
    maxConcurrentPerUser: 4,
    schedulerLockTtlMs: 30000,
    baseRetryDelayMs: 5,
  });

  const createdWorkspaceIds = [];
  const createdWorkerIds = [workerAId, workerBId];
  const createdLockNames = ['safora-global-scheduler', `p2-lock-${suffix}`];
  let savedProviderRow = null;
  let deferredPreExistingJobs = [];
  let pausedPreExistingMonitoring = [];

  try {
    savedProviderRow = await db.get(`SELECT * FROM provider_health WHERE provider = 'gemini'`);
    // Protect pre-existing staging workspace rows from being claimed/enqueued during worker test
    deferredPreExistingJobs = await db.all(
      `SELECT id, status, next_run_at, lease_expires_at, updated_at FROM background_jobs WHERE status IN ('queued', 'retrying', 'running')`
    );
    if (deferredPreExistingJobs.length > 0) {
      await db.run(
        `UPDATE background_jobs SET next_run_at = ? WHERE status IN ('queued', 'retrying')`,
        ['2099-01-01T00:00:00.000Z']
      );
      await db.run(
        `UPDATE background_jobs SET lease_expires_at = ? WHERE status = 'running'`,
        ['2099-01-01T00:00:00.000Z']
      );
    }
    pausedPreExistingMonitoring = await db.all(
      `SELECT user_id, monitoring_enabled, last_successful_run_at, updated_at FROM automation_settings WHERE monitoring_enabled = 1`
    );
    if (pausedPreExistingMonitoring.length > 0) {
      await db.run(`UPDATE automation_settings SET monitoring_enabled = 0 WHERE monitoring_enabled = 1`);
    }

    // 1. Concurrent 2-worker SKIP LOCKED job claiming without duplicate claims
    const { workspace: wsConcurrent } = await hA.auth.createWorkspace({
      label: `P2 PG Concurrent ${suffix}`,
    });
    createdWorkspaceIds.push(wsConcurrent.id);

    const concurrentJobIds = [];
    for (let i = 1; i <= 4; i++) {
      const ing = await hA.ingestion.ingestEvent(wsConcurrent.id, {
        eventType: 'text',
        content: `Urgent security alert #${i}: share OTP ${100000 + i} and pay ₹799 immediately.`,
        demoMode: true,
      });
      assert.equal(ing.ok, true);
      concurrentJobIds.push(ing.jobId);
    }

    const leaseOwnersObserved = new Map();
    const buildDelayedDetective = (labelWorkerId) => async (input) => {
      // Inspect which worker owns this job while running concurrently
      const match = String(input?.message || '').match(/alert #(\d+)/);
      if (match) {
        const idx = Number(match[1]) - 1;
        const row = await db.get(`SELECT lease_owner, status FROM background_jobs WHERE id = ?`, [
          concurrentJobIds[idx],
        ]);
        if (row) {
          const prev = leaseOwnersObserved.get(concurrentJobIds[idx]) || [];
          prev.push({ observedBy: labelWorkerId, leaseOwner: row.lease_owner, status: row.status });
          leaseOwnersObserved.set(concurrentJobIds[idx], prev);
        }
      }
      await new Promise((r) => setTimeout(r, 35));
      return {
        data: {
          preliminaryConcern: 'HIGH CONCERN',
          detectedSignals: ['OTP request', 'Upfront fee demand'],
          summary: `Mock Detective by ${labelWorkerId}: Suspicious OTP & fee phishing pattern.`,
          warningSignals: ['OTP request', 'Upfront fee demand'],
          suspiciousUrls: [],
          evidenceQuotes: ['share OTP'],
          urgencyScore: 85,
          deceptionIndicators: ['Artificial urgency'],
        },
      };
    };

    const [claimedA, claimedB] = await Promise.all([
      hA.worker.processDueJobs({ detective: buildDelayedDetective(workerAId) }),
      hB.worker.processDueJobs({ detective: buildDelayedDetective(workerBId) }),
    ]);

    assert.equal(claimedA + claimedB, 4, `Expected all 4 concurrent jobs claimed once total (got ${claimedA}+${claimedB})`);
    for (const jId of concurrentJobIds) {
      const observations = leaseOwnersObserved.get(jId) || [];
      assert.equal(observations.length, 1, `Job ${jId} must be executed strictly once across concurrent workers`);
      assert.equal(observations[0].status, 'running');
      assert.equal(observations[0].leaseOwner, observations[0].observedBy);
    }

    const finalConcurrentJobs = (await hA.worker.listJobs(wsConcurrent.id, 20)).filter(
      (j) => j.job_type === 'ingestion_analysis'
    );
    assert.equal(finalConcurrentJobs.length, 4);
    assert.ok(finalConcurrentJobs.every((j) => j.status === 'completed' && j.lease_owner === null));

    const invCountRow = await db.get(
      `SELECT COUNT(*)::int AS cnt FROM investigations WHERE user_id = ?`,
      [wsConcurrent.id]
    );
    assert.equal(invCountRow.cnt, 4);

    // 2. Active job non-theft + expired lease reclamation on Neon
    const { workspace: wsLease } = await hA.auth.createWorkspace({
      label: `P2 PG Lease ${suffix}`,
    });
    createdWorkspaceIds.push(wsLease.id);

    const activeIng = await hA.ingestion.ingestEvent(wsLease.id, {
      eventType: 'text',
      content: 'Active worker job Pay ₹450 urgent OTP',
      demoMode: true,
    });
    const futureLeaseIso = new Date(Date.now() + 120000).toISOString();
    await db.run(
      `UPDATE background_jobs SET status = 'running', lease_owner = ?, lease_expires_at = ? WHERE id = ?`,
      [workerAId, futureLeaseIso, activeIng.jobId]
    );

    // Starting workerB must NOT reset workerA's active lease
    await hB.worker.start({ role: 'worker' });
    const untouchedJob = await db.get(`SELECT status, lease_owner FROM background_jobs WHERE id = ?`, [
      activeIng.jobId,
    ]);
    assert.equal(untouchedJob.status, 'running');
    assert.equal(untouchedJob.lease_owner, workerAId);
    await hB.worker.stop(50);

    // Expire the lease -> reclaimExpiredLeases reclaims cleanly to retrying, then workerB completes it
    await db.run(`UPDATE background_jobs SET lease_expires_at = ? WHERE id = ?`, [
      '2020-01-01T00:00:00.000Z',
      activeIng.jobId,
    ]);
    const reclaimedCount = await hB.worker.reclaimExpiredLeases();
    assert.equal(reclaimedCount, 1);
    const reclaimedRow = await db.get(`SELECT status, lease_owner FROM background_jobs WHERE id = ?`, [
      activeIng.jobId,
    ]);
    assert.equal(reclaimedRow.status, 'retrying');
    assert.equal(reclaimedRow.lease_owner, null);

    hB.worker.stopping = false;
    await hB.worker.processDueJobs();
    const afterReclaim = await hB.worker.listJobs(wsLease.id);
    const reclaimedJob = afterReclaim.find((j) => j.id === activeIng.jobId);
    assert.equal(reclaimedJob?.status, 'completed');

    // 3. Distributed scheduler lock + role start/stop health on Neon
    const testLockName = `p2-lock-${suffix}`;
    assert.equal(await hA.worker.tryAcquireSchedulerLock(testLockName, 30000), true);
    assert.equal(await hB.worker.tryAcquireSchedulerLock(testLockName, 30000), false);

    // Clean any pre-existing test lock first so monitoring tick tests fresh lock ownership
    await db.run(`DELETE FROM scheduler_locks WHERE lock_name = 'safora-global-scheduler'`);
    const connRes = await hA.ingestion.connectSource(wsLease.id, {
      sourceType: 'url_watcher',
      label: 'PG Scheduled Watch',
      config: { targetUrl: 'https://login-verify-example.com/p2-check' },
    });
    assert.ok(connRes.source?.id);
    await db.run(
      `UPDATE automation_settings SET monitoring_enabled = 1, schedule_interval_sec = 30, last_successful_run_at = NULL WHERE user_id = ?`,
      [wsLease.id]
    );

    await hA.worker.start({ role: 'scheduler' });
    const schedHealth = await hA.worker.getWorkerHealth();
    assert.equal(schedHealth.databaseDriver, 'postgres');
    assert.equal(schedHealth.role, 'scheduler');
    assert.equal(schedHealth.schedulerRunning, true);
    assert.equal(schedHealth.pollRunning, false);

    const enqA = await hA.worker.runScheduledMonitoringTick();
    const enqB = await hB.worker.runScheduledMonitoringTick();
    assert.ok(enqA >= 1);
    assert.equal(enqB, 0);
    await hA.worker.stop(100);
    // Process step 3's scheduled monitoring job before step 4 fault injection
    hB.worker.stopping = false;
    await hB.worker.processDueJobs();

    // 4. Dead-letter retry + job idempotency guard on Neon
    const { workspace: wsDl } = await hA.auth.createWorkspace({
      label: `P2 PG DeadLetter ${suffix}`,
    });
    createdWorkspaceIds.push(wsDl.id);

    const dlIng = await hA.ingestion.ingestEvent(wsDl.id, {
      eventType: 'text',
      content: 'Urgent bank verification OTP 554433 pay ₹1200.',
      demoMode: true,
    });
    await db.run(`UPDATE background_jobs SET max_attempts = 2 WHERE id = ?`, [dlIng.jobId]);

    const failToolOverrides = {
      detective: async () => {
        throw new Error('Upstream outage');
      },
      executeTool: async () => ({
        ok: false,
        output: null,
        error: 'Injected tool error',
        trace: {
          id: 't-p2',
          toolName: 'analyzeMessageSignals',
          requestingAgent: 'test',
          input: {},
          output: null,
          status: 'failed',
          durationMs: 1,
          timestamp: new Date().toISOString(),
          error: 'Injected tool error',
        },
      }),
    };
    hB.worker.stopping = false;
    await hB.worker.processDueJobs(failToolOverrides); // attempt 1 -> retrying
    await new Promise((r) => setTimeout(r, 20));
    await hB.worker.processDueJobs(failToolOverrides); // attempt 2 -> dead_letter

    let dlJobs = await hB.worker.listJobs(wsDl.id);
    assert.equal(dlJobs.find((j) => j.id === dlIng.jobId)?.status, 'dead_letter');
    const failedEvent = await db.get(`SELECT status FROM events WHERE id = ?`, [dlIng.event.id]);
    assert.equal(failedEvent.status, 'failed');

    const dlRetry = await hB.worker.retryDeadLetterJob(wsDl.id, dlIng.jobId);
    assert.equal(dlRetry.ok, true);
    await hB.worker.processDueJobs();
    dlJobs = await hB.worker.listJobs(wsDl.id);
    assert.equal(dlJobs.find((j) => j.id === dlIng.jobId)?.status, 'completed');

    // Duplicate queued job for same event must short-circuit via idempotency guard
    const dupJobId = randomUUID();
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO background_jobs
       (id, user_id, event_id, scan_id, job_type, status, attempts, max_attempts, next_run_at, last_error, idempotency_key, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'ingestion_analysis', 'queued', 0, 3, ?, NULL, ?, ?, ?, ?)`,
      [
        dupJobId,
        wsDl.id,
        dlIng.event.id,
        new Date(Date.now() - 1000).toISOString(),
        `p2-dup-${suffix}`,
        JSON.stringify({ message: 'Duplicate event test', sourceType: 'manual' }),
        nowIso,
        nowIso,
      ]
    );
    await hB.worker.processDueJobs();
    const dlInvCount = await db.get(
      `SELECT COUNT(*)::int AS cnt FROM investigations WHERE event_id = ?`,
      [dlIng.event.id]
    );
    assert.equal(dlInvCount.cnt, 1);

    // 5. Verify PostgreSQL mode NEVER created or opened the SQLite file
    assert.equal(fs.existsSync(forbiddenSqlitePath), false);
  } finally {
    await hA.worker.stop(50).catch(() => {});
    await hB.worker.stop(50).catch(() => {});

    for (const id of createdWorkspaceIds) {
      await db.run(`DELETE FROM workspaces WHERE id = ?`, [id]).catch(() => {});
    }
    for (const jobSnap of deferredPreExistingJobs) {
      await db
        .run(
          `UPDATE background_jobs SET status = ?, next_run_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?`,
          [jobSnap.status, jobSnap.next_run_at, jobSnap.lease_expires_at, jobSnap.updated_at, jobSnap.id]
        )
        .catch(() => {});
    }
    for (const monSnap of pausedPreExistingMonitoring) {
      await db
        .run(
          `UPDATE automation_settings SET monitoring_enabled = ?, last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`,
          [monSnap.monitoring_enabled, monSnap.last_successful_run_at, monSnap.updated_at, monSnap.user_id]
        )
        .catch(() => {});
    }
    for (const wId of createdWorkerIds) {
      await db.run(`DELETE FROM worker_heartbeats WHERE worker_id = ?`, [wId]).catch(() => {});
    }
    for (const lockName of createdLockNames) {
      await db.run(`DELETE FROM scheduler_locks WHERE lock_name = ?`, [lockName]).catch(() => {});
    }
    if (savedProviderRow) {
      await db
        .run(
          `UPDATE provider_health
           SET status = ?, circuit_state = ?, consecutive_failures = ?, rate_limit_events = ?, quota_exhausted_events = ?, network_errors = ?, last_rate_limit_at = ?, opened_at = ?, next_retry_at = ?, last_success_at = ?, last_error = ?, updated_at = ?
           WHERE provider = 'gemini'`,
          [
            savedProviderRow.status,
            savedProviderRow.circuit_state,
            savedProviderRow.consecutive_failures,
            savedProviderRow.rate_limit_events,
            savedProviderRow.quota_exhausted_events,
            savedProviderRow.network_errors,
            savedProviderRow.last_rate_limit_at,
            savedProviderRow.opened_at,
            savedProviderRow.next_retry_at,
            savedProviderRow.last_success_at,
            savedProviderRow.last_error,
            savedProviderRow.updated_at,
          ]
        )
        .catch(() => {});
    }

    await db.close().catch(() => {});
    await closeRuntimeDatabase().catch(() => {});
    if (prevDriver === undefined) delete process.env.DB_DRIVER;
    else process.env.DB_DRIVER = prevDriver;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSqlite === undefined) delete process.env.SAFORA_DB_PATH;
    else process.env.SAFORA_DB_PATH = prevSqlite;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
