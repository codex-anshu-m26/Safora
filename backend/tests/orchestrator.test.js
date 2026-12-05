import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisOrchestrator } from '../src/orchestrator/orchestrator.js';
import { executeRegisteredTool } from '../src/tools/toolRegistry.js';
import { AnalyzeRequestSchema, preprocessMessage } from '../src/schemas/analysisSchemas.js';
import { DeviceSyncService } from '../src/services/deviceSyncService.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { createApp } from '../src/app.js';

function createMemOrch() {
  return new AnalysisOrchestrator({ db: new SqliteDatabase({ dbPath: ':memory:' }) });
}

const SUSPICIOUS_JOB_OFFER =
  'Congratulations! You have been selected for a work-from-home job. Earn ₹5,000 daily. Pay ₹799 registration fees today to secure your position. Limited vacancies. Send payment screenshot now.';

const NORMAL_CLASS_MESSAGE =
  'Hi everyone, reminder that tomorrow afternoon at 3:00 PM we have our project sync in Room 204. Please bring your lab notebook and draft slides.';

const AMBIGUOUS_MESSAGE =
  'Congratulations, your name has been shortlisted for the next stage. Please reply to confirm if you are still available this week.';

test('Case A: Suspicious job offer executes all 3 agents and both tools with HIGH CONCERN', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: SUSPICIOUS_JOB_OFFER, demoMode: true });
  const result = await orch.runJob(created.id, { mode: 'demo' });

  assert.equal(result.status, 'completed');
  assert.equal(result.agents.detective.status, 'completed');
  assert.equal(result.agents.evidence.status, 'completed');
  assert.equal(result.agents.guardian.status, 'completed');

  assert.equal(result.toolTraces.length, 2);
  assert.equal(result.toolTraces[0].toolName, 'analyzeMessageSignals');
  assert.equal(result.toolTraces[0].status, 'success');
  assert.equal(result.toolTraces[1].toolName, 'lookupSafetyGuidance');
  assert.equal(result.toolTraces[1].status, 'success');

  assert.equal(result.finalReport.concernLevel, 'HIGH CONCERN');
  assert.ok(result.finalReport.warningSignals.length >= 3);
  assert.ok(result.finalReport.evidenceQuotes.length >= 2);
  assert.ok(result.finalReport.factsVsInterpretations.directlyObserved.length >= 1);
  assert.ok(result.finalReport.safeNextSteps.length >= 1);
  assert.ok(result.finalReport.safetyRecommendations.length >= 1);
  assert.ok(result.finalReport.safetyRecommendations[0].action);
  assert.ok(result.finalReport.safetyRecommendations[0].basis);
  assert.ok(result.finalReport.safetyRecommendations[0].source);
  assert.ok(result.finalReport.transparency.verified.length >= 1);
  assert.ok(result.finalReport.transparency.inferred.length >= 1);
  assert.ok(result.finalReport.transparency.unknownOrUncertain.length >= 1);
  assert.ok(result.finalReport.transparency.uncertaintyNotes.length >= 1);
  assert.ok(result.finalReport.transparency.limitations.length >= 3);
  assert.ok(result.finalReport.limitations.length >= 3);
});

test('Case B: Normal class announcement results in LOW CONCERN without false-positive high warnings', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: NORMAL_CLASS_MESSAGE, demoMode: true });
  const result = await orch.runJob(created.id, { mode: 'demo' });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalReport.concernLevel, 'LOW CONCERN');
  assert.equal(result.finalReport.warningSignals.length, 0);
  assert.equal(result.finalReport.guardianReview.verdict, 'APPROVE');
});

test('Case C: Ambiguous selection message yields INCONCLUSIVE and notes missing context', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: AMBIGUOUS_MESSAGE, demoMode: true });
  const result = await orch.runJob(created.id, { mode: 'demo' });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalReport.concernLevel, 'INCONCLUSIVE');
  assert.ok(result.finalReport.missingInformation.length >= 1);
  assert.ok(result.finalReport.factsVsInterpretations.unverified.length >= 1);
});

test('Case D: Tool failure is recorded in traces and workflow handles it safely with partial flag', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({
    message: SUSPICIOUS_JOB_OFFER,
    demoMode: true,
    simulateToolFailure: true,
  });
  const result = await orch.runJob(created.id, { mode: 'demo' });

  assert.equal(result.status, 'completed');
  assert.equal(result.partialResult, true);
  assert.equal(result.toolTraces[0].toolName, 'analyzeMessageSignals');
  assert.equal(result.toolTraces[0].status, 'failed');
  assert.ok(result.toolTraces[0].error.includes('Simulated tool failure'));

  const signalStep = result.plan.find((s) => s.id === 'tool_signals');
  assert.equal(signalStep.status, 'failed');
  assert.equal(result.finalReport.incompleteAssessment, true);
  assert.ok(result.finalReport.incompleteReason);
  assert.ok(result.finalReport.safetyRecommendations.length >= 1);
  assert.ok(
    result.finalReport.transparency.unknownOrUncertain.some((u) =>
      u.includes('Deterministic pattern-analysis tool output was unavailable')
    )
  );
});

test('Case E: Guardian REQUEST_REVISION triggers return handoff, revision, and round 2 APPROVE', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: SUSPICIOUS_JOB_OFFER, demoMode: true });

  let detectiveCalls = 0;
  let evidenceCalls = 0;
  let guardianCalls = 0;

  const result = await orch.runJob(created.id, {
    mode: 'demo',
    detective: async ({ revisionFeedback }) => {
      detectiveCalls++;
      return {
        model: 'test-stub',
        data: {
          summary: revisionFeedback
            ? 'Revised: upfront ₹799 fee and ₹5,000 daily earnings with urgent screenshot request.'
            : 'Initial partial summary.',
          detectedSignals: revisionFeedback
            ? [
                {
                  name: 'Upfront Payment Request',
                  severity: 'high',
                  excerpt: 'Pay ₹799 registration fees today',
                  explanation: 'Asks for an upfront registration fee.',
                },
              ]
            : [],
          supportingExcerpts: revisionFeedback ? ['Pay ₹799 registration fees today'] : [],
          preliminaryConcern: revisionFeedback ? 'HIGH CONCERN' : 'CAUTION',
          explanation: 'Test detective explanation.',
          missingContext: ['Sender identity missing.'],
          uncertainty: ['Cannot verify organization from text alone.'],
        },
      };
    },
    evidence: async () => {
      evidenceCalls++;
      return {
        model: 'test-stub',
        data: {
          independentSummary: 'Verified upfront fee excerpt in message.',
          refinedConcern: 'HIGH CONCERN',
          verifiedFindings: [
            {
              claim: 'Upfront fee requested',
              status: 'supported',
              evidenceExcerpt: 'Pay ₹799 registration fees today',
              note: 'Matched verbatim.',
            },
          ],
          directlyObserved: ['Message asks to pay ₹799 registration fees today.'],
          inferred: ['Upfront job fees suggest an employment scam risk.'],
          unverified: ['Sender identity cannot be confirmed.'],
          overlookedSignals: [],
          missingContext: ['Company domain missing.'],
          safetyGuidanceApplied: [],
        },
      };
    },
    guardian: async ({ round }) => {
      guardianCalls++;
      if (round === 1) {
        return {
          model: 'test-stub',
          data: {
            verdict: 'REQUEST_REVISION',
            targetAgent: 'detective',
            critique: 'Detective missed the explicit ₹799 upfront fee excerpt.',
            issuesFound: [
              { type: 'missed_signal', detail: 'Missed Pay ₹799 registration fees today.' },
            ],
            requiredCorrections: ['Include exact excerpt for the ₹799 registration fee.'],
            approvedConcernLevel: 'HIGH CONCERN',
            safeNextSteps: ['Do not pay registration fees for a job offer.'],
          },
        };
      }
      return {
        model: 'test-stub',
        data: {
          verdict: 'APPROVE',
          targetAgent: 'none',
          critique: 'Detective revision incorporated exact excerpt; approved.',
          issuesFound: [],
          requiredCorrections: [],
          approvedConcernLevel: 'HIGH CONCERN',
          safeNextSteps: ['Verify the employer independently and never pay upfront fees.'],
        },
      };
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(detectiveCalls, 2);
  assert.equal(evidenceCalls, 2);
  assert.equal(guardianCalls, 2);
  assert.equal(result.reviewRounds.length, 2);
  assert.equal(result.reviewRounds[0].verdict, 'REQUEST_REVISION');
  assert.equal(result.reviewRounds[1].verdict, 'APPROVE');
  assert.ok(result.handoffs.some((h) => h.type === 'revision' && h.from === 'Guardian' && h.to === 'Detective'));
});

test('Bounded review rounds: stops safely after max 2 rounds if Guardian keeps requesting revision', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: AMBIGUOUS_MESSAGE, demoMode: true });

  let guardianCalls = 0;
  const result = await orch.runJob(created.id, {
    mode: 'demo',
    guardian: async () => {
      guardianCalls++;
      return {
        model: 'test-stub',
        data: {
          verdict: 'REQUEST_REVISION',
          targetAgent: 'evidence',
          critique: 'Still missing clarity.',
          issuesFound: [{ type: 'weak_evidence', detail: 'Insufficient detail.' }],
          requiredCorrections: ['Add more context.'],
          approvedConcernLevel: 'INCONCLUSIVE',
          safeNextSteps: ['Verify sender independently.'],
        },
      };
    },
  });

  assert.equal(guardianCalls, 2);
  assert.equal(result.reviewRounds.length, 2);
  assert.equal(result.finalReport.incompleteAssessment, true);
  assert.equal(result.finalReport.concernLevel, 'INCONCLUSIVE');
});

test('Tool allowlist rejects unapproved tool names', async () => {
  const res = await executeRegisteredTool({
    toolName: 'execShell',
    requestingAgent: 'Tester',
    input: { cmd: 'whoami' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.trace.status, 'failed');
  assert.ok(res.error.includes('not in the backend allowlist'));
});

import http from 'node:http';
import { Socket } from 'node:net';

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
    if (rawBody) {
      req.push(rawBody);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        text,
        json: () => JSON.parse(text),
      });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

test('Express API endpoints validate input, report health, and run sync demo analysis', async () => {
  const app = createApp({ db: new SqliteDatabase({ dbPath: ':memory:' }) });

  const healthRes = await invokeApp(app, { method: 'GET', url: '/api/health' });
  assert.equal(healthRes.status, 200);
  const healthJson = healthRes.json();
  assert.equal(healthJson.status, 'ok');
  assert.deepEqual(healthJson.allowlistedTools, ['analyzeMessageSignals', 'lookupSafetyGuidance']);

  const badRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze',
    body: { message: 'hi' },
  });
  assert.equal(badRes.status, 400);

  const demoRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze?sync=true',
    body: { message: SUSPICIOUS_JOB_OFFER, demoMode: true },
  });
  assert.equal(demoRes.status, 200);
  const demoJson = demoRes.json();
  assert.equal(demoJson.job.status, 'completed');
  assert.equal(demoJson.job.finalReport.concernLevel, 'HIGH CONCERN');
  assert.ok(Array.isArray(demoJson.job.finalReport.safetyRecommendations));
  assert.ok(demoJson.job.finalReport.safetyRecommendations.length >= 1);
  assert.ok(demoJson.job.finalReport.transparency);
  assert.ok(demoJson.job.finalReport.transparency.verified.length >= 1);
  assert.ok(demoJson.job.finalReport.transparency.unknownOrUncertain.length >= 1);
  assert.ok(demoJson.job.finalReport.transparency.limitations.length >= 3);

  const unconfiguredRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze',
    body: { message: SUSPICIOUS_JOB_OFFER, demoMode: false },
  });
  // Only assert 503 when GEMINI_API_KEY is not set in the test environment
  if (!process.env.GEMINI_API_KEY) {
    assert.equal(unconfiguredRes.status, 503);
    const unconfiguredJson = unconfiguredRes.json();
    assert.equal(unconfiguredJson.code, 'GEMINI_NOT_CONFIGURED');
  }
});

test('Scan privacy & access control: UUIDs, per-scan tokens, missing/invalid/cross-scan rejection', async () => {
  const app = createApp({ db: new SqliteDatabase({ dbPath: ':memory:' }) });
  const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // Create Scan A and Scan B
  const resA = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze?sync=true',
    body: { message: SUSPICIOUS_JOB_OFFER, demoMode: true },
  });
  assert.equal(resA.status, 200);
  const bodyA = resA.json();
  assert.match(bodyA.jobId, uuidV4Regex);
  assert.equal(typeof bodyA.accessToken, 'string');
  assert.ok(bodyA.accessToken.length >= 64);

  // Access token and hash must never be exposed inside public job, tool traces, or report
  const serializedJob = JSON.stringify(bodyA.job);
  assert.equal(serializedJob.includes(bodyA.accessToken), false);
  assert.equal('_accessTokenHash' in bodyA.job, false);
  assert.equal('_initialAccessToken' in bodyA.job, false);

  const resB = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze?sync=true',
    body: { message: NORMAL_CLASS_MESSAGE, demoMode: true },
  });
  assert.equal(resB.status, 200);
  const bodyB = resB.json();
  assert.match(bodyB.jobId, uuidV4Regex);
  assert.notEqual(bodyA.jobId, bodyB.jobId);
  assert.notEqual(bodyA.accessToken, bodyB.accessToken);

  // 1. Valid access succeeds for both GET and SSE stream
  const validGet = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}`,
    headers: { authorization: `Bearer ${bodyA.accessToken}` },
  });
  assert.equal(validGet.status, 200);
  assert.equal(validGet.json().job.id, bodyA.jobId);
  assert.equal(JSON.stringify(validGet.json()).includes(bodyA.accessToken), false);

  const validStream = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}/stream`,
    headers: { authorization: `Bearer ${bodyA.accessToken}` },
  });
  assert.equal(validStream.status, 200);
  assert.ok(validStream.text.includes(`"id":"${bodyA.jobId}"`));
  assert.equal(validStream.text.includes(bodyA.accessToken), false);

  // 2. Nonexistent scan ID baseline (to verify error response is indistinguishable)
  const missingScanRes = await invokeApp(app, {
    method: 'GET',
    url: '/api/analyze/00000000-0000-4000-8000-000000000000',
    headers: { authorization: `Bearer ${bodyA.accessToken}` },
  });
  assert.equal(missingScanRes.status, 404);

  // 3. Missing token rejected with identical generic 404 on GET and stream
  const noTokenGet = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}`,
  });
  assert.equal(noTokenGet.status, 404);
  assert.deepEqual(noTokenGet.json(), missingScanRes.json());

  const noTokenStream = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}/stream`,
  });
  assert.equal(noTokenStream.status, 404);
  assert.deepEqual(noTokenStream.json(), missingScanRes.json());

  // 4. Invalid token rejected with identical generic 404 on GET and stream
  const badTokenGet = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}`,
    headers: { authorization: 'Bearer invalid-token-value' },
  });
  assert.equal(badTokenGet.status, 404);
  assert.deepEqual(badTokenGet.json(), missingScanRes.json());

  const badTokenStream = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyA.jobId}/stream`,
    headers: { authorization: 'Bearer invalid-token-value' },
  });
  assert.equal(badTokenStream.status, 404);
  assert.deepEqual(badTokenStream.json(), missingScanRes.json());

  // 5. Cross-scan access (Scan A token trying to read Scan B) rejected with identical generic 404
  const crossScanGet = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyB.jobId}`,
    headers: { authorization: `Bearer ${bodyA.accessToken}` },
  });
  assert.equal(crossScanGet.status, 404);
  assert.deepEqual(crossScanGet.json(), missingScanRes.json());

  const crossScanStream = await invokeApp(app, {
    method: 'GET',
    url: `/api/analyze/${bodyB.jobId}/stream`,
    headers: { authorization: `Bearer ${bodyA.accessToken}` },
  });
  assert.equal(crossScanStream.status, 404);
  assert.deepEqual(crossScanStream.json(), missingScanRes.json());
});

test('Transient retry: bounded retry recovers from single transient agent failure', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: SUSPICIOUS_JOB_OFFER, demoMode: true });
  let detectiveAttempts = 0;

  const result = await orch.runJob(created.id, {
    mode: 'demo',
    guardian: async () => ({
      model: 'test-stub',
      data: {
        verdict: 'APPROVE',
        targetAgent: 'none',
        critique: 'Approved for transient retry verification.',
        issuesFound: [],
        requiredCorrections: [],
        approvedConcernLevel: 'HIGH CONCERN',
        safeNextSteps: ['Verify employer independently.'],
      },
    }),
    detective: async () => {
      detectiveAttempts++;
      if (detectiveAttempts === 1) {
        const err = new Error('Simulated timeout');
        err.code = 'GEMINI_TIMEOUT';
        throw err;
      }
      return {
        model: 'test-stub',
        data: {
          summary: 'Recovered after retry.',
          detectedSignals: [
            {
              name: 'Upfront Payment Request',
              severity: 'high',
              excerpt: 'Pay ₹799 registration fees today',
              explanation: 'Asks for upfront registration fees.',
            },
          ],
          supportingExcerpts: ['Pay ₹799 registration fees today'],
          preliminaryConcern: 'HIGH CONCERN',
          explanation: 'Recovered on retry.',
          missingContext: ['Sender identity missing.'],
          uncertainty: ['Cannot verify organization.'],
        },
      };
    },
  });

  assert.equal(detectiveAttempts, 2);
  assert.equal(result.status, 'completed');
  assert.equal(result.agents.detective.status, 'completed');
});

test('Non-transient error stops without retry and never fabricates missing agent output', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: SUSPICIOUS_JOB_OFFER, demoMode: true });
  let evidenceAttempts = 0;

  const result = await orch.runJob(created.id, {
    mode: 'demo',
    evidence: async () => {
      evidenceAttempts++;
      const err = new Error('Auth failure');
      err.code = 'GEMINI_AUTH_ERROR';
      throw err;
    },
  });

  assert.equal(evidenceAttempts, 1);
  assert.equal(result.status, 'completed');
  assert.equal(result.partialResult, true);
  assert.equal(result.agents.detective.status, 'completed');
  assert.equal(result.agents.evidence.status, 'failed');
  assert.equal(result.agents.evidence.output, null);
  assert.equal(result.finalReport.incompleteAssessment, true);
  assert.equal(result.finalReport.concernLevel, 'INCONCLUSIVE');
});

test('Detective failure falls back to deterministic tools without fabricating AI output', async () => {
  const orch = createMemOrch();
  const created = await orch.createJob({ message: SUSPICIOUS_JOB_OFFER, demoMode: true });

  const result = await orch.runJob(created.id, {
    mode: 'demo',
    guardian: async () => ({
      model: 'test-stub',
      data: {
        verdict: 'APPROVE',
        targetAgent: 'none',
        critique: 'Approved for transient retry verification.',
        issuesFound: [],
        requiredCorrections: [],
        approvedConcernLevel: 'HIGH CONCERN',
        safeNextSteps: ['Verify employer independently.'],
      },
    }),
    detective: async () => {
      const err = new Error('Model unavailable');
      err.code = 'GEMINI_MODEL_ERROR';
      throw err;
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.partialResult, true);
  assert.equal(result.agents.detective.status, 'failed');
  assert.equal(result.agents.detective.output, null);
  assert.equal(result.toolTraces.length, 2);
  assert.equal(result.toolTraces[0].status, 'success');
  assert.ok(result.finalReport.warningSignals.length >= 3);
  assert.equal(result.finalReport.incompleteAssessment, true);
});

test('Input preprocessing and tool trace data minimization protect privacy', async () => {
  const dirty = 'Share your O\u200BTP   code\u0007   now';
  assert.equal(preprocessMessage(dirty), 'Share your OTP code now');

  const parsed = AnalyzeRequestSchema.parse({ message: dirty });
  assert.equal(parsed.message, 'Share your OTP code now');

  const toolRes = await executeRegisteredTool({
    toolName: 'analyzeMessageSignals',
    requestingAgent: 'Tester',
    input: { message: 'Secret phone 9876543210 pay ₹500 now' },
  });

  assert.equal(toolRes.ok, true);
  const traceStr = JSON.stringify(toolRes.trace.input);
  assert.equal(traceStr.includes('9876543210'), false);
  assert.ok(toolRes.trace.input.messageLength > 0);
  assert.equal(typeof toolRes.trace.input.messageSha256Prefix, 'string');
});

test('Phase 2A: Companion device pairing, isolated claim, privacy redaction, live sync, and disconnect', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const syncService = new DeviceSyncService({ db });
  const app = createApp({ db, syncService, pairRateLimitMax: 20 });

  // 1. Pair Device A and Device B
  const pairARes = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/pair',
    body: { deviceLabel: 'Web A' },
  });
  assert.equal(pairARes.status, 201);
  const pairA = pairARes.json();
  assert.match(pairA.deviceId, /^[0-9a-f-]{36}$/i);
  assert.equal(pairA.deviceToken.length, 64);
  assert.match(pairA.claimCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  const pairBRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/pair',
    body: { deviceLabel: 'Web B' },
  });
  assert.equal(pairBRes.status, 201);
  const pairB = pairBRes.json();

  // 2. Claim-code isolation: 5 failed claim attempts on Device A invalidate ONLY Device A
  for (let i = 0; i < 5; i++) {
    const failA = await invokeApp(app, {
      method: 'POST',
      url: '/api/devices/claim',
      body: { deviceId: pairA.deviceId, claimCode: 'ZZZZ-9999' },
    });
    assert.equal(failA.status, 404);
  }
  // Even the real claimCode for Device A is now invalidated
  const lockedA = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/claim',
    body: { deviceId: pairA.deviceId, claimCode: pairA.claimCode },
  });
  assert.equal(lockedA.status, 404);

  // Device B's claimCode MUST still work cleanly!
  const claimBRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/claim',
    body: {
      deviceId: pairB.deviceId,
      claimCode: pairB.claimCode,
      deviceLabel: 'Pixel 9 Companion',
    },
  });
  assert.equal(claimBRes.status, 200);
  const claimB = claimBRes.json();
  assert.equal(claimB.deviceId, pairB.deviceId);
  assert.equal(claimB.companionToken.length, 64);

  // Single-use claimCode cannot be reused
  const reuseB = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/claim',
    body: { deviceId: pairB.deviceId, claimCode: pairB.claimCode },
  });
  assert.equal(reuseB.status, 404);

  // 3. Invalid X-Device-Token rejected with 401
  const badDeviceAnalyze = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze?sync=true',
    headers: { 'x-device-token': 'bad-device-token' },
    body: { message: SUSPICIOUS_JOB_OFFER, demoMode: true, source: 'whatsapp' },
  });
  assert.equal(badDeviceAnalyze.status, 401);

  // 4. Async scan synchronization: records queued/running -> completed without duplicates + redacts PII
  const sensitiveMessage =
    'Urgent! Your OTP is 482910. Pay ₹799 today or call 9876543210 or email scam@example.com immediately.';
  const asyncRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze',
    headers: { 'x-device-token': claimB.companionToken },
    body: {
      message: sensitiveMessage,
      demoMode: true,
      source: 'whatsapp',
      sourceApp: 'com.whatsapp',
    },
  });
  assert.equal(asyncRes.status, 202);
  const asyncBody = asyncRes.json();

  // Wait briefly for async demo orchestrator to finish
  await new Promise((r) => setTimeout(r, 80));

  // Cross-device isolation: Device A token must NOT see Device B's scans
  const crossScans = await invokeApp(app, {
    method: 'GET',
    url: '/api/devices/scans',
    headers: { authorization: `Bearer ${pairA.deviceToken}` },
  });
  assert.equal(crossScans.status, 200);
  assert.equal(crossScans.json().scans.length, 0);

  // Valid Device B dashboard token sees exactly 1 deduplicated completed scan with zero raw PII/tokens
  const validScans = await invokeApp(app, {
    method: 'GET',
    url: '/api/devices/scans?source=whatsapp',
    headers: { authorization: `Bearer ${pairB.deviceToken}` },
  });
  assert.equal(validScans.status, 200);
  const scansJson = validScans.json();
  assert.equal(scansJson.companionConnected, true);
  assert.equal(scansJson.scans.length, 1);
  assert.equal(scansJson.scans[0].scanId, asyncBody.jobId);
  assert.equal(scansJson.scans[0].status, 'completed');
  assert.equal(scansJson.scans[0].source, 'whatsapp');
  assert.equal('messagePreview' in scansJson.scans[0], false);

  const serializedScans = JSON.stringify(scansJson);
  assert.equal(serializedScans.includes('482910'), false);
  assert.equal(serializedScans.includes('9876543210'), false);
  assert.equal(serializedScans.includes('scam@example.com'), false);
  assert.equal(serializedScans.includes(pairB.deviceToken), false);
  assert.equal(serializedScans.includes(claimB.companionToken), false);

  // 5. Immediate disconnect & token revocation
  const disconnectRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/devices/disconnect',
    headers: { authorization: `Bearer ${claimB.companionToken}` },
  });
  assert.equal(disconnectRes.status, 200);

  const afterDisconnectScans = await invokeApp(app, {
    method: 'GET',
    url: '/api/devices/scans',
    headers: { authorization: `Bearer ${pairB.deviceToken}` },
  });
  assert.equal(afterDisconnectScans.status, 404);

  const afterDisconnectAnalyze = await invokeApp(app, {
    method: 'POST',
    url: '/api/analyze?sync=true',
    headers: { 'x-device-token': claimB.companionToken },
    body: { message: SUSPICIOUS_JOB_OFFER, demoMode: true, source: 'whatsapp' },
  });
  assert.equal(afterDisconnectAnalyze.status, 401);
});

test('Phase 2A security: expired claim codes, pairing rate limits, and active-device eviction protection', async () => {
  // 1. Expired claim code rejected
  const expDb = new SqliteDatabase({ dbPath: ':memory:' });
  const expiringService = new DeviceSyncService({ db: expDb, claimTtlMs: -10 });
  const expPair = await expiringService.createPairing({ deviceLabel: 'Expired' });
  const expClaim = await expiringService.claimPairing({
    deviceId: expPair.deviceId,
    claimCode: expPair.claimCode,
  });
  assert.equal(expClaim.ok, false);

  // 2. Active-device protection: full capacity of active devices cannot be evicted by new pairing
  const capDb = new SqliteDatabase({ dbPath: ':memory:' });
  const capService = new DeviceSyncService({ db: capDb, maxDevices: 2 });
  const d1 = await capService.createPairing({ deviceLabel: 'Active 1' });
  await capService.claimPairing({ deviceId: d1.deviceId, claimCode: d1.claimCode });
  const d2 = await capService.createPairing({ deviceLabel: 'Active 2' });
  await capService.claimPairing({ deviceId: d2.deviceId, claimCode: d2.claimCode });

  const capApp = createApp({ db: capDb, syncService: capService, pairRateLimitMax: 10 });
  const overflowPair = await invokeApp(capApp, {
    method: 'POST',
    url: '/api/devices/pair',
    body: { deviceLabel: 'Attacker' },
  });
  assert.equal(overflowPair.status, 503);
  assert.ok(await capService.verifyToken(d1.deviceToken));
  assert.ok(await capService.verifyToken(d2.deviceToken));

  // 3. Dedicated pairing rate limit triggers 429 on excess pairing/claim requests
  const rateDb = new SqliteDatabase({ dbPath: ':memory:' });
  const rateApp = createApp({
    db: rateDb,
    syncService: new DeviceSyncService({ db: rateDb }),
    pairRateLimitMax: 2,
  });
  const r1 = await invokeApp(rateApp, { method: 'POST', url: '/api/devices/pair', body: {} });
  const r2 = await invokeApp(rateApp, { method: 'POST', url: '/api/devices/pair', body: {} });
  const r3 = await invokeApp(rateApp, { method: 'POST', url: '/api/devices/pair', body: {} });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.equal(r3.status, 429);
});

test('Phase 2A sync: unavailable 503 response and sync=true update device history cleanly', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const syncService = new DeviceSyncService({ db });
  const app = createApp({ db, syncService, pairRateLimitMax: 10 });
  const pair = (await invokeApp(app, { method: 'POST', url: '/api/devices/pair', body: {} })).json();

  // Temporarily hide GEMINI_API_KEY in-process to verify unavailable 503 sync handling
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const unavailRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/analyze',
      headers: { 'x-device-token': pair.deviceToken },
      body: { message: SUSPICIOUS_JOB_OFFER, demoMode: false, source: 'sms' },
    });
    assert.equal(unavailRes.status, 503);
    const scans = (await syncService.listScans(pair.deviceToken)).scans;
    assert.equal(scans.length, 1);
    assert.equal(scans[0].status, 'failed');
    assert.equal(scans[0].source, 'sms');
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  }
});
