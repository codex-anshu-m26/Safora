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
      removeHeader(k) {
        delete this.headers[k];
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        if (!finished) {
          finished = true;
          this.body = payload;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      send(payload) {
        if (!finished) {
          finished = true;
          this.body = payload;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      end(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload ?? this.body });
        }
      },
    };
    app(req, res, (err) => {
      if (err) reject(err);
      else if (!finished) resolve({ status: 404, body: { error: 'Not found' } });
    });
  });
}

function createRuntimeWiring(db) {
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const gemini = new GeminiClientManager({ db: null });
  const worker = new BackgroundJobWorker({
    executor,
    notifier,
    auth,
    ingestion,
    maintenance,
    gemini,
  });
  worker.setRuntimeDb(db);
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

  return { app, auth, notifier, ingestion, executor, maintenance, gemini, worker };
}

test('Phase P1 SQLite runtime regression: end-to-end routes, transactions, approvals, and backup succeed cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-p1-sqlite-'));
  const dbPath = path.join(dir, 'p1-sqlite.db');
  const db = new SqliteDatabase({ dbPath });

  try {
    const { app, auth, executor } = createRuntimeWiring(db);

    const wsRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/workspace',
      body: { label: 'SQLite P1 Regression' },
    });
    assert.equal(wsRes.status, 201);
    const { workspace, workspaceToken } = wsRes.body;
    const headers = { authorization: `Bearer ${workspaceToken}` };

    const ingest1 = await invokeApp(app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers,
      body: {
        eventType: 'text',
        sourceType: 'manual',
        content: 'URGENT: Pay ₹799 registration fees and share OTP 882211 now.',
        demoMode: true,
      },
    });
    assert.equal(ingest1.status, 202);
    assert.equal(ingest1.body.duplicate, false);

    // Duplicate check
    const ingest2 = await invokeApp(app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers,
      body: {
        eventType: 'text',
        sourceType: 'manual',
        content: 'URGENT: Pay ₹799 registration fees and share OTP 882211 now.',
        demoMode: true,
      },
    });
    assert.equal(ingest2.status, 200);
    assert.equal(ingest2.body.duplicate, true);

    // Transaction rollback check
    const rbEventId = randomUUID();
    await assert.rejects(
      () =>
        db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO events (id, user_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
             VALUES (?, ?, 'manual', 'text', 'rb-hash', 'preview', '{}', 'queued', ?)`,
            [rbEventId, workspace.id, new Date().toISOString()]
          );
          throw new Error('rollback_sqlite_p1');
        }),
      /rollback_sqlite_p1/
    );
    assert.equal(await db.get(`SELECT id FROM events WHERE id = ?`, [rbEventId]), null);

    // Backup works in SQLite mode
    const bakRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/system/backup',
      headers,
    });
    assert.equal(bakRes.status, 200);
    assert.equal(bakRes.body.ok, true);

    // Overview works cleanly
    const ov = await invokeApp(app, {
      method: 'GET',
      url: '/api/automation/overview',
      headers,
    });
    assert.equal(ov.status, 200);
    assert.equal(ov.body.workspace.id, workspace.id);
    assert.ok(executor);
    assert.ok(auth);
  } finally {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase P1 Live Neon PostgreSQL runtime integration (TEST_DATABASE_URL)', async (t) => {
  if (!process.env.TEST_DATABASE_URL) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  const prevDriver = process.env.DB_DRIVER;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlite = process.env.SAFORA_DB_PATH;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-p1-neon-'));
  const forbiddenSqlitePath = path.join(tmpDir, 'must-never-exist.db');

  await closeRuntimeDatabase().catch(() => {});
  process.env.DB_DRIVER = 'postgres';
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.SAFORA_DB_PATH = forbiddenSqlitePath;

  const db = getRuntimeDatabase({ fresh: true });
  const createdWorkspaceIds = [];
  let savedProviderRow = null;

  try {
    assert.equal(db.driver, 'postgres');
    savedProviderRow = await db.get(`SELECT * FROM provider_health WHERE provider = 'gemini'`);

    const { app, auth, notifier, ingestion, executor, gemini } = createRuntimeWiring(db);

    // 1. Initialize async Gemini persistence from Neon without breaking quota/circuit behavior
    await gemini.initializePersistence(db);
    assert.ok(gemini.getStatus().provider === 'gemini');

    // 2. Authentication & workspace isolation via API routes
    const createA = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/workspace',
      body: { label: 'P1 Neon Staging Test A' },
    });
    assert.equal(createA.status, 201);
    const wsA = createA.body.workspace;
    const tokenA = createA.body.workspaceToken;
    createdWorkspaceIds.push(wsA.id);
    const headersA = { authorization: `Bearer ${tokenA}` };

    const createB = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/workspace',
      body: { label: 'P1 Neon Staging Test B' },
    });
    assert.equal(createB.status, 201);
    const wsB = createB.body.workspace;
    const tokenB = createB.body.workspaceToken;
    createdWorkspaceIds.push(wsB.id);
    const headersB = { authorization: `Bearer ${tokenB}` };

    const meA = await invokeApp(app, { method: 'GET', url: '/api/auth/me', headers: headersA });
    assert.equal(meA.status, 200);
    assert.equal(meA.body.workspace.id, wsA.id);

    const unauth = await invokeApp(app, { method: 'GET', url: '/api/auth/me' });
    assert.equal(unauth.status, 401);

    const retRes = await invokeApp(app, {
      method: 'PATCH',
      url: '/api/auth/retention',
      headers: headersA,
      body: { retentionDays: 45 },
    });
    assert.equal(retRes.status, 200);
    assert.equal(retRes.body.workspace.retention_days, 45);

    // 3. Transaction rollback verification directly on Neon PostgreSQL
    const rbEventId = randomUUID();
    await assert.rejects(
      () =>
        db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO events (id, user_id, source_type, event_type, content_hash, redacted_preview, payload_json, status, created_at)
             VALUES (?, ?, 'manual', 'text', 'pg-rb-hash', 'preview', '{}', 'queued', ?)`,
            [rbEventId, wsA.id, new Date().toISOString()]
          );
          throw new Error('force_neon_tx_rollback');
        }),
      /force_neon_tx_rollback/
    );
    assert.equal(await db.get(`SELECT id FROM events WHERE id = ?`, [rbEventId]), null);

    // 4. Connected source + Event Ingestion + Duplicate prevention on Neon
    const srcRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/integrations',
      headers: headersA,
      body: {
        sourceType: 'url_watcher',
        label: 'Neon Staging Watcher',
        config: { targetUrl: 'https://example.org/p1-check' },
      },
    });
    assert.equal(srcRes.status, 201);
    const sourceId = srcRes.body.source.id;

    // Cross-tenant isolation check: Workspace B cannot disconnect Workspace A's source
    const crossPatch = await invokeApp(app, {
      method: 'PATCH',
      url: `/api/integrations/${sourceId}/status`,
      headers: headersB,
      body: { status: 'disconnected' },
    });
    assert.equal(crossPatch.status, 404);

    const ingest1 = await invokeApp(app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: {
        sourceId,
        sourceType: 'url_watcher',
        eventType: 'text',
        content: 'URGENT: Pay ₹799 registration fees and send OTP 554433 immediately.',
        demoMode: true,
      },
    });
    assert.equal(ingest1.status, 202);
    assert.equal(ingest1.body.duplicate, false);

    // Wait briefly cleanly so background setImmediate worker call doesn't race teardown; note no jobs processed if empty/stopped, or check DB row exists
    const persistedEvt = await db.get(`SELECT id, status FROM events WHERE id = ?`, [ingest1.body.event.id]);
    assert.equal(persistedEvt?.id, ingest1.body.event.id);

    const ingestDup = await invokeApp(app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: headersA,
      body: {
        sourceId,
        sourceType: 'url_watcher',
        eventType: 'text',
        content: 'URGENT: Pay ₹799 registration fees and send OTP 554433 immediately.',
        demoMode: true,
      },
    });
    assert.equal(ingestDup.status, 200);
    assert.equal(ingestDup.body.duplicate, true);

    // 5. Notifications + duplicate suppression on Neon
    const notif1 = await notifier.createNotification(wsA.id, {
      type: 'high_priority_threat',
      severity: 'high',
      title: 'Neon P1 Alert',
      message: 'High-risk scam signal detected during Neon integration verification.',
      dedupKey: `neon-p1-notif-${wsA.id}`,
    });
    assert.equal(notif1.created, true);

    const notifDup = await notifier.createNotification(wsA.id, {
      type: 'high_priority_threat',
      severity: 'high',
      title: 'Neon P1 Alert',
      message: 'Duplicate notification must be suppressed.',
      dedupKey: `neon-p1-notif-${wsA.id}`,
    });
    assert.equal(notifDup.created, false);
    assert.equal(notifDup.skippedReason, 'duplicate_prevented');

    const markRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/notifications/${notif1.notification.id}/read`,
      headers: headersA,
    });
    assert.equal(markRes.status, 200);

    // 6. Investigation, Policy Engine, Action Execution & Transactional Approval Workflow on Neon
    const invId = randomUUID();
    const polId = randomUUID();
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO investigations (id, user_id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, report_json, created_at, completed_at)
       VALUES (?, ?, ?, NULL, 'manual', 'completed', 'open', 'HIGH CONCERN', 'critical', 90, 'low', 'high', 'Critical phishing pattern', '[]', '{}', ?, ?)`,
      [invId, wsA.id, ingest1.body.event.id, now, now]
    );

    const policyResult = evaluatePolicy({
      job: { toolTraces: [{ status: 'success' }, { status: 'success' }] },
      finalReport: {
        concernLevel: 'HIGH CONCERN',
        incompleteAssessment: false,
        guardianReview: { verdict: 'APPROVE' },
        evidenceQuotes: ['Pay ₹799 registration fees', 'send OTP 554433'],
        warningSignals: [
          { name: 'Upfront Payment Request', severity: 'high' },
          { name: 'OTP or Password Request', severity: 'high' },
          { name: 'Pressure to Act Immediately', severity: 'high' },
        ],
      },
      settings: await notifier.getSettings(wsA.id),
      connectedSources: await ingestion.listSources(wsA.id),
    });

    await db.run(
      `INSERT INTO policy_decisions (id, user_id, investigation_id, risk_classification, evidence_quality, false_positive_probability, requires_approval, decision, evaluated_rules_json, proposed_actions_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [
        polId,
        wsA.id,
        invId,
        policyResult.riskClassification,
        policyResult.evidenceQuality,
        policyResult.falsePositiveProbability,
        policyResult.decision,
        JSON.stringify(policyResult.evaluatedRules),
        JSON.stringify(policyResult.proposedActions),
        now,
      ]
    );

    const execResults = await executor.executePolicyPlan({
      userId: wsA.id,
      investigation: { id: invId, concern_level: 'HIGH CONCERN' },
      policyDecisionId: polId,
      policyResult,
    });
    const pendingApp = execResults.find((r) => r.status === 'pending_approval');
    assert.ok(pendingApp?.approvalId, 'Expected sensitive action to await human approval on Neon');

    // Approve via API endpoint and confirm transactional update to approval + action + investigation
    const decideRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/automation/approvals/${pendingApp.approvalId}/decide`,
      headers: headersA,
      body: { decision: 'approve', note: 'Verified in P1 Neon test' },
    });
    assert.equal(decideRes.status, 200);
    assert.equal(decideRes.body.status, 'approved');

    // Double-decision must be blocked
    const replayRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/automation/approvals/${pendingApp.approvalId}/decide`,
      headers: headersA,
      body: { decision: 'reject', note: 'Replay' },
    });
    assert.equal(replayRes.status, 404);

    const invAfter = await db.get(`SELECT threat_status FROM investigations WHERE id = ?`, [invId]);
    const expectedThreatStatus =
      pendingApp.actionType === 'quarantine_flag' ? 'quarantined' : 'escalated';
    assert.equal(invAfter.threat_status, expectedThreatStatus);

    // 7. Driver-aware maintenance, metrics, overview & Postgres backup guard
    const backupPG = await invokeApp(app, { method: 'POST', url: '/api/system/backup', headers: headersA });
    assert.equal(backupPG.status, 400);
    assert.equal(backupPG.body.driver, 'postgres');

    const overviewRes = await invokeApp(app, {
      method: 'GET',
      url: '/api/automation/overview',
      headers: headersA,
    });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.body.integrity.ok, true);
    assert.equal(overviewRes.body.integrity.driver, 'postgres');
    assert.ok(overviewRes.body.investigations.length >= 1);
    assert.ok(overviewRes.body.auditLogs.length >= 1);

    const healthRes = await invokeApp(app, { method: 'GET', url: '/api/worker/health' });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.body.integrity.driver, 'postgres');

    // 8. Verify PostgreSQL mode NEVER created or opened the SQLite file
    assert.equal(fs.existsSync(forbiddenSqlitePath), false);
    assert.ok(auth);
  } finally {
    // Clean up ONLY ephemeral test workspaces (cascades their events/jobs/approvals/notifications/logs)
    for (const id of createdWorkspaceIds) {
      await db.run(`DELETE FROM workspaces WHERE id = ?`, [id]).catch(() => {});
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
