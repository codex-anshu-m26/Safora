import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { closeRuntimeDatabase, getRuntimeDatabase } from '../src/db/databaseConfig.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { IngestionService } from '../src/services/ingestionService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { ResponseExecutor } from '../src/services/responseExecutor.js';
import { DbMaintenanceService } from '../src/services/dbMaintenance.js';
import { GeminiClientManager } from '../src/services/geminiService.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';
import { evaluatePolicy } from '../src/services/policyEngine.js';

function invokeApp(app, { method, url, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req = {
      method,
      url,
      originalUrl: url,
      headers: normalizedHeaders,
      body,
      query: {},
      params: {},
      ip: '127.0.0.1',
      get(name) {
        return this.headers[String(name).toLowerCase()];
      },
      on() {
        return this;
      },
    };
    let finished = false;
    const res = {
      statusCode: 200,
      headers: {},
      body: null,
      setHeader(k, v) {
        this.headers[k] = v;
      },
      getHeader(k) {
        return this.headers[k];
      },
      removeHeader() {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      send(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      end(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
      },
    };
    app(req, res, (err) => {
      if (err) reject(err);
      else if (!finished) resolve({ status: 404, body: { error: 'Not found' } });
    });
  });
}

function createPipelineWiring(db, workerId = `p3-worker-${randomUUID().slice(0, 6)}`) {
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
    baseRetryDelayMs: 5,
    maxConcurrentInvestigations: 4,
    maxConcurrentPerUser: 4,
  });
  worker.stopping = true;

  const app = createApp({
    db,
    analyzeRateLimitMax: 200,
    pairRateLimitMax: 50,
    automationDeps: {
      db,
      runtimeDb: db,
      auth,
      notifier,
      ingestion,
      executor,
      worker,
      maintenance,
    },
  });

  return { app, db, auth, notifier, ingestion, executor, maintenance, gemini, worker };
}

test('Phase P3 SQLite pipeline: policy rejection, duplicate action prevention, approve/reject, failure retry, isolation & recovery', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const w = createPipelineWiring(db, 'p3-sqlite-main');

  try {
    // Tenant A and Tenant B workspaces
    const wsA = (await invokeApp(w.app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'P3 Tenant A' } })).body;
    const wsB = (await invokeApp(w.app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'P3 Tenant B' } })).body;
    const headersA = { authorization: `Bearer ${wsA.workspaceToken}` };
    const headersB = { authorization: `Bearer ${wsB.workspaceToken}` };

    // 1. Ingest event -> Duplicate prevention -> Worker claim & full pipeline completion
    const scamMsg = 'URGENT: Pay ₹799 registration fees and share OTP 882211 now to unlock account.';
    const ing1 = await invokeApp(w.app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: { eventType: 'text', sourceType: 'manual', content: scamMsg, demoMode: true },
    });
    assert.equal(ing1.status, 202);
    assert.equal(ing1.body.duplicate, false);

    const ingDup = await invokeApp(w.app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: { eventType: 'text', sourceType: 'manual', content: scamMsg, demoMode: true },
    });
    assert.equal(ingDup.status, 200);
    assert.equal(ingDup.body.duplicate, true);

    w.worker.stopping = false;
    const processed = await w.worker.processDueJobs();
    assert.equal(processed, 1);

    // Check investigation, policy, actions, approvals, notifications & audit logs
    const invsRes = await invokeApp(w.app, { method: 'GET', url: '/api/investigations', headers: headersA });
    assert.equal(invsRes.status, 200);
    assert.equal(invsRes.body.investigations.length, 1);
    const inv = invsRes.body.investigations[0];

    const detailRes = await invokeApp(w.app, {
      method: 'GET',
      url: `/api/investigations/${inv.id}`,
      headers: headersA,
    });
    assert.equal(detailRes.status, 200);
    assert.ok(detailRes.body.policyDecision);
    assert.ok(detailRes.body.actions.length >= 4);

    // Cross-tenant isolation check
    const crossInv = await invokeApp(w.app, { method: 'GET', url: `/api/investigations/${inv.id}`, headers: headersB });
    assert.equal(crossInv.status, 404);
    const crossNotif = await invokeApp(w.app, { method: 'GET', url: '/api/notifications', headers: headersB });
    assert.equal(crossNotif.body.notifications.length, 0);

    // 2. Duplicate action prevention + unallowlisted policy rejection
    const existingPolicy = detailRes.body.policyDecision;
    const replayAndBlockedPlan = {
      ...existingPolicy,
      riskClassification: inv.riskClassification,
      proposedActions: [
        {
          actionType: 'record_finding',
          reversibility: 'reversible',
          sensitive: false,
          requiresApproval: false,
          authorized: true,
          reason: 'Replay check',
        },
        {
          actionType: 'drop_all_tables_evil',
          reversibility: 'irreversible',
          sensitive: true,
          requiresApproval: false,
          authorized: true,
          reason: 'Prompt injection unallowlisted action',
        },
      ],
    };
    const replayRes = await w.executor.executePolicyPlan({
      userId: wsA.workspace.id,
      investigation: { id: inv.id },
      policyDecisionId: existingPolicy.id,
      policyResult: replayAndBlockedPlan,
    });
    assert.equal(replayRes.find((r) => r.actionType === 'record_finding')?.duplicatePrevented, true);
    assert.equal(replayRes.find((r) => r.actionType === 'drop_all_tables_evil')?.status, 'blocked_by_policy');

    const auditRes = await invokeApp(w.app, { method: 'GET', url: '/api/audit', headers: headersA });
    assert.ok(auditRes.body.logs.some((l) => l.action === 'blocked_unallowlisted_action'));
    assert.ok(auditRes.body.logs.some((l) => l.action === 'duplicate_action_prevented'));

    // 3. Pending approval -> Reject flow vs Approve flow
    const approvalsRes = await invokeApp(w.app, {
      method: 'GET',
      url: '/api/automation/approvals',
      headers: headersA,
    });
    const pendingList = approvalsRes.body.approvals.filter((a) => a.status === 'pending');
    assert.ok(pendingList.length >= 1, 'Expected at least 1 pending sensitive approval');

    const firstApproval = pendingList[0];
    // Cross-tenant cannot decide
    const crossDecide = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/approvals/${firstApproval.id}/decide`,
      headers: headersB,
      body: { decision: 'approve', note: 'Unauthorized' },
    });
    assert.equal(crossDecide.status, 404);

    // Reject first approval
    const rejectDecide = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/approvals/${firstApproval.id}/decide`,
      headers: headersA,
      body: { decision: 'reject', note: 'False alarm for this action' },
    });
    assert.equal(rejectDecide.status, 200);
    assert.equal(rejectDecide.body.status, 'rejected');

    // Cannot approve after rejection
    const approveAfterReject = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/approvals/${firstApproval.id}/decide`,
      headers: headersA,
      body: { decision: 'approve', note: 'Retry after reject' },
    });
    assert.equal(approveAfterReject.status, 404);

    // Trigger another sensitive action with escalate_case -> approve cleanly
    const critInvId = randomUUID();
    const critPolId = randomUUID();
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO investigations (id, user_id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, created_at, completed_at)
       VALUES (?, ?, NULL, NULL, 'manual', 'completed', 'open', 'HIGH CONCERN', 'critical', 90, 'low', 'high', 'Critical threat', '[]', '{}', ?, ?)`,
      [critInvId, wsA.workspace.id, nowIso, nowIso]
    );
    const critPolicy = evaluatePolicy({
      job: { toolTraces: [{ status: 'success' }, { status: 'success' }] },
      finalReport: {
        concernLevel: 'HIGH CONCERN',
        incompleteAssessment: false,
        guardianReview: { verdict: 'APPROVE' },
        evidenceQuotes: ['OTP'],
        warningSignals: [
          { name: 'Upfront Payment Request', severity: 'high' },
          { name: 'OTP Request', severity: 'high' },
          { name: 'Urgency', severity: 'high' },
        ],
      },
      settings: await w.notifier.getSettings(wsA.workspace.id),
      connectedSources: [],
    });
    await db.run(
      `INSERT INTO policy_decisions (id, user_id, investigation_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [
        critPolId,
        wsA.workspace.id,
        critInvId,
        critPolicy.riskClassification,
        critPolicy.evidenceQuality,
        critPolicy.falsePositiveProbability,
        critPolicy.decision,
        JSON.stringify(critPolicy.evaluatedRules),
        JSON.stringify(critPolicy.proposedActions),
        nowIso,
      ]
    );
    const execCrit = await w.executor.executePolicyPlan({
      userId: wsA.workspace.id,
      investigation: { id: critInvId, concern_level: 'HIGH CONCERN' },
      policyDecisionId: critPolId,
      policyResult: critPolicy,
    });
    const escApp = execCrit.find((r) => r.actionType === 'escalate_case' && r.status === 'pending_approval');
    assert.ok(escApp?.approvalId);

    const approveRes = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/approvals/${escApp.approvalId}/decide`,
      headers: headersA,
      body: { decision: 'approve', note: 'Confirmed escalation' },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.status, 'approved');
    const updatedCritInv = await db.get(`SELECT threat_status FROM investigations WHERE id = ?`, [critInvId]);
    assert.equal(updatedCritInv.threat_status, 'escalated');

    // 4. Action execution failure & retry recovery (including retry failure handling)
    const failActionInvId = randomUUID();
    const failActionPolId = randomUUID();
    await db.run(
      `INSERT INTO investigations (id, user_id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, created_at, completed_at)
       VALUES (?, ?, NULL, NULL, 'manual', 'completed', 'open', 'HIGH CONCERN', 'high', 80, 'low', 'high', 'Action fail test', '[]', '{}', ?, ?)`,
      [failActionInvId, wsA.workspace.id, nowIso, nowIso]
    );
    await db.run(
      `INSERT INTO policy_decisions (id, user_id, investigation_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
       VALUES (?, ?, ?, 'high', 'high', 'low', 0, 'allow', '[]', '[]', ?)`,
      [failActionPolId, wsA.workspace.id, failActionInvId, nowIso]
    );
    const flakyNotifier = {
      async createNotification() {
        throw new Error('Transient notifier failure');
      },
    };
    const flakyExecutor = new ResponseExecutor(db, w.auth, flakyNotifier);
    const failExec = await flakyExecutor.executePolicyPlan({
      userId: wsA.workspace.id,
      investigation: { id: failActionInvId },
      policyDecisionId: failActionPolId,
      policyResult: {
        riskClassification: 'high',
        proposedActions: [
          {
            actionType: 'send_notification',
            reversibility: 'reversible',
            sensitive: false,
            requiresApproval: false,
            authorized: true,
            reason: 'Simulated action failure test',
          },
        ],
      },
    });
    assert.equal(failExec[0].status, 'failed');

    // Retry while notifier still fails -> returns { ok: false } cleanly without crashing
    const failedRetryAttempt = await flakyExecutor.retryFailedAction(wsA.workspace.id, failExec[0].actionId);
    assert.equal(failedRetryAttempt.ok, false);

    // Retry once notifier recovers -> succeeds & updates action status to executed
    const recoveredRetry = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/actions/${failExec[0].actionId}/retry`,
      headers: headersA,
    });
    assert.equal(recoveredRetry.status, 200);
    assert.equal(recoveredRetry.body.ok, true);

    // 5. Investigation failure -> Exponential retry -> Dead-letter -> Manual recovery & job visibility
    w.worker.stopping = true;
    const failIng = await invokeApp(w.app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: { eventType: 'text', sourceType: 'manual', content: 'Critical failure test OTP 998877 pay ₹500', demoMode: true },
    });
    await new Promise((r) => setImmediate(r));
    await db.run(`UPDATE background_jobs SET max_attempts = 2 WHERE id = ?`, [failIng.body.jobId]);
    w.worker.stopping = false;

    const failOverrides = {
      detective: async () => {
        throw new Error('Injected pipeline failure');
      },
      executeTool: async () => ({
        ok: false,
        output: null,
        error: 'Injected tool error',
        trace: { id: 't', toolName: 'analyzeMessageSignals', requestingAgent: 't', input: {}, output: null, status: 'failed', durationMs: 1, timestamp: new Date().toISOString(), error: 'Injected tool error' },
      }),
    };
    await w.worker.processDueJobs(failOverrides);
    await new Promise((r) => setTimeout(r, 15));
    await w.worker.processDueJobs(failOverrides);

    let jobsListRes = await invokeApp(w.app, { method: 'GET', url: '/api/automation/jobs', headers: headersA });
    const dlJob = jobsListRes.body.jobs.find((j) => j.id === failIng.body.jobId);
    assert.equal(dlJob.status, 'dead_letter');

    const dlRetryRes = await invokeApp(w.app, {
      method: 'POST',
      url: `/api/automation/jobs/${failIng.body.jobId}/retry`,
      headers: headersA,
    });
    assert.equal(dlRetryRes.status, 200);
    await w.worker.processDueJobs();

    jobsListRes = await invokeApp(w.app, { method: 'GET', url: '/api/automation/jobs', headers: headersA });
    assert.equal(jobsListRes.body.jobs.find((j) => j.id === failIng.body.jobId).status, 'completed');

    // Notifications created & readable
    const notifsA = await invokeApp(w.app, { method: 'GET', url: '/api/notifications', headers: headersA });
    assert.ok(notifsA.body.notifications.some((n) => n.type === 'pending_approval'));
    assert.ok(notifsA.body.notifications.some((n) => n.type === 'job_failure'));
  } finally {
    await w.worker.stop(50).catch(() => {});
    await db.close();
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('Phase P3 Live Neon PostgreSQL full end-to-end automation pipeline & concurrent isolation', async (t) => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  const prevDriver = process.env.DB_DRIVER;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlite = process.env.SAFORA_DB_PATH;
  const prevGeminiKey = process.env.GEMINI_API_KEY;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-p3-pg-'));
  const forbiddenSqlitePath = path.join(tmpDir, 'must-never-exist.db');

  process.env.DB_DRIVER = 'postgres';
  process.env.DATABASE_URL = testDbUrl;
  process.env.SAFORA_DB_PATH = forbiddenSqlitePath;
  delete process.env.GEMINI_API_KEY;

  const db = getRuntimeDatabase({ fresh: true });
  const suffix = randomUUID().slice(0, 8);
  const wA = createPipelineWiring(db, `pg-p3-a-${suffix}`);
  const wB = createPipelineWiring(db, `pg-p3-b-${suffix}`);

  const createdWorkspaceIds = [];
  const workerIds = [`pg-p3-a-${suffix}`, `pg-p3-b-${suffix}`];
  let savedProviderRow = null;
  let deferredJobs = [];
  let pausedMonitoring = [];

  try {
    savedProviderRow = await db.get(`SELECT * FROM provider_health WHERE provider = 'gemini'`);
    deferredJobs = await db.all(
      `SELECT id, status, next_run_at, lease_expires_at, updated_at FROM background_jobs WHERE status IN ('queued', 'retrying', 'running')`
    );
    if (deferredJobs.length > 0) {
      await db.run(`UPDATE background_jobs SET next_run_at = ? WHERE status IN ('queued', 'retrying')`, [
        '2099-01-01T00:00:00.000Z',
      ]);
      await db.run(`UPDATE background_jobs SET lease_expires_at = ? WHERE status = 'running'`, [
        '2099-01-01T00:00:00.000Z',
      ]);
    }
    pausedMonitoring = await db.all(
      `SELECT user_id, monitoring_enabled, last_successful_run_at, updated_at FROM automation_settings WHERE monitoring_enabled = 1`
    );
    if (pausedMonitoring.length > 0) {
      await db.run(`UPDATE automation_settings SET monitoring_enabled = 0 WHERE monitoring_enabled = 1`);
    }

    // Create 2 isolated tenants
    const wsA = (await invokeApp(wA.app, { method: 'POST', url: '/api/auth/workspace', body: { label: `P3 Neon A ${suffix}` } })).body;
    const wsB = (await invokeApp(wA.app, { method: 'POST', url: '/api/auth/workspace', body: { label: `P3 Neon B ${suffix}` } })).body;
    createdWorkspaceIds.push(wsA.workspace.id, wsB.workspace.id);
    const headersA = { authorization: `Bearer ${wsA.workspaceToken}` };
    const headersB = { authorization: `Bearer ${wsB.workspaceToken}` };

    // Ingest 2 suspicious events into Tenant A + 2 into Tenant B cleanly (total 4 concurrent jobs)
    const msgA1 = `P3-${suffix} Urgent OTP 445566 pay ₹900 fee immediately item A1`;
    const msgA2 = `P3-${suffix} Urgent OTP 445577 pay ₹900 fee immediately item A2`;
    const msgB1 = `P3-${suffix} Urgent OTP 445588 pay ₹900 fee immediately item B1`;
    const msgB2 = `P3-${suffix} Urgent OTP 445599 pay ₹900 fee immediately item B2`;

    for (const [hdrs, msg] of [
      [headersA, msgA1],
      [headersA, msgA2],
      [headersB, msgB1],
      [headersB, msgB2],
    ]) {
      const r = await invokeApp(wA.app, {
        method: 'POST',
        url: '/api/events/ingest',
        headers: hdrs,
        body: { eventType: 'text', sourceType: 'manual', content: msg, demoMode: true },
      });
      assert.equal(r.status, 202);
    }

    // Duplicate event prevented on Neon
    const dupRes = await invokeApp(wA.app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: { eventType: 'text', sourceType: 'manual', content: msgA1, demoMode: true },
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.duplicate, true);

    // Concurrent processing with 2 workers across Neon SKIP LOCKED
    await new Promise((r) => setImmediate(r));
    wA.worker.stopping = false;
    wB.worker.stopping = false;
    const [pA, pB] = await Promise.all([wA.worker.processDueJobs(), wB.worker.processDueJobs()]);
    assert.equal(pA + pB, 4);

    // Tenant A investigations & Tenant B isolation
    const invsA = (await invokeApp(wA.app, { method: 'GET', url: '/api/investigations', headers: headersA })).body.investigations;
    const invsB = (await invokeApp(wA.app, { method: 'GET', url: '/api/investigations', headers: headersB })).body.investigations;
    assert.equal(invsA.length, 2);
    assert.equal(invsB.length, 2);

    const crossRead = await invokeApp(wA.app, {
      method: 'GET',
      url: `/api/investigations/${invsB[0].id}`,
      headers: headersA,
    });
    assert.equal(crossRead.status, 404);

    // Approvals: reject one, approve another in Tenant A
    const appsA = (await invokeApp(wA.app, { method: 'GET', url: '/api/automation/approvals', headers: headersA })).body.approvals;
    assert.ok(appsA.length >= 2);
    const rejRes = await invokeApp(wA.app, {
      method: 'POST',
      url: `/api/automation/approvals/${appsA[0].id}/decide`,
      headers: headersA,
      body: { decision: 'reject', note: 'Neon P3 reject test' },
    });
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.body.status, 'rejected');

    const appRes = await invokeApp(wA.app, {
      method: 'POST',
      url: `/api/automation/approvals/${appsA[1].id}/decide`,
      headers: headersA,
      body: { decision: 'approve', note: 'Neon P3 approve test' },
    });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body.status, 'approved');

    // Audit trail & notifications & status overview on Neon
    const overviewA = await invokeApp(wA.app, { method: 'GET', url: '/api/automation/overview', headers: headersA });
    assert.equal(overviewA.status, 200);
    assert.equal(overviewA.body.integrity.ok, true);
    assert.equal(overviewA.body.integrity.driver, 'postgres');
    assert.ok(overviewA.body.notifications.length >= 2);
    assert.ok(overviewA.body.auditLogs.length >= 4);
    assert.equal(fs.existsSync(forbiddenSqlitePath), false);
  } finally {
    await wA.worker.stop(50).catch(() => {});
    await wB.worker.stop(50).catch(() => {});

    for (const id of createdWorkspaceIds) {
      await db.run(`DELETE FROM workspaces WHERE id = ?`, [id]).catch(() => {});
    }
    for (const snap of deferredJobs) {
      await db
        .run(
          `UPDATE background_jobs SET status = ?, next_run_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?`,
          [snap.status, snap.next_run_at, snap.lease_expires_at, snap.updated_at, snap.id]
        )
        .catch(() => {});
    }
    for (const mon of pausedMonitoring) {
      await db
        .run(
          `UPDATE automation_settings SET monitoring_enabled = ?, last_successful_run_at = ?, updated_at = ? WHERE user_id = ?`,
          [mon.monitoring_enabled, mon.last_successful_run_at, mon.updated_at, mon.user_id]
        )
        .catch(() => {});
    }
    for (const wId of workerIds) {
      await db.run(`DELETE FROM worker_heartbeats WHERE worker_id = ?`, [wId]).catch(() => {});
    }
    if (savedProviderRow) {
      await db
        .run(
          `UPDATE provider_health SET status = ?, circuit_state = ?, consecutive_failures = ?, rate_limit_events = ?, quota_exhausted_events = ?, network_errors = ?, last_rate_limit_at = ?, opened_at = ?, next_retry_at = ?, last_success_at = ?, last_error = ?, updated_at = ? WHERE provider = 'gemini'`,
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
