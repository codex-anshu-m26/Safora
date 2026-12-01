import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { executeRegisteredTool } from '../tools/toolRegistry.js';
import {
  runDetectiveAgent,
  runEvidenceAgent,
  runGuardianAgent,
} from '../agents/agentDefinitions.js';
import { getGeminiConfig } from '../services/geminiService.js';

const MAX_REVIEW_ROUNDS = 2;
const MAX_AGENT_RETRIES = 1;
const JOB_TTL_MS = 30 * 60 * 1000;

const STATIC_LIMITATIONS = [
  'AI analysis can make mistakes or misinterpret context.',
  'Text analysis alone does not prove fraud or malicious intent.',
  'SAFORA cannot independently confirm sender identity, domain ownership, or phone registration.',
  'Important financial, legal, or employment claims should always be verified through official independent channels.',
];

function createInitialPlan() {
  return [
    {
      id: 'plan',
      title: 'Orchestrator Analysis Plan',
      owner: 'Orchestrator',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Validate input, check AI availability, and assign multi-agent workflow.',
    },
    {
      id: 'detective',
      title: 'Detective Investigation',
      owner: 'Detective Agent',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Inspect untrusted message text for warning signals and exact excerpts.',
    },
    {
      id: 'tool_signals',
      title: 'Deterministic Signal Analysis',
      owner: 'analyzeMessageSignals',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Run backend pattern analyzer for urgency, payments, credentials, links, and impersonation.',
    },
    {
      id: 'tool_guidance',
      title: 'Safety Knowledge Lookup',
      owner: 'lookupSafetyGuidance',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Query curated safety guidance records matching detected signal categories.',
    },
    {
      id: 'evidence',
      title: 'Independent Evidence Analysis',
      owner: 'Evidence Agent',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Verify claims against exact text, separate observations from inferences, and apply guidance.',
    },
    {
      id: 'guardian',
      title: 'Guardian Quality & Safety Review',
      owner: 'Guardian Agent',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Audit combined findings for unsupported claims, contradictions, or overconfidence (max 2 rounds).',
    },
    {
      id: 'finalize',
      title: 'Compile Final Safety Report',
      owner: 'Orchestrator',
      status: 'pending',
      startedAt: null,
      completedAt: null,
      detail: 'Assemble transparent report with verified excerpts, limitations, and safe next steps.',
    },
  ];
}

export class AnalysisOrchestrator {
  constructor() {
    this.jobs = new Map();
    this.emitter = new EventEmitter();
  }

  createJob({
    message,
    demoMode = false,
    simulateToolFailure = false,
    source = 'web',
    sourceApp = null,
  }) {
    const id = randomUUID();
    const accessToken = randomBytes(32).toString('hex');
    const accessTokenHash = createHash('sha256').update(accessToken).digest();
    const gemini = getGeminiConfig();

    const mode = demoMode ? 'demo' : gemini.isConfigured ? 'live' : 'unavailable';

    const job = {
      id,
      createdAt: new Date().toISOString(),
      completedAt: null,
      status: 'queued',
      mode,
      source,
      sourceApp,
      modelUsed: mode === 'live' ? gemini.model : mode === 'demo' ? 'demo-deterministic-fallback' : null,
      messageLength: message.length,
      messagePreview: message.slice(0, 120),
      plan: createInitialPlan(),
      agents: {
        detective: {
          name: 'Detective',
          role: 'Suspicious Message Investigator',
          status: 'pending',
          activity: 'Waiting for orchestrator assignment.',
          output: null,
          error: null,
          updatedAt: null,
        },
        evidence: {
          name: 'Evidence',
          role: 'Independent Evidence Analyst',
          status: 'pending',
          activity: 'Waiting for Detective findings and tool outputs.',
          output: null,
          error: null,
          updatedAt: null,
        },
        guardian: {
          name: 'Guardian',
          role: 'Quality, Safety & Critique Reviewer',
          status: 'pending',
          activity: 'Waiting to audit Detective and Evidence findings.',
          output: null,
          error: null,
          updatedAt: null,
        },
      },
      toolTraces: [],
      handoffs: [],
      reviewRounds: [],
      currentRound: 0,
      maxRounds: MAX_REVIEW_ROUNDS,
      partialResult: false,
      error: null,
      finalReport: null,
      _rawMessage: message,
      _simulateToolFailure: simulateToolFailure,
      _accessTokenHash: accessTokenHash,
      _initialAccessToken: accessToken,
    };

    this.jobs.set(id, job);
    // Prune expired completed jobs (30m TTL) and keep at most 50 jobs in memory
    const nowMs = Date.now();
    for (const [existingId, existingJob] of this.jobs.entries()) {
      if (existingId !== id && existingJob.completedAt) {
        const age = nowMs - new Date(existingJob.completedAt).getTime();
        if (age > JOB_TTL_MS) this.jobs.delete(existingId);
      }
    }
    if (this.jobs.size > 50) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey) this.jobs.delete(oldestKey);
    }

    return this.getPublicJob(id);
  }

  createAuthorizedJob(options) {
    const job = this.createJob(options);
    const internal = this.jobs.get(job.id);
    const accessToken = internal?._initialAccessToken || null;
    if (internal) {
      delete internal._initialAccessToken;
    }
    return { job, accessToken };
  }

  verifyAccess(id, candidateToken) {
    if (typeof id !== 'string' || typeof candidateToken !== 'string' || candidateToken.length === 0) {
      return false;
    }
    const job = this.jobs.get(id);
    if (!job || !Buffer.isBuffer(job._accessTokenHash)) {
      return false;
    }
    const candidateHash = createHash('sha256').update(candidateToken).digest();
    if (candidateHash.length !== job._accessTokenHash.length) {
      return false;
    }
    return timingSafeEqual(candidateHash, job._accessTokenHash);
  }

  getPublicJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    const {
      _rawMessage,
      _simulateToolFailure,
      _accessTokenHash,
      _initialAccessToken,
      ...publicJob
    } = job;
    return structuredClone(publicJob);
  }

  subscribe(id, listener) {
    const channel = `job:${id}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  _emit(id) {
    const snapshot = this.getPublicJob(id);
    if (snapshot) {
      this.emitter.emit(`job:${id}`, snapshot);
    }
  }

  _setStepStatus(job, stepId, status, detailOverride = null) {
    const step = job.plan.find((s) => s.id === stepId);
    if (!step) return;
    const now = new Date().toISOString();
    step.status = status;
    if (status === 'running' && !step.startedAt) step.startedAt = now;
    if (status === 'completed' || status === 'failed') step.completedAt = now;
    if (detailOverride) step.detail = detailOverride;
    this._emit(job.id);
  }

  _setAgentState(job, agentKey, patch) {
    job.agents[agentKey] = {
      ...job.agents[agentKey],
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this._emit(job.id);
  }

  _recordHandoff(job, { from, to, reason, type = 'forward', round = 1 }) {
    job.handoffs.push({
      id: `ho-${job.handoffs.length + 1}`,
      from,
      to,
      type,
      round,
      reason,
      timestamp: new Date().toISOString(),
    });
    this._emit(job.id);
  }

  _isTransientError(err) {
    if (!err) return false;
    if (
      err.code === 'GEMINI_CIRCUIT_OPEN' ||
      err.code === 'GEMINI_QUOTA_EXHAUSTED' ||
      err.code === 'GEMINI_WORKSPACE_QUOTA'
    ) {
      return false;
    }
    if (Number(err.retryAfterMs || 0) > 6000) {
      return false;
    }
    if (err.transient === true) return true;
    const transientCodes = new Set([
      'GEMINI_TIMEOUT',
      'GEMINI_RATE_LIMIT',
      'GEMINI_NETWORK_ERROR',
      'GEMINI_SERVICE_ERROR',
    ]);
    if (transientCodes.has(err.code)) return true;
    if (err.name === 'ZodError') return true;
    return false;
  }

  _isProviderDeferrableError(err) {
    if (!err) return false;
    const codes = new Set([
      'GEMINI_RATE_LIMIT',
      'GEMINI_QUOTA_EXHAUSTED',
      'GEMINI_CIRCUIT_OPEN',
      'GEMINI_WORKSPACE_QUOTA',
      'GEMINI_NETWORK_ERROR',
      'GEMINI_TIMEOUT',
      'GEMINI_SERVICE_ERROR',
    ]);
    return codes.has(err.code) || err.transient === true;
  }

  async _runAgentWithRetry(
    job,
    agentKey,
    fn,
    { maxRetries = MAX_AGENT_RETRIES, geminiClient = null } = {}
  ) {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const circuitOpen = geminiClient?.getStatus?.()?.circuitState === 'open';
        if (!circuitOpen && attempt < maxRetries && this._isTransientError(err)) {
          this._setAgentState(job, agentKey, {
            status: 'running',
            activity: `Transient error (${err.code || 'retryable'}); retrying attempt ${
              attempt + 2
            }/${maxRetries + 1}...`,
          });
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async runJob(id, overrides = {}) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Job ${id} not found.`);

    const agents = {
      detective: overrides.detective || runDetectiveAgent,
      evidence: overrides.evidence || runEvidenceAgent,
      guardian: overrides.guardian || runGuardianAgent,
    };
    const toolExecutor = overrides.executeTool || executeRegisteredTool;

    const message = job._rawMessage;
    const mode = overrides.mode || job.mode;
    const workspaceId = overrides.workspaceId || 'global';
    const eventId = overrides.eventId || job.id;
    const geminiClient = overrides.geminiClient || null;
    const resumeState = overrides.resumeState || null;
    const deferOnProviderFailure = Boolean(overrides.deferOnProviderFailure);

    job.status = 'running';
    this._setStepStatus(job, 'plan', 'running');

    if (mode === 'unavailable') {
      const errMsg =
        'Gemini API key is not configured on the backend. Configure GEMINI_API_KEY or run in visibly labeled Demo Mode.';
      this._setStepStatus(job, 'plan', 'failed', errMsg);
      job.status = 'failed';
      job.error = errMsg;
      job.completedAt = new Date().toISOString();
      this._emit(job.id);
      return this.getPublicJob(id);
    }

    this._setStepStatus(
      job,
      'plan',
      'completed',
      `Execution mode: ${mode === 'live' ? `Live Gemini (${job.modelUsed})` : 'Visibly Labeled Demo Fallback'}.`
    );

    let detectiveOutput = resumeState?.detectiveOutput || null;
    let signalToolOutput = resumeState?.signalToolOutput || null;
    let guidanceToolOutput = resumeState?.guidanceToolOutput || null;
    let evidenceOutput = resumeState?.evidenceOutput || null;
    let guardianOutput = resumeState?.guardianOutput || null;
    if (Array.isArray(resumeState?.toolTraces) && resumeState.toolTraces.length > 0) {
      job.toolTraces = structuredClone(resumeState.toolTraces);
    }
    if (Array.isArray(resumeState?.handoffs) && resumeState.handoffs.length > 0) {
      job.handoffs = structuredClone(resumeState.handoffs);
    }
    if (Array.isArray(resumeState?.reviewRounds) && resumeState.reviewRounds.length > 0) {
      job.reviewRounds = structuredClone(resumeState.reviewRounds);
    }

    const buildCheckpoint = () => ({
      detectiveOutput: detectiveOutput ? structuredClone(detectiveOutput) : null,
      signalToolOutput: signalToolOutput ? structuredClone(signalToolOutput) : null,
      guidanceToolOutput: guidanceToolOutput ? structuredClone(guidanceToolOutput) : null,
      evidenceOutput: evidenceOutput ? structuredClone(evidenceOutput) : null,
      guardianOutput: guardianOutput ? structuredClone(guardianOutput) : null,
      toolTraces: structuredClone(job.toolTraces),
      handoffs: structuredClone(job.handoffs),
      reviewRounds: structuredClone(job.reviewRounds),
      agents: structuredClone(job.agents),
    });

    const deferProviderFailure = (err) => {
      job.recoverableProviderFailure = true;
      job.providerErrorCode = err?.code || 'GEMINI_UNAVAILABLE';
      job.retryAfterMs = Number(err?.retryAfterMs || 0);
      job.checkpointState = buildCheckpoint();
      job.error = err?.message || 'AI provider temporarily unavailable.';
      job.status = 'failed';
      job.completedAt = new Date().toISOString();
      this._emit(job.id);
      return this.getPublicJob(id);
    };

    const agentFailures = [];

    try {
      // STEP 1: DETECTIVE (skip if restored from checkpoint)
      if (detectiveOutput) {
        this._setAgentState(job, 'detective', {
          status: 'completed',
          activity: `Restored from checkpoint (${detectiveOutput.detectedSignals.length} signal(s), ${detectiveOutput.preliminaryConcern}).`,
          output: detectiveOutput,
        });
        this._setStepStatus(job, 'detective', 'completed', 'Restored completed Detective findings from checkpoint.');
      } else {
        this._setStepStatus(job, 'detective', 'running');
        this._setAgentState(job, 'detective', {
          status: 'running',
          activity: 'Inspecting submitted message for warning tactics and exact excerpts...',
        });
        this._recordHandoff(job, {
          from: 'Orchestrator',
          to: 'Detective',
          reason: 'Assign initial suspicious message investigation.',
        });

        try {
          const detRes = await this._runAgentWithRetry(
            job,
            'detective',
            () =>
              agents.detective({
                message,
                mode,
                workspaceId,
                dedupKey: `${eventId}:detective:init`,
                geminiClient,
              }),
            { geminiClient }
          );
          detectiveOutput = detRes.data;
          this._setAgentState(job, 'detective', {
            status: 'completed',
            activity: `Completed initial scan (${detectiveOutput.detectedSignals.length} signal(s), ${detectiveOutput.preliminaryConcern}).`,
            output: detectiveOutput,
          });
          this._setStepStatus(job, 'detective', 'completed');
        } catch (detErr) {
          const msg = detErr instanceof Error ? detErr.message : 'Detective agent failed.';
          agentFailures.push(`Detective: ${msg}`);
          job.partialResult = true;
          this._setAgentState(job, 'detective', {
            status: 'failed',
            error: msg,
            activity: `Failed cleanly without fabricating output: ${msg}`,
            output: null,
          });
          this._setStepStatus(job, 'detective', 'failed', msg);

          if (deferOnProviderFailure && this._isProviderDeferrableError(detErr)) {
            if (!signalToolOutput) {
              const sigRes = await toolExecutor({
                toolName: 'analyzeMessageSignals',
                requestingAgent: 'Orchestrator / Fallback Pre-Check',
                input: { message, simulateFailure: job._simulateToolFailure },
              });
              job.toolTraces.push(sigRes.trace);
              if (sigRes.ok) signalToolOutput = sigRes.output;
            }
            if (!guidanceToolOutput) {
              const guideRes = await toolExecutor({
                toolName: 'lookupSafetyGuidance',
                requestingAgent: 'Orchestrator / Fallback Guidance',
                input: { categories: signalToolOutput?.detectedCategories || [], message },
              });
              job.toolTraces.push(guideRes.trace);
              if (guideRes.ok) guidanceToolOutput = guideRes.output;
            }
            return deferProviderFailure(detErr);
          }
        }
      }

      // STEP 2: TOOL 1 — analyzeMessageSignals (reuse checkpoint if available)
      if (signalToolOutput) {
        this._setStepStatus(
          job,
          'tool_signals',
          'completed',
          `Restored ${signalToolOutput.detectedCount} rule-based signal(s) from checkpoint.`
        );
      } else {
        this._setStepStatus(job, 'tool_signals', 'running');
        const sigToolRes = await toolExecutor({
          toolName: 'analyzeMessageSignals',
          requestingAgent: 'Orchestrator / Evidence Pipeline',
          input: {
            message,
            simulateFailure: job._simulateToolFailure,
          },
        });
        job.toolTraces.push(sigToolRes.trace);
        if (sigToolRes.ok) {
          signalToolOutput = sigToolRes.output;
          this._setStepStatus(
            job,
            'tool_signals',
            'completed',
            `Detected ${signalToolOutput.detectedCount} rule-based signal(s).`
          );
        } else {
          job.partialResult = true;
          this._setStepStatus(
            job,
            'tool_signals',
            'failed',
            `Tool failed safely: ${sigToolRes.error}. Continuing with partial evidence.`
          );
        }
      }

      // STEP 3: TOOL 2 — lookupSafetyGuidance (reuse checkpoint if available)
      if (guidanceToolOutput) {
        this._setStepStatus(
          job,
          'tool_guidance',
          'completed',
          `Restored ${guidanceToolOutput.matchCount} guidance record(s) from checkpoint.`
        );
      } else {
        this._setStepStatus(job, 'tool_guidance', 'running');
        const categories = signalToolOutput?.detectedCategories || [];
        const guideToolRes = await toolExecutor({
          toolName: 'lookupSafetyGuidance',
          requestingAgent: 'Evidence Agent',
          input: {
            categories,
            message,
            simulateFailure: false,
          },
        });
        job.toolTraces.push(guideToolRes.trace);
        if (guideToolRes.ok) {
          guidanceToolOutput = guideToolRes.output;
          this._setStepStatus(
            job,
            'tool_guidance',
            'completed',
            `Retrieved ${guidanceToolOutput.matchCount} curated guidance record(s).`
          );
        } else {
          job.partialResult = true;
          this._setStepStatus(
            job,
            'tool_guidance',
            'failed',
            `Guidance lookup failed: ${guideToolRes.error}.`
          );
        }
      }

      // If Detective failed, do not fabricate AI evidence/guardian outputs; return deterministic partial report if tools ran
      if (!detectiveOutput) {
        const failureSummary = agentFailures.join(' | ');
        if (signalToolOutput || guidanceToolOutput) {
          this._setStepStatus(job, 'finalize', 'running');
          job.error = failureSummary;
          job.finalReport = this._buildPartialReport({
            job,
            detectiveOutput: null,
            evidenceOutput: null,
            signalToolOutput,
            guidanceToolOutput,
            errMsg: failureSummary,
          });
          this._setStepStatus(job, 'finalize', 'completed');
          job.status = 'completed';
          job.completedAt = new Date().toISOString();
          this._emit(job.id);
          return this.getPublicJob(id);
        }
        throw new Error(failureSummary);
      }

      // STEP 4: EVIDENCE AGENT (skip if restored from checkpoint)
      if (evidenceOutput) {
        this._setAgentState(job, 'evidence', {
          status: 'completed',
          activity: `Restored from checkpoint (${evidenceOutput.verifiedFindings.length} finding(s), ${evidenceOutput.refinedConcern}).`,
          output: evidenceOutput,
        });
        this._setStepStatus(job, 'evidence', 'completed', 'Restored verified Evidence analysis from checkpoint.');
      } else {
        this._setStepStatus(job, 'evidence', 'running');
        this._setAgentState(job, 'evidence', {
          status: 'running',
          activity: 'Cross-checking Detective claims against raw text and tool outputs...',
        });
        this._recordHandoff(job, {
          from: 'Detective',
          to: 'Evidence',
          reason: 'Pass preliminary findings and tool outputs for independent verification.',
        });

        try {
          const evRes = await this._runAgentWithRetry(
            job,
            'evidence',
            () =>
              agents.evidence({
                message,
                detectiveOutput,
                signalToolOutput,
                guidanceToolOutput,
                mode,
                workspaceId,
                dedupKey: `${eventId}:evidence:init`,
                geminiClient,
              }),
            { geminiClient }
          );
          evidenceOutput = evRes.data;
          this._setAgentState(job, 'evidence', {
            status: 'completed',
            activity: `Verified ${evidenceOutput.verifiedFindings.length} finding(s); refined concern: ${evidenceOutput.refinedConcern}.`,
            output: evidenceOutput,
          });
          this._setStepStatus(job, 'evidence', 'completed');
        } catch (evErr) {
          const msg = evErr instanceof Error ? evErr.message : 'Evidence agent failed.';
          agentFailures.push(`Evidence: ${msg}`);
          job.partialResult = true;
          this._setAgentState(job, 'evidence', {
            status: 'failed',
            error: msg,
            activity: `Failed cleanly without fabricating verification: ${msg}`,
            output: null,
          });
          this._setStepStatus(job, 'evidence', 'failed', msg);

          if (deferOnProviderFailure && this._isProviderDeferrableError(evErr)) {
            return deferProviderFailure(evErr);
          }

          // Return honest partial report preserving Detective + Tool outputs
          this._setStepStatus(job, 'finalize', 'running');
          job.error = agentFailures.join(' | ');
          job.finalReport = this._buildPartialReport({
            job,
            detectiveOutput,
            evidenceOutput: null,
            signalToolOutput,
            guidanceToolOutput,
            errMsg: job.error,
          });
          this._setStepStatus(job, 'finalize', 'completed');
          job.status = 'completed';
          job.completedAt = new Date().toISOString();
          this._emit(job.id);
          return this.getPublicJob(id);
        }
      }

      // STEP 5: GUARDIAN REVIEW LOOP (MAX 2 ROUNDS)
      this._setStepStatus(job, 'guardian', 'running');
      let unresolvedAfterMaxRounds = false;
      const startRound = Math.max(1, (job.reviewRounds?.length || 0) + 1);

      try {
        for (let round = startRound; round <= MAX_REVIEW_ROUNDS; round++) {
          job.currentRound = round;
          this._setAgentState(job, 'guardian', {
            status: 'running',
            activity: `Conducting quality & safety audit (Round ${round} of ${MAX_REVIEW_ROUNDS})...`,
          });

          this._recordHandoff(job, {
            from: 'Evidence',
            to: 'Guardian',
            round,
            reason:
              round === 1
                ? 'Submit Detective + Evidence findings for critique and safety check.'
                : 'Submit revised findings for second Guardian audit.',
          });

          const guardRes = await this._runAgentWithRetry(
            job,
            'guardian',
            () =>
              agents.guardian({
                message,
                detectiveOutput,
                evidenceOutput,
                signalToolOutput,
                guidanceToolOutput,
                round,
                mode,
                workspaceId,
                dedupKey: `${eventId}:guardian:r${round}`,
                geminiClient,
              }),
            { geminiClient }
          );
          guardianOutput = guardRes.data;

          job.reviewRounds.push({
            round,
            verdict: guardianOutput.verdict,
            targetAgent: guardianOutput.targetAgent,
            critique: guardianOutput.critique,
            issuesFound: guardianOutput.issuesFound,
            requiredCorrections: guardianOutput.requiredCorrections,
            timestamp: new Date().toISOString(),
          });

          if (guardianOutput.verdict === 'APPROVE') {
            this._setAgentState(job, 'guardian', {
              status: 'completed',
              activity: `Approved in Round ${round}. Final concern: ${guardianOutput.approvedConcernLevel}.`,
              output: guardianOutput,
            });
            break;
          }

          // Guardian requested revision
          if (round < MAX_REVIEW_ROUNDS) {
            const feedback = [
              guardianOutput.critique,
              ...guardianOutput.requiredCorrections,
            ]
              .filter(Boolean)
              .join(' | ');

            const target =
              guardianOutput.targetAgent === 'evidence' ? 'evidence' : 'detective';

            this._recordHandoff(job, {
              from: 'Guardian',
              to: target === 'detective' ? 'Detective' : 'Evidence',
              type: 'revision',
              round,
              reason: `REQUEST_REVISION: ${feedback}`,
            });

            if (target === 'detective') {
              this._setAgentState(job, 'detective', {
                status: 'running',
                activity: 'Revising findings based on Guardian critique...',
              });
              const revDet = await this._runAgentWithRetry(
                job,
                'detective',
                () =>
                  agents.detective({
                    message,
                    mode,
                    revisionFeedback: feedback,
                    workspaceId,
                    dedupKey: `${eventId}:detective:rev${round}`,
                    geminiClient,
                  }),
                { geminiClient }
              );
              detectiveOutput = revDet.data;
              this._setAgentState(job, 'detective', {
                status: 'completed',
                activity: `Revision complete (${detectiveOutput.detectedSignals.length} signal(s)).`,
                output: detectiveOutput,
              });

              // Re-run Evidence so Evidence aligns with revised Detective
              this._recordHandoff(job, {
                from: 'Detective',
                to: 'Evidence',
                type: 'revision',
                round,
                reason: 'Re-verify revised Detective findings against tool outputs.',
              });
              this._setAgentState(job, 'evidence', {
                status: 'running',
                activity: 'Re-verifying revised Detective findings...',
              });
              const revEv = await this._runAgentWithRetry(
                job,
                'evidence',
                () =>
                  agents.evidence({
                    message,
                    detectiveOutput,
                    signalToolOutput,
                    guidanceToolOutput,
                    mode,
                    revisionFeedback: feedback,
                    workspaceId,
                    dedupKey: `${eventId}:evidence:rev${round}`,
                    geminiClient,
                  }),
                { geminiClient }
              );
              evidenceOutput = revEv.data;
              this._setAgentState(job, 'evidence', {
                status: 'completed',
                activity: `Re-verified findings (${evidenceOutput.refinedConcern}).`,
                output: evidenceOutput,
              });
            } else {
              this._setAgentState(job, 'evidence', {
                status: 'running',
                activity: 'Revising evidence report based on Guardian critique...',
              });
              const revEv = await this._runAgentWithRetry(
                job,
                'evidence',
                () =>
                  agents.evidence({
                    message,
                    detectiveOutput,
                    signalToolOutput,
                    guidanceToolOutput,
                    mode,
                    revisionFeedback: feedback,
                    workspaceId,
                    dedupKey: `${eventId}:evidence:rev${round}`,
                    geminiClient,
                  }),
                { geminiClient }
              );
              evidenceOutput = revEv.data;
              this._setAgentState(job, 'evidence', {
                status: 'completed',
                activity: `Revision complete (${evidenceOutput.refinedConcern}).`,
                output: evidenceOutput,
              });
            }
          } else {
            // Max 2 rounds reached without APPROVE — stop safely with transparent incomplete assessment
            unresolvedAfterMaxRounds = true;
            job.partialResult = true;
            this._setAgentState(job, 'guardian', {
              status: 'completed',
              activity: `Stopped safely after ${MAX_REVIEW_ROUNDS} rounds; unresolved concerns noted transparently.`,
              output: guardianOutput,
            });
          }
        }
      } catch (guardErr) {
        const msg = guardErr instanceof Error ? guardErr.message : 'Guardian agent failed.';
        agentFailures.push(`Guardian: ${msg}`);
        job.partialResult = true;
        this._setAgentState(job, 'guardian', {
          status: 'failed',
          error: msg,
          activity: `Failed cleanly without fabricating audit: ${msg}`,
          output: null,
        });
        this._setStepStatus(job, 'guardian', 'failed', msg);

        if (deferOnProviderFailure && this._isProviderDeferrableError(guardErr)) {
          return deferProviderFailure(guardErr);
        }

        this._setStepStatus(job, 'finalize', 'running');
        job.error = agentFailures.join(' | ');
        job.finalReport = this._buildPartialReport({
          job,
          detectiveOutput,
          evidenceOutput,
          signalToolOutput,
          guidanceToolOutput,
          errMsg: job.error,
        });
        this._setStepStatus(job, 'finalize', 'completed');
        job.status = 'completed';
        job.completedAt = new Date().toISOString();
        this._emit(job.id);
        return this.getPublicJob(id);
      }

      this._setStepStatus(
        job,
        'guardian',
        'completed',
        unresolvedAfterMaxRounds
          ? `Reached max ${MAX_REVIEW_ROUNDS} rounds; returned transparent incomplete assessment.`
          : `Approved after ${job.reviewRounds.length} round(s).`
      );

      // STEP 6: FINAL REPORT
      this._setStepStatus(job, 'finalize', 'running');
      job.finalReport = this._buildFinalReport({
        job,
        detectiveOutput,
        evidenceOutput,
        guardianOutput,
        signalToolOutput,
        guidanceToolOutput,
        unresolvedAfterMaxRounds,
      });
      this._setStepStatus(job, 'finalize', 'completed');

      job.status = 'completed';
      job.completedAt = new Date().toISOString();
      this._emit(job.id);
      return this.getPublicJob(id);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unexpected orchestrator error.';
      job.error = errMsg;
      job.partialResult = Boolean(detectiveOutput || signalToolOutput || evidenceOutput);

      // Mark currently running steps/agents as failed
      for (const step of job.plan) {
        if (step.status === 'running') {
          step.status = 'failed';
          step.detail = errMsg;
          step.completedAt = new Date().toISOString();
        }
      }
      for (const key of ['detective', 'evidence', 'guardian']) {
        if (job.agents[key].status === 'running') {
          job.agents[key].status = 'failed';
          job.agents[key].error = errMsg;
          job.agents[key].activity = `Failed: ${errMsg}`;
        }
      }

      // Build partial report if at least Detective or Tool 1 produced output
      if (job.partialResult) {
        job.finalReport = this._buildPartialReport({
          job,
          detectiveOutput,
          evidenceOutput,
          signalToolOutput,
          guidanceToolOutput,
          errMsg,
        });
      }

      job.status = 'failed';
      job.completedAt = new Date().toISOString();
      this._emit(job.id);
      return this.getPublicJob(id);
    }
  }

  _buildFinalReport({
    job,
    detectiveOutput,
    evidenceOutput,
    guardianOutput,
    signalToolOutput,
    guidanceToolOutput,
    unresolvedAfterMaxRounds,
  }) {
    const concernLevel = unresolvedAfterMaxRounds
      ? 'INCONCLUSIVE'
      : guardianOutput?.approvedConcernLevel || evidenceOutput?.refinedConcern || 'INCONCLUSIVE';

    const toolSignalsDetected = (signalToolOutput?.signals || []).filter((s) => s.detected);

    // Merge Detective + deterministic tool signals cleanly without fabricating
    const mergedSignals = [];
    const seen = new Set();
    for (const s of detectiveOutput?.detectedSignals || []) {
      const key = s.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        mergedSignals.push({
          name: s.name,
          severity: s.severity,
          explanation: s.explanation,
          supportingExcerpt: s.excerpt,
          source: 'Detective Agent',
        });
      }
    }
    for (const ts of toolSignalsDetected) {
      const key = ts.signalName.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        mergedSignals.push({
          name: ts.signalName,
          severity: ts.severity,
          explanation: ts.explanation,
          supportingExcerpt: ts.supportingExcerpt || 'Pattern matched in message text',
          source: 'analyzeMessageSignals Tool',
        });
      }
    }

    const evidenceQuotes = [
      ...new Set([
        ...(detectiveOutput?.supportingExcerpts || []),
        ...toolSignalsDetected.map((s) => s.supportingExcerpt).filter(Boolean),
      ]),
    ];

    const missingInfo = [
      ...new Set([
        ...(detectiveOutput?.missingContext || []),
        ...(evidenceOutput?.missingContext || []),
      ]),
    ];

    if (!signalToolOutput) {
      missingInfo.unshift('Deterministic signal analyzer failed during this run; automated pattern check was unavailable.');
    }

    const corrections = job.reviewRounds.flatMap((r) => r.requiredCorrections || []);

    const safetyRecommendations = this._buildSafetyRecommendations({
      guardianSteps: guardianOutput?.safeNextSteps || [],
      guidanceRecords: guidanceToolOutput?.records || [],
    });

    const transparency = this._buildTransparencySection({
      detectiveOutput,
      evidenceOutput,
      missingInfo,
      signalToolOutput,
      unresolvedAfterMaxRounds,
      partialResult: job.partialResult,
    });

    return {
      scanId: job.id,
      createdAt: job.createdAt,
      completedAt: new Date().toISOString(),
      executionMode: job.mode,
      source: job.source || 'web',
      sourceApp: job.sourceApp || null,
      modelUsed: job.modelUsed,
      incompleteAssessment: unresolvedAfterMaxRounds || job.partialResult,
      incompleteReason: unresolvedAfterMaxRounds
        ? `Guardian did not approve within the maximum ${MAX_REVIEW_ROUNDS} review rounds.`
        : job.partialResult
        ? 'One or more pipeline tools returned an error; partial findings are shown transparently.'
        : null,
      concernLevel,
      messageSummary: evidenceOutput?.independentSummary || detectiveOutput?.summary || '',
      warningSignals: mergedSignals,
      evidenceQuotes,
      factsVsInterpretations: {
        directlyObserved: evidenceOutput?.directlyObserved || [],
        inferred: evidenceOutput?.inferred || [],
        unverified: evidenceOutput?.unverified || [],
      },
      missingInformation: missingInfo,
      guardianReview: {
        verdict: guardianOutput?.verdict || 'REQUEST_REVISION',
        critique: guardianOutput?.critique || '',
        corrections,
        reviewRoundsCount: job.reviewRounds.length,
        rounds: job.reviewRounds,
      },
      safetyGuidance: guidanceToolOutput?.records || [],
      safeNextSteps: safetyRecommendations.map((r) => r.action),
      safetyRecommendations,
      transparency,
      limitations: STATIC_LIMITATIONS,
    };
  }

  _buildSafetyRecommendations({ guardianSteps = [], guidanceRecords = [] }) {
    const recommendations = [];
    const seen = new Set();

    const addRec = (action, basis, source) => {
      if (typeof action !== 'string') return;
      const trimmed = action.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      recommendations.push({ action: trimmed, basis, source });
    };

    for (const step of guardianSteps) {
      addRec(
        step,
        'Practical precaution aligned with observed message signals and Guardian audit.',
        'Guardian Review'
      );
    }

    for (const rec of guidanceRecords) {
      for (const step of rec.verificationSteps || []) {
        addRec(step, rec.title, rec.source);
      }
    }

    if (recommendations.length === 0) {
      addRec(
        'Independently verify the sender using an official website, directory, or known contact number before acting.',
        'Baseline verification precaution when no automated guidance matched.',
        'SAFORA Baseline Safety Guidance'
      );
      addRec(
        'Do not send money, share OTPs or passwords, or open unverified links until legitimacy is confirmed.',
        'Baseline credential and payment protection.',
        'SAFORA Baseline Safety Guidance'
      );
    }

    return recommendations.slice(0, 8);
  }

  _buildTransparencySection({
    detectiveOutput,
    evidenceOutput,
    missingInfo = [],
    signalToolOutput,
    unresolvedAfterMaxRounds = false,
    partialResult = false,
    errMsg = null,
  }) {
    const dedupe = (items) => [
      ...new Set(items.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())),
    ];

    const supportedFindings = (evidenceOutput?.verifiedFindings || [])
      .filter((f) => f.status === 'supported')
      .map((f) =>
        f.evidenceExcerpt
          ? `${f.claim} (Quoted: "${f.evidenceExcerpt}")`
          : f.claim
      );

    const inferredFindings = (evidenceOutput?.verifiedFindings || [])
      .filter((f) => f.status === 'inferred')
      .map((f) => f.claim);

    const unverifiableFindings = (evidenceOutput?.verifiedFindings || [])
      .filter((f) => f.status === 'unverifiable' || f.status === 'unsupported')
      .map((f) => `${f.claim} — ${f.note}`);

    const verified = dedupe([
      ...(evidenceOutput?.directlyObserved || []),
      ...supportedFindings,
    ]);

    if (verified.length === 0 && detectiveOutput?.supportingExcerpts?.length) {
      for (const excerpt of detectiveOutput.supportingExcerpts) {
        verified.push(`Quoted directly from submitted text: "${excerpt}"`);
      }
    }

    const inferred = dedupe([
      ...(evidenceOutput?.inferred || []),
      ...inferredFindings,
    ]);

    const uncertaintyNotes = dedupe(detectiveOutput?.uncertainty || []);

    const unknownOrUncertain = dedupe([
      ...uncertaintyNotes,
      ...(evidenceOutput?.unverified || []),
      ...unverifiableFindings,
      ...missingInfo,
    ]);

    if (!signalToolOutput) {
      unknownOrUncertain.unshift(
        'Deterministic pattern-analysis tool output was unavailable during this scan.'
      );
    }
    if (unresolvedAfterMaxRounds) {
      unknownOrUncertain.unshift(
        `Guardian did not issue final approval within ${MAX_REVIEW_ROUNDS} review rounds.`
      );
    }
    if (partialResult && errMsg) {
      unknownOrUncertain.unshift(`Workflow stopped early: ${errMsg}`);
    }

    return {
      verified,
      inferred,
      unknownOrUncertain,
      uncertaintyNotes,
      limitations: STATIC_LIMITATIONS,
    };
  }

  _buildPartialReport({
    job,
    detectiveOutput,
    evidenceOutput,
    signalToolOutput,
    guidanceToolOutput,
    errMsg,
  }) {
    const toolSignalsDetected = (signalToolOutput?.signals || []).filter((s) => s.detected);
    const missingInfo = [
      ...(detectiveOutput?.missingContext || []),
      `Pipeline interrupted: ${errMsg}`,
    ];
    const safetyRecommendations = this._buildSafetyRecommendations({
      guardianSteps: [
        'Treat this scan as incomplete and independently verify the sender before taking action.',
        'Do not pay fees, share OTPs, or open unverified links.',
      ],
      guidanceRecords: guidanceToolOutput?.records || [],
    });
    const transparency = this._buildTransparencySection({
      detectiveOutput,
      evidenceOutput: evidenceOutput || {
        directlyObserved: [],
        inferred: [],
        unverified: ['Full multi-agent verification did not finish.'],
        verifiedFindings: [],
      },
      missingInfo,
      signalToolOutput,
      partialResult: true,
      errMsg,
    });

    return {
      scanId: job.id,
      createdAt: job.createdAt,
      completedAt: new Date().toISOString(),
      executionMode: job.mode,
      source: job.source || 'web',
      sourceApp: job.sourceApp || null,
      modelUsed: job.modelUsed,
      incompleteAssessment: true,
      confidenceNotComputed: true,
      providerUnavailable: true,
      incompleteReason: `Workflow stopped early due to error: ${errMsg}`,
      concernLevel: 'INCONCLUSIVE',
      messageSummary:
        evidenceOutput?.independentSummary ||
        detectiveOutput?.summary ||
        'Partial results only — full multi-agent pipeline did not complete.',
      warningSignals:
        detectiveOutput?.detectedSignals?.map((s) => ({
          name: s.name,
          severity: s.severity,
          explanation: s.explanation,
          supportingExcerpt: s.excerpt,
          source: 'Detective Agent (Partial)',
        })) ||
        toolSignalsDetected.map((ts) => ({
          name: ts.signalName,
          severity: ts.severity,
          explanation: ts.explanation,
          supportingExcerpt: ts.supportingExcerpt || 'Pattern matched',
          source: 'analyzeMessageSignals Tool',
        })),
      evidenceQuotes: [
        ...new Set([
          ...(detectiveOutput?.supportingExcerpts || []),
          ...toolSignalsDetected.map((s) => s.supportingExcerpt).filter(Boolean),
        ]),
      ],
      factsVsInterpretations: {
        directlyObserved: evidenceOutput?.directlyObserved || [],
        inferred: evidenceOutput?.inferred || [],
        unverified:
          evidenceOutput?.unverified || ['Full multi-agent verification did not finish.'],
      },
      missingInformation: missingInfo,
      guardianReview: {
        verdict: 'REQUEST_REVISION',
        critique: 'Guardian review did not complete due to an upstream error.',
        corrections: [],
        reviewRoundsCount: job.reviewRounds.length,
        rounds: job.reviewRounds,
      },
      safetyGuidance: guidanceToolOutput?.records || [],
      safeNextSteps: safetyRecommendations.map((r) => r.action),
      safetyRecommendations,
      transparency,
      limitations: STATIC_LIMITATIONS,
    };
  }

  async buildDeterministicFallbackScan({
    message,
    source = 'manual',
    sourceApp = null,
    checkpointState = null,
    errMsg = 'AI provider temporarily unavailable.',
    executeTool = executeRegisteredTool,
  }) {
    const publicCreated = this.createJob({ message, demoMode: false, source, sourceApp });
    const job = this.jobs.get(publicCreated.id);
    job.mode = 'deterministic_fallback';
    job.modelUsed = 'deterministic-tools-fallback';
    job.partialResult = true;
    job.error = errMsg;

    let detectiveOutput = checkpointState?.detectiveOutput || null;
    let evidenceOutput = checkpointState?.evidenceOutput || null;
    let signalToolOutput = checkpointState?.signalToolOutput || null;
    let guidanceToolOutput = checkpointState?.guidanceToolOutput || null;
    if (Array.isArray(checkpointState?.toolTraces)) {
      job.toolTraces = structuredClone(checkpointState.toolTraces);
    }
    if (Array.isArray(checkpointState?.handoffs)) {
      job.handoffs = structuredClone(checkpointState.handoffs);
    }
    if (Array.isArray(checkpointState?.reviewRounds)) {
      job.reviewRounds = structuredClone(checkpointState.reviewRounds);
    }
    if (checkpointState?.agents) {
      for (const k of ['detective', 'evidence', 'guardian']) {
        if (checkpointState.agents[k]) {
          job.agents[k] = structuredClone(checkpointState.agents[k]);
        }
      }
    }

    if (!signalToolOutput) {
      const sigRes = await executeTool({
        toolName: 'analyzeMessageSignals',
        requestingAgent: 'Deterministic Fallback Pipeline',
        input: { message },
      });
      job.toolTraces.push(sigRes.trace);
      if (sigRes.ok) signalToolOutput = sigRes.output;
    }

    if (!guidanceToolOutput) {
      const guideRes = await executeTool({
        toolName: 'lookupSafetyGuidance',
        requestingAgent: 'Deterministic Fallback Pipeline',
        input: { categories: signalToolOutput?.detectedCategories || [], message },
      });
      job.toolTraces.push(guideRes.trace);
      if (guideRes.ok) guidanceToolOutput = guideRes.output;
    }

    if (!detectiveOutput && job.agents.detective.status !== 'failed') {
      job.agents.detective.status = 'failed';
      job.agents.detective.error = errMsg;
      job.agents.detective.activity = `Skipped/unavailable: ${errMsg}`;
    }
    if (!evidenceOutput && job.agents.evidence.status !== 'failed') {
      job.agents.evidence.status = 'failed';
      job.agents.evidence.error = errMsg;
      job.agents.evidence.activity = `Skipped/unavailable: ${errMsg}`;
    }
    if (job.agents.guardian.status !== 'completed' && job.agents.guardian.status !== 'failed') {
      job.agents.guardian.status = 'failed';
      job.agents.guardian.error = errMsg;
      job.agents.guardian.activity = `Skipped/unavailable: ${errMsg}`;
    }

    job.finalReport = this._buildPartialReport({
      job,
      detectiveOutput,
      evidenceOutput,
      signalToolOutput,
      guidanceToolOutput,
      errMsg,
    });
    job.status = 'incomplete';
    job.completedAt = new Date().toISOString();
    return this.getPublicJob(job.id);
  }
}

export const orchestrator = new AnalysisOrchestrator();
