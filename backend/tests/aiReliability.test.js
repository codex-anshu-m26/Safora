import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { GeminiClientManager } from '../src/services/geminiService.js';
import {
  DetectiveOutputSchema,
  EvidenceOutputSchema,
  GuardianOutputSchema,
} from '../src/schemas/analysisSchemas.js';
import { AnalysisOrchestrator } from '../src/orchestrator/orchestrator.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { IngestionService } from '../src/services/ingestionService.js';
import { ResponseExecutor } from '../src/services/responseExecutor.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';
import { DbMaintenanceService } from '../src/services/dbMaintenance.js';

function makeGeminiOkResponse(obj) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }],
    }),
  };
}

function makeGeminiErrorResponse(status, bodyObj, headersMap = {}) {
  const headers = new Headers(headersMap);
  const rawText = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return {
    ok: false,
    status,
    headers,
    text: async () => rawText,
  };
}

const VALID_DETECTIVE_JSON = {
  summary: 'Urgent fee and OTP request detected.',
  detectedSignals: [
    {
      name: 'Upfront Payment Request',
      severity: 'high',
      excerpt: 'Pay ₹799 registration fees today',
      explanation: 'Fee demanded upfront.',
    },
    {
      name: 'Sensitive Information Request',
      severity: 'high',
      excerpt: 'Share OTP 491204',
      explanation: 'Requests private OTP.',
    },
    {
      name: 'Extreme Urgency',
      severity: 'high',
      excerpt: 'today',
      explanation: 'Pressures immediate compliance.',
    },
  ],
  supportingExcerpts: ['Pay ₹799 registration fees today', 'Share OTP 491204'],
  preliminaryConcern: 'HIGH CONCERN',
  explanation: 'Combines OTP harvesting and advance fee request.',
  missingContext: ['Sender domain identity'],
  uncertainty: ['Claimed employer identity is unverified'],
};

const VALID_EVIDENCE_JSON = {
  independentSummary: 'Message demands ₹799 fee and OTP.',
  refinedConcern: 'HIGH CONCERN',
  verifiedFindings: [
    {
      claim: 'Fee requested upfront',
      status: 'supported',
      evidenceExcerpt: 'Pay ₹799 registration fees today',
      note: 'Explicit fee demand present in text.',
    },
  ],
  directlyObserved: ['Quoted request for ₹799 fee and OTP 491204'],
  inferred: ['Pattern matches advance-fee and credential phishing'],
  unverified: ['Sender legitimacy is unverified'],
  overlookedSignals: [],
  missingContext: ['Sender official verification'],
  safetyGuidanceApplied: [
    { id: 'sg-1', title: 'Job Fee Warning', source: 'SAFORA', relevance: 'Matched payment request' },
  ],
};

const VALID_GUARDIAN_JSON = {
  verdict: 'APPROVE',
  targetAgent: 'none',
  critique: 'Findings match exact text excerpts and guidance.',
  issuesFound: [],
  requiredCorrections: [],
  approvedConcernLevel: 'HIGH CONCERN',
  safeNextSteps: ['Do not pay fees or share OTPs.'],
};

function createTestEnv(geminiOpts = {}, workerOpts = {}) {
  const db = createDatabase(':memory:');
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const orch = new AnalysisOrchestrator({ db });
  const gemini = new GeminiClientManager({ db, ...geminiOpts });
  const worker = new BackgroundJobWorker({
    db,
    orch,
    executor,
    notifier,
    auth,
    ingestion,
    maintenance,
    gemini,
    baseRetryDelayMs: 5,
    ...workerOpts,
  });
  return { db, auth, notifier, ingestion, executor, maintenance, orch, gemini, worker };
}

test('Phase 3: HTTP 429 Retry-After parsing, bounded jittered retry recovery, and telemetry', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let calls = 0;
    const sleeps = [];
    const client = new GeminiClientManager({
      maxRetries: 2,
      minDelayMs: 0,
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      inlineRetryCeilingMs: 5000,
      circuitFailureThreshold: 3,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      fetchFn: async () => {
        calls++;
        if (calls === 1) {
          return makeGeminiErrorResponse(
            429,
            { error: { message: 'Rate limited', status: 'RATE_LIMITED', details: [{ retryDelay: '0.04s' }] } },
            { 'retry-after': '1' }
          );
        }
        return makeGeminiOkResponse(VALID_DETECTIVE_JSON);
      },
    });

    const res = await client.callStructured({
      systemInstruction: 'sys',
      userPrompt: 'usr',
      schema: DetectiveOutputSchema,
      workspaceId: 'ws-1',
    });

    assert.equal(calls, 2);
    assert.equal(res.data.preliminaryConcern, 'HIGH CONCERN');
    assert.ok(sleeps.length === 1 && sleeps[0] >= 40);
    const status = client.getStatus();
    assert.equal(status.rateLimitEventsCount, 1);
    assert.equal(status.circuitState, 'closed');
    assert.equal(status.providerStatus, 'healthy');
    assert.ok(status.lastSuccessAt);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3: Quota exhaustion opens circuit breaker, blocks calls until recovery, then closes on half-open probe', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let fakeNow = 100000;
    let shouldFailQuota = true;
    let fetchCalls = 0;

    const db = createDatabase(':memory:');
    const client = new GeminiClientManager({
      db,
      nowFn: () => fakeNow,
      sleepFn: async () => {},
      minDelayMs: 0,
      circuitCooldownMs: 30000,
      fetchFn: async () => {
        fetchCalls++;
        if (shouldFailQuota) {
          return makeGeminiErrorResponse(429, {
            error: {
              status: 'RESOURCE_EXHAUSTED',
              message: 'You exceeded your current quota.',
              details: [{ retryDelay: '25s' }],
            },
          });
        }
        return makeGeminiOkResponse(VALID_DETECTIVE_JSON);
      },
    });

    // 1. Quota error trips circuit immediately without hammering retries
    await assert.rejects(
      () =>
        client.callStructured({
          systemInstruction: 'sys',
          userPrompt: 'usr',
          schema: DetectiveOutputSchema,
          workspaceId: 'ws-q',
        }),
      (err) => err.code === 'GEMINI_QUOTA_EXHAUSTED' && err.isQuotaExhausted === true
    );
    assert.equal(fetchCalls, 1);
    assert.equal(client.getStatus().circuitState, 'open');
    assert.equal(client.getStatus().providerStatus, 'unavailable');
    assert.equal(client.getStatus().quotaExhaustedCount, 1);

    // 2. Subsequent call while open fails immediately without calling fetch
    await assert.rejects(
      () =>
        client.callStructured({
          systemInstruction: 'sys',
          userPrompt: 'usr2',
          schema: DetectiveOutputSchema,
          workspaceId: 'ws-q',
        }),
      (err) => err.code === 'GEMINI_CIRCUIT_OPEN'
    );
    assert.equal(fetchCalls, 1);

    // 3. Advance clock past cooldown & restore provider -> half_open probe succeeds & closes circuit
    fakeNow += 31000;
    shouldFailQuota = false;
    const recovered = await client.callStructured({
      systemInstruction: 'sys',
      userPrompt: 'usr3',
      schema: DetectiveOutputSchema,
      workspaceId: 'ws-q',
    });
    assert.equal(fetchCalls, 2);
    assert.equal(recovered.data.preliminaryConcern, 'HIGH CONCERN');
    assert.equal(client.getStatus().circuitState, 'closed');
    assert.equal(client.getStatus().providerStatus, 'healthy');

    // Verify telemetry persisted to SQLite provider_health table
    await client.flushPersistence();
    const persisted = db.prepare(`SELECT * FROM provider_health WHERE provider = 'gemini'`).get();
    assert.equal(persisted.circuit_state, 'closed');
    assert.equal(persisted.quota_exhausted_events, 1);
    db.close();
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3: Temporary network failure retries & opens circuit, while dedupKey, concurrency & workspace limits hold', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let maxInFlightSeen = 0;
    let currentInFlight = 0;
    let totalNetworkCalls = 0;

    const client = new GeminiClientManager({
      maxRetries: 0,
      maxConcurrent: 2,
      minDelayMs: 0,
      workspaceRpmLimit: 3,
      circuitFailureThreshold: 3,
      sleepFn: async () => {},
      fetchFn: async () => {
        totalNetworkCalls++;
        currentInFlight++;
        maxInFlightSeen = Math.max(maxInFlightSeen, currentInFlight);
        await new Promise((r) => setTimeout(r, 15));
        currentInFlight--;
        return makeGeminiOkResponse(VALID_DETECTIVE_JSON);
      },
    });

    // Duplicate dedupKey calls coalesce into 1 upstream request
    const [d1, d2] = await Promise.all([
      client.callStructured({
        systemInstruction: 's',
        userPrompt: 'p',
        schema: DetectiveOutputSchema,
        workspaceId: 'ws-a',
        dedupKey: 'evt-1:detective',
      }),
      client.callStructured({
        systemInstruction: 's',
        userPrompt: 'p',
        schema: DetectiveOutputSchema,
        workspaceId: 'ws-a',
        dedupKey: 'evt-1:detective',
      }),
    ]);
    assert.equal(d1.data.preliminaryConcern, 'HIGH CONCERN');
    assert.equal(d2.data.preliminaryConcern, 'HIGH CONCERN');
    assert.equal(totalNetworkCalls, 1);

    // Fire 2 more unique calls for ws-a -> hits workspaceRpmLimit=3 on the 4th
    await Promise.all([
      client.callStructured({
        systemInstruction: 's',
        userPrompt: 'p2',
        schema: DetectiveOutputSchema,
        workspaceId: 'ws-a',
      }),
      client.callStructured({
        systemInstruction: 's',
        userPrompt: 'p3',
        schema: DetectiveOutputSchema,
        workspaceId: 'ws-a',
      }),
    ]);
    assert.ok(maxInFlightSeen <= 2);

    await assert.rejects(
      () =>
        client.callStructured({
          systemInstruction: 's',
          userPrompt: 'p4',
          schema: DetectiveOutputSchema,
          workspaceId: 'ws-a',
        }),
      (err) => err.code === 'GEMINI_WORKSPACE_QUOTA'
    );

    // Network error client test
    let netCalls = 0;
    const netClient = new GeminiClientManager({
      maxRetries: 1,
      minDelayMs: 0,
      backoffBaseMs: 5,
      circuitFailureThreshold: 3,
      sleepFn: async () => {},
      fetchFn: async () => {
        netCalls++;
        if (netCalls === 1) {
          throw new TypeError('fetch failed');
        }
        return makeGeminiOkResponse(VALID_DETECTIVE_JSON);
      },
    });
    const netRes = await netClient.callStructured({
      systemInstruction: 's',
      userPrompt: 'p',
      schema: DetectiveOutputSchema,
    });
    assert.equal(netCalls, 2);
    assert.equal(netClient.getStatus().networkErrorCount, 1);
    assert.equal(netRes.data.preliminaryConcern, 'HIGH CONCERN');
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3: Investigation checkpoint recovery preserves Detective output across worker restart & avoids duplicate LLM call', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let fakeNow = 500000;
    let detectiveCalls = 0;
    let evidenceCalls = 0;
    let guardianCalls = 0;
    let failEvidenceWithQuota = true;

    const fetchFn = async (_url, init) => {
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('AGENT 1 — DETECTIVE')) {
        detectiveCalls++;
        return makeGeminiOkResponse(VALID_DETECTIVE_JSON);
      }
      if (bodyStr.includes('AGENT 2 — EVIDENCE')) {
        evidenceCalls++;
        if (failEvidenceWithQuota) {
          return makeGeminiErrorResponse(429, {
            error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
          });
        }
        return makeGeminiOkResponse(VALID_EVIDENCE_JSON);
      }
      if (bodyStr.includes('AGENT 3 — GUARDIAN')) {
        guardianCalls++;
        return makeGeminiOkResponse(VALID_GUARDIAN_JSON);
      }
      throw new Error('Unexpected agent prompt');
    };

    const env = createTestEnv(
      {
        fetchFn,
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        minDelayMs: 0,
        circuitCooldownMs: 20000,
      },
      { maxConcurrentInvestigations: 2 }
    );

    const { workspace } = await env.auth.createWorkspace({ label: 'Checkpoint Recovery WS' });
    const suspIng = await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Congratulations! Pay ₹799 registration fees today and Share OTP 491204 immediately.',
      demoMode: false,
    });

    // Attempt 1: Detective succeeds -> Evidence hits quota -> circuit opens & job saves checkpoint in SQLite
    await env.worker.processDueJobs();
    assert.equal(detectiveCalls, 1);
    assert.equal(evidenceCalls, 1);
    assert.equal(guardianCalls, 0);
    assert.equal(env.gemini.getStatus().circuitState, 'open');

    const checkpointedJob = env.db.prepare('SELECT * FROM background_jobs WHERE id = ?').get(suspIng.jobId);
    assert.equal(checkpointedJob.status, 'retrying');
    assert.ok(checkpointedJob.checkpoint_json);
    const cp = JSON.parse(checkpointedJob.checkpoint_json);
    assert.ok(cp.detectiveOutput);
    assert.equal(cp.agents.detective.status, 'completed');

    // While circuit is OPEN: non-AI benign event still processes cleanly via deterministic pre-filter!
    const benignIng = await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Lunch meeting moved to 1 PM in the cafeteria.',
      demoMode: false,
    });
    await env.worker.processDueJobs();
    const benignJob = env.db.prepare('SELECT status FROM background_jobs WHERE id = ?').get(benignIng.jobId);
    assert.equal(benignJob.status, 'completed');

    // Simulate process restart + cooldown expiry + provider recovery
    fakeNow += 25000;
    failEvidenceWithQuota = false;
    const restartedWorker = new BackgroundJobWorker({
      db: env.db,
      orch: new AnalysisOrchestrator({ db: env.db }),
      executor: env.executor,
      notifier: env.notifier,
      auth: env.auth,
      ingestion: env.ingestion,
      maintenance: env.maintenance,
      gemini: new GeminiClientManager({
        db: env.db,
        fetchFn,
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        minDelayMs: 0,
        circuitCooldownMs: 20000,
      }),
      baseRetryDelayMs: 5,
    });
    // Make retrying job due for restarted worker
    env.db.prepare(`UPDATE background_jobs SET next_run_at = ? WHERE id = ?`).run(
      new Date(Date.now() - 1000).toISOString(),
      suspIng.jobId
    );
    await restartedWorker.processDueJobs();

    // Detective was NOT called again (still 1); Evidence and Guardian completed cleanly!
    assert.equal(detectiveCalls, 1);
    assert.equal(evidenceCalls, 2);
    assert.equal(guardianCalls, 1);

    const finalJob = env.db.prepare('SELECT status, checkpoint_json FROM background_jobs WHERE id = ?').get(suspIng.jobId);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.checkpoint_json, null);

    const inv = env.db.prepare('SELECT status, concern_level FROM investigations WHERE event_id = ?').get(suspIng.event.id);
    assert.equal(inv.status, 'completed');
    assert.equal(inv.concern_level, 'HIGH CONCERN');
    env.db.close();
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3: Persistent provider outage falls back safely to incomplete INCONCLUSIVE with zero fabricated confidence & human approval lock', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let fakeNow = 100000;
    const env = createTestEnv(
      {
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        minDelayMs: 0,
        maxRetries: 0,
        circuitCooldownMs: 100,
        circuitFailureThreshold: 1,
        fetchFn: async () =>
          makeGeminiErrorResponse(503, { error: { message: 'Service Unavailable' } }),
      },
      { maxConcurrentInvestigations: 2 }
    );

    const { workspace } = await env.auth.createWorkspace({ label: 'Fallback Approval Lock WS' });
    // Even if user disabled requireApprovalSensitive, incomplete AI fallback MUST lock sensitive actions!
    env.db
      .prepare(`UPDATE automation_settings SET require_approval_sensitive = 0 WHERE user_id = ?`)
      .run(workspace.id);

    const ing = await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Urgent! Share OTP 991204 and pay ₹799 registration fees today.',
      demoMode: false,
    });
    // Set max_attempts = 1 so single failed attempt exhausts retry budget and triggers safe fallback
    env.db.prepare(`UPDATE background_jobs SET max_attempts = 1 WHERE id = ?`).run(ing.jobId);

    await env.worker.processDueJobs();

    const inv = env.db
      .prepare('SELECT id, status, concern_level, confidence_score, report_json FROM investigations WHERE event_id = ?')
      .get(ing.event.id);
    // Required agents failed -> MUST NOT mark investigation status as 'completed'
    assert.equal(inv.status, 'incomplete');
    assert.equal(inv.concern_level, 'INCONCLUSIVE');
    assert.equal(inv.confidence_score, 0);
    const rep = JSON.parse(inv.report_json);
    assert.equal(rep.finalReport.confidenceNotComputed, true);
    assert.equal(rep.finalReport.providerUnavailable, true);

    // Sensitive actions must NEVER auto-execute on incomplete AI results
    const pendingApprovals = env.db
      .prepare(`SELECT action_type, status FROM approvals WHERE investigation_id = ?`)
      .all(inv.id);
    assert.ok(pendingApprovals.length >= 1);
    assert.ok(pendingApprovals.every((a) => a.status === 'pending'));

    // Provider degraded notification created
    const notifs = (await env.notifier.list(workspace.id)).notifications;
    assert.ok(notifs.some((n) => n.type === 'provider_degraded'));

    // Metrics reflect incomplete investigation & agent failures
    const metrics = await env.maintenance.getMetrics(workspace.id, env.gemini);
    assert.equal(metrics.incompleteInvestigations, 1);
    assert.ok(metrics.agentStats.detective.failed >= 1);
    env.db.close();
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3: Worker enforces configurable maximum concurrent investigations limit', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    const env = createTestEnv({ minDelayMs: 0 }, { maxConcurrentInvestigations: 1, maxConcurrentPerUser: 5 });
    const { workspace } = await env.auth.createWorkspace({ label: 'Concurrency Cap WS' });

    await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Pay ₹799 now message one.',
      demoMode: true,
    });
    await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Pay ₹799 now message two.',
      demoMode: true,
    });

    const processedCount = await env.worker.processDueJobs();
    assert.equal(processedCount, 1);
    const secondCount = await env.worker.processDueJobs();
    assert.equal(secondCount, 1);
    env.db.close();
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3 regression: Orchestrator skips immediate agent retry when circuit breaker is already open', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let fetchCalls = 0;
    const client = new GeminiClientManager({
      maxRetries: 0,
      minDelayMs: 0,
      circuitFailureThreshold: 1,
      circuitCooldownMs: 60000,
      sleepFn: async () => {},
      fetchFn: async () => {
        fetchCalls++;
        return makeGeminiErrorResponse(503, { error: { message: 'Service Unavailable' } });
      },
    });
    const orch = new AnalysisOrchestrator({ db: createDatabase(':memory:') });
    const created = await orch.createJob({
      message: 'Urgent! Share OTP 112233 and pay ₹500 today.',
      demoMode: false,
    });

    const result = await orch.runJob(created.id, {
      geminiClient: client,
      deferOnProviderFailure: true,
    });

    assert.equal(fetchCalls, 1);
    assert.equal(client.getStatus().circuitState, 'open');
    assert.equal(result.recoverableProviderFailure, true);
    assert.equal(result.providerErrorCode, 'GEMINI_SERVICE_ERROR');
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Phase 3 regression: Repeated circuit deferrals pause without burning attempts and fall back safely upon deferral exhaustion + prevent duplicates', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-mock-key';
  try {
    let fakeNow = 100000;
    const env = createTestEnv(
      {
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        minDelayMs: 0,
        maxRetries: 0,
        circuitCooldownMs: 60000,
        circuitFailureThreshold: 1,
        fetchFn: async () =>
          makeGeminiErrorResponse(503, { error: { message: 'Prolonged outage' } }),
      },
      { maxConcurrentInvestigations: 2, maxCircuitDeferrals: 2 }
    );

    const { workspace } = await env.auth.createWorkspace({ label: 'Circuit Deferral Exhaustion WS' });
    // Pre-open the circuit breaker (simulating an ongoing provider outage)
    await assert.rejects(() =>
      env.gemini.callStructured({
        systemInstruction: 'sys',
        userPrompt: 'usr',
        schema: DetectiveOutputSchema,
        workspaceId: workspace.id,
      })
    );
    assert.equal(env.gemini.getStatus().circuitState, 'open');

    const ing = await env.ingestion.ingestEvent(workspace.id, {
      eventType: 'text',
      content: 'Urgent! Pay ₹799 fee today and share OTP 445566.',
      demoMode: false,
    });

    // Deferral 1: circuit open, does not burn retry attempt
    await env.worker.processDueJobs();
    let jobRow = env.db.prepare('SELECT status, attempts, checkpoint_json FROM background_jobs WHERE id = ?').get(ing.jobId);
    assert.equal(jobRow.status, 'retrying');
    assert.equal(jobRow.attempts, 0);
    assert.equal(JSON.parse(jobRow.checkpoint_json).circuitDeferrals, 1);

    // Deferral 2: still within maxCircuitDeferrals (2), still does not burn attempt
    env.db.prepare('UPDATE background_jobs SET next_run_at = ? WHERE id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      ing.jobId
    );
    await env.worker.processDueJobs();
    jobRow = env.db.prepare('SELECT status, attempts, checkpoint_json FROM background_jobs WHERE id = ?').get(ing.jobId);
    assert.equal(jobRow.status, 'retrying');
    assert.equal(jobRow.attempts, 0);
    assert.equal(JSON.parse(jobRow.checkpoint_json).circuitDeferrals, 2);

    // Deferral 3 exceeds maxCircuitDeferrals (2) -> triggers safe deterministic fallback!
    env.db.prepare('UPDATE background_jobs SET next_run_at = ? WHERE id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      ing.jobId
    );
    await env.worker.processDueJobs();
    jobRow = env.db.prepare('SELECT status, checkpoint_json FROM background_jobs WHERE id = ?').get(ing.jobId);
    assert.equal(jobRow.status, 'completed');
    assert.equal(jobRow.checkpoint_json, null);

    const invs = env.db
      .prepare('SELECT id, status, concern_level, confidence_score FROM investigations WHERE event_id = ?')
      .all(ing.event.id);
    assert.equal(invs.length, 1);
    assert.equal(invs[0].status, 'incomplete');
    assert.equal(invs[0].concern_level, 'INCONCLUSIVE');
    assert.equal(invs[0].confidence_score, 0);

    const actionsBeforeDup = env.db
      .prepare('SELECT COUNT(*) as cnt FROM action_executions WHERE user_id = ?')
      .get(workspace.id).cnt;
    const approvalsBeforeDup = env.db
      .prepare(`SELECT status FROM approvals WHERE investigation_id = ?`)
      .all(invs[0].id);
    assert.ok(approvalsBeforeDup.length >= 1);
    assert.ok(approvalsBeforeDup.every((a) => a.status === 'pending'));

    // Duplicate background job for the same event must NOT create duplicate investigations or actions
    const nowIso = new Date().toISOString();
    env.db
      .prepare(
        `INSERT INTO background_jobs
         (id, user_id, event_id, scan_id, job_type, status, attempts, max_attempts, next_run_at, last_error, idempotency_key, payload_json, created_at, updated_at)
         VALUES ('dup-job-1', ?, ?, NULL, 'ingestion_analysis', 'queued', 0, 3, ?, NULL, 'dup-idemp-key', ?, ?, ?)`
      )
      .run(
        workspace.id,
        ing.event.id,
        new Date(Date.now() - 1000).toISOString(),
        JSON.stringify({ message: 'Urgent! Pay ₹799 fee today and share OTP 445566.', sourceType: 'manual' }),
        nowIso,
        nowIso
      );

    await env.worker.processDueJobs();
    const invsAfterDup = env.db
      .prepare('SELECT COUNT(*) as cnt FROM investigations WHERE event_id = ?')
      .get(ing.event.id).cnt;
    const actionsAfterDup = env.db
      .prepare('SELECT COUNT(*) as cnt FROM action_executions WHERE user_id = ?')
      .get(workspace.id).cnt;
    assert.equal(invsAfterDup, 1);
    assert.equal(actionsAfterDup, actionsBeforeDup);
    env.db.close();
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});
