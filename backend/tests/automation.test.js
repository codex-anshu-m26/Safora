import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Socket } from 'node:net';
import { createDatabase } from '../src/db/database.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { IngestionService, validateSafeExternalUrl } from '../src/services/ingestionService.js';
import { ResponseExecutor } from '../src/services/responseExecutor.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';
import { DbMaintenanceService } from '../src/services/dbMaintenance.js';
import { evaluatePolicy } from '../src/services/policyEngine.js';
import { AnalysisOrchestrator } from '../src/orchestrator/orchestrator.js';
import { createApp } from '../src/app.js';

function createIsolatedAutomationEnv({ defaultJobTimeoutMs = 45000 } = {}) {
  const db = createDatabase(':memory:');
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db);
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const orch = new AnalysisOrchestrator({ db });
  const worker = new BackgroundJobWorker({
    db,
    orch,
    executor,
    notifier,
    auth,
    ingestion,
    maintenance,
    baseRetryDelayMs: 5,
    defaultJobTimeoutMs,
    maxConcurrentPerUser: 2,
  });

  const app = createApp({
    db,
    automationDeps: { db, auth, notifier, ingestion, executor, worker, maintenance },
  });

  return { db, auth, notifier, ingestion, executor, maintenance, orch, worker, app };
}

function invokeApp(app, { method = 'GET', url = '/', body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const rawBody = body ? JSON.stringify(body) : '';
    const socket = new Socket();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(rawBody)),
      ...headers,
    };
    if (rawBody) req.push(rawBody);
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

const CRITICAL_SCAM_MSG =
  'Congratulations! Selected for work-from-home job earning ₹5,000 daily. Share OTP 491204 and pay ₹799 registration fees today at https://bit.ly/fake-job-pay or call 9876543210.';

test('URL validation blocks unsafe schemes, SSRF private/IPv6/metadata hosts, and credentials while allowing public HTTPS', () => {
  assert.equal(validateSafeExternalUrl('javascript:alert(1)').valid, false);
  assert.equal(validateSafeExternalUrl('http://127.0.0.1:3001/admin').valid, false);
  assert.equal(validateSafeExternalUrl('http://[::1]:3001/admin').valid, false);
  assert.equal(validateSafeExternalUrl('http://0.0.0.0:3001/').valid, false);
  assert.equal(validateSafeExternalUrl('http://169.254.169.254/latest/meta-data/').valid, false);
  assert.equal(validateSafeExternalUrl('http://[fe80::1]/').valid, false);
  assert.equal(validateSafeExternalUrl('http://[fc00::1]/').valid, false);
  assert.equal(validateSafeExternalUrl('http://metadata.google.internal/computeMetadata/v1/').valid, false);
  assert.equal(validateSafeExternalUrl('http://192.168.1.10/login').valid, false);
  assert.equal(validateSafeExternalUrl('https://user:pass@verify-account-example.com/').valid, false);
  assert.equal(validateSafeExternalUrl('https://verify-account-example.com/login').valid, true);
});

test('Webhook signature verification enforces timing-safe x-webhook-secret and disconnected-source denial', async () => {
  const { app, worker } = createIsolatedAutomationEnv();
  const ws = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'Webhook Sec' } })).json();
  const authHeader = { authorization: `Bearer ${ws.workspaceToken}` };

  const created = await invokeApp(app, {
    method: 'POST',
    url: '/api/integrations',
    headers: authHeader,
    body: { sourceType: 'webhook_feed', label: 'Signed Webhook' },
  });
  assert.equal(created.status, 201);
  const { source, webhookSecret } = created.json();
  assert.ok(webhookSecret && webhookSecret.length >= 32);

  // Missing or invalid secret -> 401
  const noSecret = await invokeApp(app, {
    method: 'POST',
    url: `/api/events/webhook/${source.id}`,
    body: { eventType: 'text', content: 'Test event without secret' },
  });
  assert.equal(noSecret.status, 401);

  const badSecret = await invokeApp(app, {
    method: 'POST',
    url: `/api/events/webhook/${source.id}`,
    headers: { 'x-webhook-secret': 'wrong-secret' },
    body: { eventType: 'text', content: 'Test event with bad secret' },
  });
  assert.equal(badSecret.status, 401);

  // Valid secret -> 202 and processed by worker
  const validHook = await invokeApp(app, {
    method: 'POST',
    url: `/api/events/webhook/${source.id}`,
    headers: { 'x-webhook-secret': webhookSecret },
    body: { eventType: 'text', content: 'Team sync moved to Room 12.', demoMode: true },
  });
  assert.equal(validHook.status, 202);
  await worker.processDueJobs();

  // Disconnecting source immediately invalidates webhook ingestion -> 401
  await invokeApp(app, {
    method: 'PATCH',
    url: `/api/integrations/${source.id}/status`,
    headers: authHeader,
    body: { status: 'disconnected' },
  });
  const afterDisconnect = await invokeApp(app, {
    method: 'POST',
    url: `/api/events/webhook/${source.id}`,
    headers: { 'x-webhook-secret': webhookSecret },
    body: { eventType: 'text', content: 'Should be rejected after disconnect' },
  });
  assert.equal(afterDisconnect.status, 401);
});

test('End-to-end automated ingestion, PII redaction, duplicate prevention, 3-agent run, policy & approval workflow', async () => {
  const { worker, app } = createIsolatedAutomationEnv();

  // 1. Create workspace
  const wsRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/auth/workspace',
    body: { label: 'User A Workspace' },
  });
  assert.equal(wsRes.status, 201);
  const { workspaceToken } = wsRes.json();
  const authHeader = { authorization: `Bearer ${workspaceToken}` };

  // 2. Ingest critical scam message (with demoMode=true for deterministic test run)
  const ingestRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/events/ingest',
    headers: authHeader,
    body: {
      eventType: 'text',
      sourceType: 'manual',
      content: CRITICAL_SCAM_MSG,
      demoMode: true,
    },
  });
  assert.equal(ingestRes.status, 202);
  const ingestBody = ingestRes.json();
  assert.equal(ingestBody.duplicate, false);
  // Stored preview must redact OTP and phone number
  assert.equal(ingestBody.event.redacted_preview.includes('491204'), false);
  assert.equal(ingestBody.event.redacted_preview.includes('9876543210'), false);

  // 3. Duplicate ingestion within dedup window is prevented
  const dupRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/events/ingest',
    headers: authHeader,
    body: {
      eventType: 'text',
      sourceType: 'manual',
      content: CRITICAL_SCAM_MSG,
      demoMode: true,
    },
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json().duplicate, true);

  // 4. Process due background jobs
  const count = await worker.processDueJobs();
  assert.equal(count, 1);

  // 5. Verify investigation, deterministic risk classification, notifications, and pending approvals
  const overviewRes = await invokeApp(app, {
    method: 'GET',
    url: '/api/automation/overview',
    headers: authHeader,
  });
  assert.equal(overviewRes.status, 200);
  const overview = overviewRes.json();
  assert.equal(overview.investigations.length, 1);
  assert.equal(overview.investigations[0].concernLevel, 'HIGH CONCERN');
  assert.ok(['high', 'critical'].includes(overview.investigations[0].riskClassification));
  assert.ok(overview.approvals.some((a) => a.status === 'pending'));
  assert.ok(overview.notifications.length >= 1);
  // Honest email status when no provider configured
  assert.equal(overview.notifications[0].emailStatus, 'not_configured');

  // 6. Approve pending sensitive action -> executes and records audit log
  const pendingApproval = overview.approvals.find((a) => a.status === 'pending');
  const approveRes = await invokeApp(app, {
    method: 'POST',
    url: `/api/automation/approvals/${pendingApproval.id}/decide`,
    headers: authHeader,
    body: { decision: 'approve', note: 'Verified threat' },
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json().status, 'approved');

  const afterOverview = (
    await invokeApp(app, { method: 'GET', url: '/api/automation/overview', headers: authHeader })
  ).json();
  assert.ok(afterOverview.auditLogs.some((l) => l.action.startsWith('approved_and_executed:')));
});

test('Retry with exponential backoff, dead-letter queue, job failure alert, and manual recovery', async () => {
  const { auth, ingestion, worker, notifier } = createIsolatedAutomationEnv();
  const { workspace } = await auth.createWorkspace({ label: 'Retry Test' });

  const ing = await ingestion.ingestEvent(workspace.id, {
    eventType: 'text',
    content: CRITICAL_SCAM_MSG,
    demoMode: true,
  });
  assert.equal(ing.ok, true);

  // Force all agents to fail cleanly by passing failing detective + failing tool
  const failOverrides = {
    detective: async () => {
      throw new Error('Upstream outage');
    },
    executeTool: async () => ({
      ok: false,
      output: null,
      error: 'Tool failed',
      trace: {
        id: 't1',
        toolName: 'analyzeMessageSignals',
        requestingAgent: 'test',
        input: {},
        output: null,
        status: 'failed',
        durationMs: 1,
        timestamp: new Date().toISOString(),
        error: 'Tool failed',
      },
    }),
  };

  // Attempt 1 -> retrying
  await worker.processDueJobs(failOverrides);
  let jobs = await worker.listJobs(workspace.id);
  assert.equal(jobs[0].status, 'retrying');
  assert.equal(jobs[0].attempts, 1);

  await new Promise((r) => setTimeout(r, 15));
  // Attempt 2 -> retrying
  await worker.processDueJobs(failOverrides);
  jobs = await worker.listJobs(workspace.id);
  assert.equal(jobs[0].status, 'retrying');
  assert.equal(jobs[0].attempts, 2);

  await new Promise((r) => setTimeout(r, 25));
  // Attempt 3 -> dead_letter + job_failure notification
  await worker.processDueJobs(failOverrides);
  jobs = await worker.listJobs(workspace.id);
  assert.equal(jobs[0].status, 'dead_letter');
  assert.equal(jobs[0].attempts, 3);

  const notifs = await notifier.list(workspace.id);
  assert.ok(notifs.notifications.some((n) => n.type === 'job_failure'));

  // Retry dead-letter job -> recovers with normal demo agents
  const retryRes = await worker.retryDeadLetterJob(workspace.id, jobs[0].id);
  assert.equal(retryRes.ok, true);
  await worker.processDueJobs();
  jobs = await worker.listJobs(workspace.id);
  assert.equal(jobs[0].status, 'completed');
});

test('Crash recovery resets interrupted running jobs and scheduled monitoring runs authorized URL watchers', async () => {
  const { db, auth, ingestion, worker, app } = createIsolatedAutomationEnv();
  const { workspace, workspaceToken } = await auth.createWorkspace({ label: 'Scheduler Test' });
  const authHeader = { authorization: `Bearer ${workspaceToken}` };

  // Connect authorized URL watcher & enable monitoring
  const connRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/integrations',
    headers: authHeader,
    body: {
      sourceType: 'url_watcher',
      label: 'Phishing Watch',
      config: { targetUrl: 'https://login-verify-example.com/claim' },
    },
  });
  assert.equal(connRes.status, 201);

  await invokeApp(app, {
    method: 'PATCH',
    url: '/api/automation/settings',
    headers: authHeader,
    body: { monitoringEnabled: true, scheduleIntervalSec: 30 },
  });

  // Trigger scheduled tick -> enqueues scheduled URL check
  const enqueued = await worker.runScheduledMonitoringTick();
  assert.equal(enqueued, 1);

  // Simulate crash mid-job (`status = 'running'`) and verify recovery resets to `'queued'`
  const job = (await worker.listJobs(workspace.id))[0];
  db.prepare(`UPDATE background_jobs SET status = 'running' WHERE id = ?`).run(job.id);
  const recovered = await worker.recoverInterruptedJobs();
  assert.equal(recovered, 1);
  assert.equal((await worker.listJobs(workspace.id))[0].status, 'queued');

  // Pause & disconnect integration -> sends integration_disconnected notification and blocks new events
  const sourceId = connRes.json().source.id;
  await invokeApp(app, {
    method: 'PATCH',
    url: `/api/integrations/${sourceId}/status`,
    headers: authHeader,
    body: { status: 'disconnected' },
  });

  const blockedIngest = await ingestion.ingestEvent(workspace.id, {
    sourceId,
    sourceType: 'url_watcher',
    eventType: 'url',
    url: 'https://login-verify-example.com/claim',
  });
  assert.equal(blockedIngest.ok, false);
  assert.equal(blockedIngest.status, 409);
});

test('User isolation & deterministic policy engine block cross-tenant access and prompt-injected actions', async () => {
  const { app } = createIsolatedAutomationEnv();

  const wsA = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'A' } })).json();
  const wsB = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'B' } })).json();

  // User A connects a webhook feed
  const hookRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/integrations',
    headers: { authorization: `Bearer ${wsA.workspaceToken}` },
    body: { sourceType: 'webhook_feed', label: 'A Webhook' },
  });
  const sourceA = hookRes.json().source;

  // User B cannot see or modify User A's integrations or events
  const listB = (
    await invokeApp(app, {
      method: 'GET',
      url: '/api/integrations',
      headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    })
  ).json();
  assert.equal(listB.sources.length, 0);

  const patchB = await invokeApp(app, {
    method: 'PATCH',
    url: `/api/integrations/${sourceA.id}/status`,
    headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    body: { status: 'disconnected' },
  });
  assert.equal(patchB.status, 404);

  // Policy engine independently enforces approval for sensitive actions regardless of AI text
  const policy = evaluatePolicy({
    job: { toolTraces: [{ status: 'success' }, { status: 'success' }] },
    finalReport: {
      concernLevel: 'HIGH CONCERN',
      incompleteAssessment: false,
      guardianReview: { verdict: 'APPROVE' },
      evidenceQuotes: ['Pay ₹799 registration fees today', 'Send OTP 123456'],
      warningSignals: [
        { name: 'Upfront Payment Request', severity: 'high' },
        { name: 'OTP or Password Request', severity: 'high' },
        { name: 'Pressure to Act Immediately', severity: 'high' },
      ],
    },
    settings: { riskThreshold: 'medium', autoExecuteLowRisk: true, requireApprovalSensitive: true },
    connectedSources: [],
  });
  assert.equal(policy.riskClassification, 'critical');
  assert.equal(policy.decision, 'require_approval');
  assert.ok(policy.proposedActions.some((a) => a.actionType === 'escalate_case' && a.requiresApproval));
});

test('Phase 2 Continuous: worker heartbeats, lease expiration, job timeout, and graceful stop', async () => {
  const { db, auth, ingestion, worker, app } = createIsolatedAutomationEnv({
    defaultJobTimeoutMs: 30,
  });
  const { workspace } = await auth.createWorkspace({ label: 'Worker Lease Test' });

  await worker.start();
  const healthRes = await invokeApp(app, { method: 'GET', url: '/api/worker/health' });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json().status, 'ok');
  assert.equal(healthRes.json().integrity.ok, true);
  assert.equal(healthRes.json().workers[0].status, 'running');

  // Stop timers before manual controlled ticks
  await worker.stop(50);
  const stoppedHealth = (await invokeApp(app, { method: 'GET', url: '/api/worker/health' })).json();
  assert.equal(stoppedHealth.workers[0].status, 'stopped');

  // Reclaim expired lease
  const ing = await ingestion.ingestEvent(workspace.id, {
    eventType: 'text',
    content: CRITICAL_SCAM_MSG,
    demoMode: true,
  });
  const past = new Date(Date.now() - 10000).toISOString();
  db.prepare(
    `UPDATE background_jobs SET status = 'running', lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?`
  ).run(past, ing.jobId);

  const reclaimed = await worker.reclaimExpiredLeases();
  assert.equal(reclaimed, 1);
  assert.equal((await worker.listJobs(workspace.id))[0].status, 'retrying');

  // Job timeout handling: hung agent triggers timeout -> retrying
  worker.stopping = false;
  await worker.processDueJobs({
    detective: () => new Promise(() => {}), // never resolves
  });
  const afterTimeout = (await worker.listJobs(workspace.id))[0];
  assert.equal(afterTimeout.status, 'retrying');
  assert.ok(afterTimeout.last_error.includes('exceeded timeout'));
});

test('Phase 2 Continuous: deterministic AI pre-filter skips 3-agent LLM calls on benign routine text', async () => {
  const { auth, ingestion, worker, maintenance } = createIsolatedAutomationEnv();
  const { workspace } = await auth.createWorkspace({ label: 'PreFilter Test' });

  await ingestion.ingestEvent(workspace.id, {
    eventType: 'text',
    content: 'Reminder: team sync is at 3 PM in Conference Room B with your notebook.',
    demoMode: false,
  });

  await worker.processDueJobs();
  const metrics = await maintenance.getMetrics(workspace.id);
  assert.equal(metrics.totalInvestigations, 1);
  assert.equal(metrics.preFilteredInvestigations, 1);
});

test('Phase 2 Continuous: source failure escalation, persistent notification delivery, and DB backup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-backup-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = createDatabase(dbPath);
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db, tmpDir);

  try {
    const { workspace } = await auth.createWorkspace({ label: 'Source & Delivery Test' });
    const { source } = await ingestion.connectSource(workspace.id, {
      sourceType: 'api_integration',
      label: 'Threat Feed API',
      config: { targetUrl: 'https://feeds.example.com/events' },
    });

    // 3 consecutive failures transition source to 'unavailable' and create notification
    await ingestion.recordSourceSyncFailure(workspace.id, source.id, 'HTTP 503');
    await ingestion.recordSourceSyncFailure(workspace.id, source.id, 'HTTP 503');
    await ingestion.recordSourceSyncFailure(workspace.id, source.id, 'HTTP 503');
    const updatedSrc = (await ingestion.listSources(workspace.id))[0];
    assert.equal(updatedSrc.status, 'unavailable');
    assert.equal(updatedSrc.consecutiveFailures, 3);
    assert.ok((await notifier.list(workspace.id)).notifications.some((n) => n.type === 'source_unavailable'));

    // Notification email delivery tracks provider confirmation honestly
    db.prepare(`UPDATE automation_settings SET email_notifications_enabled = 1 WHERE user_id = ?`).run(
      workspace.id
    );
    const prevWebhook = process.env.EMAIL_WEBHOOK_URL;
    process.env.EMAIL_WEBHOOK_URL = 'https://mailer.example.com/send';
    try {
      const notifRes = await notifier.createNotification(workspace.id, {
        type: 'high_priority_threat',
        severity: 'high',
        title: 'Critical Alert',
        message: 'Test alert',
        dedupKey: 'test-email-confirm',
      });
      // Global fetch fails (no network), so it should NOT mark delivered; retryable queued!
      assert.equal(notifRes.notification.emailStatus, 'queued');

      // With confirmed 2xx provider response -> marks delivered
      const deliveredCount = await notifier.processPendingDeliveries({
        fetchFn: async () => ({ ok: true, status: 202 }),
      });
      assert.equal(deliveredCount, 1);
      assert.equal(
        (await notifier.getById(workspace.id, notifRes.notification.id)).emailStatus,
        'delivered'
      );
    } finally {
      if (prevWebhook === undefined) delete process.env.EMAIL_WEBHOOK_URL;
      else process.env.EMAIL_WEBHOOK_URL = prevWebhook;
    }

    // Integrity check & VACUUM INTO backup
    assert.equal((await maintenance.checkIntegrity()).ok, true);
    const backup = await maintenance.createBackup();
    assert.equal(backup.ok, true);
    assert.ok(fs.existsSync(path.join(tmpDir, backup.filename)));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
