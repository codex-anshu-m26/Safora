import { resolveAsyncDatabase } from '../db/databaseConfig.js';
import { logEvent } from '../utils/logger.js';

const DEFAULT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS || 25000);

export function getGeminiConfig() {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3-flash-preview';
  const isConfigured = Boolean(apiKey && apiKey !== 'your_gemini_api_key_here');
  return { apiKey, model, isConfigured };
}

export function extractJsonFromText(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('AI response was not a string.');
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('AI response was empty.');
  }
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Malformed JSON returned by AI model.');
  }
}

export function parseProviderRetryMs(response, parsedErrorBody = null, nowMs = Date.now()) {
  const headerVal = response?.headers?.get?.('retry-after');
  if (headerVal) {
    const numSec = Number(headerVal);
    if (Number.isFinite(numSec) && numSec > 0) {
      return Math.ceil(numSec * 1000);
    }
    const parsedDate = Date.parse(headerVal);
    if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
      return Math.ceil(parsedDate - nowMs);
    }
  }

  const details = parsedErrorBody?.error?.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      const delayStr = d?.retryDelay;
      if (typeof delayStr === 'string') {
        const msMatch = delayStr.match(/^([\d.]+)ms$/i);
        if (msMatch) return Math.ceil(Number(msMatch[1]));
        const secMatch = delayStr.match(/^([\d.]+)s$/i);
        if (secMatch) return Math.ceil(Number(secMatch[1]) * 1000);
      }
    }
  }
  return null;
}

export function detectQuotaExhaustion(status, rawText = '', parsedBody = null) {
  if (status !== 429) return false;
  const errStatus = String(parsedBody?.error?.status || '').toUpperCase();
  const combined = `${errStatus} ${parsedBody?.error?.message || ''} ${rawText}`.toLowerCase();
  return (
    errStatus === 'RESOURCE_EXHAUSTED' ||
    combined.includes('exceeded your current quota') ||
    combined.includes('quota exceeded') ||
    combined.includes('daily limit') ||
    combined.includes('insufficient quota')
  );
}

export class GeminiClientManager {
  constructor({
    db = null,
    fetchFn = null,
    nowFn = () => Date.now(),
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    maxConcurrent = Number(process.env.GEMINI_MAX_CONCURRENT || 2),
    minDelayMs = Number(process.env.GEMINI_MIN_DELAY_MS || 1200),
    maxRetries = Number(process.env.GEMINI_MAX_RETRIES || 2),
    backoffBaseMs = Number(process.env.GEMINI_BACKOFF_BASE_MS || 1000),
    backoffMaxMs = Number(process.env.GEMINI_BACKOFF_MAX_MS || 15000),
    inlineRetryCeilingMs = Number(process.env.GEMINI_INLINE_RETRY_CEILING_MS || 6000),
    workspaceRpmLimit = Number(process.env.GEMINI_WORKSPACE_RPM_LIMIT || 12),
    circuitFailureThreshold = Number(process.env.GEMINI_CIRCUIT_FAILURE_THRESHOLD || 3),
    circuitCooldownMs = Number(process.env.GEMINI_CIRCUIT_COOLDOWN_MS || 60000),
  } = {}) {
    this.db = db ? resolveAsyncDatabase(db) : null;
    this._persistTail = Promise.resolve();
    this._loadPromise = null;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;

    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 2);
    this.minDelayMs = Math.max(0, Number(minDelayMs) || 0);
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.backoffBaseMs = Math.max(10, Number(backoffBaseMs) || 1000);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, Number(backoffMaxMs) || 15000);
    this.inlineRetryCeilingMs = Math.max(0, Number(inlineRetryCeilingMs) || 6000);
    this.workspaceRpmLimit = Math.max(1, Number(workspaceRpmLimit) || 12);
    this.circuitFailureThreshold = Math.max(1, Number(circuitFailureThreshold) || 3);
    this.circuitCooldownMs = Math.max(50, Number(circuitCooldownMs) || 60000);

    // Concurrency & pacing queue state
    this.activeRequests = 0;
    this.pendingRequests = 0;
    this._waiters = [];
    this._lastDispatchAtMs = 0;
    this._pacingTail = Promise.resolve();
    this._inFlightDedup = new Map();
    this._workspaceHistory = new Map();

    // Circuit breaker & telemetry state
    this.circuitState = 'closed'; // closed | open | half_open
    this._halfOpenProbeActive = false;
    this.consecutiveFailures = 0;
    this.rateLimitEventsCount = 0;
    this.quotaExhaustedCount = 0;
    this.networkErrorCount = 0;
    this.lastRateLimitAt = null;
    this.openedAt = null;
    this.nextRetryAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this._lastTripReason = null;

    if (this.db) {
      this._loadPromise = this._loadStateFromDb().catch(() => {});
    }
  }

  async initializePersistence(db = null) {
    this.db = resolveAsyncDatabase(db);
    await this._loadStateFromDb();
  }

  attachDb(db) {
    const resolved = db ? resolveAsyncDatabase(db) : null;
    if (resolved && this.db !== resolved) {
      this.db = resolved;
      this._loadPromise = this._loadStateFromDb().catch(() => {});
    }
    return this._loadPromise;
  }

  async flushPersistence() {
    await this._persistTail;
  }

  async _loadStateFromDb() {
    if (!this.db || typeof this.db.get !== 'function') return;
    try {
      const row = await this.db.get(`SELECT * FROM provider_health WHERE provider = 'gemini'`);
      if (!row) return;
      this.circuitState = row.circuit_state || 'closed';
      this.consecutiveFailures = Number(row.consecutive_failures || 0);
      this.rateLimitEventsCount = Number(row.rate_limit_events || 0);
      this.quotaExhaustedCount = Number(row.quota_exhausted_events || 0);
      this.networkErrorCount = Number(row.network_errors || 0);
      this.lastRateLimitAt = row.last_rate_limit_at || null;
      this.openedAt = row.opened_at || null;
      this.nextRetryAt = row.next_retry_at || null;
      this.lastSuccessAt = row.last_success_at || null;
      this.lastError = row.last_error || null;
    } catch {
      // Table may not exist in ephemeral contexts
    }
  }

  _persistState() {
    if (!this.db || typeof this.db.run !== 'function') return;
    const status = this.getStatus().providerStatus;
    const params = [
      status,
      this.circuitState,
      this.consecutiveFailures,
      this.rateLimitEventsCount,
      this.quotaExhaustedCount,
      this.networkErrorCount,
      this.lastRateLimitAt,
      this.openedAt,
      this.nextRetryAt,
      this.lastSuccessAt,
      this.lastError,
      new Date(this.nowFn()).toISOString(),
    ];
    const sql = `INSERT INTO provider_health
       (provider, status, circuit_state, consecutive_failures, rate_limit_events, quota_exhausted_events, network_errors, last_rate_limit_at, opened_at, next_retry_at, last_success_at, last_error, updated_at)
       VALUES ('gemini', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider) DO UPDATE SET
         status = excluded.status,
         circuit_state = excluded.circuit_state,
         consecutive_failures = excluded.consecutive_failures,
         rate_limit_events = excluded.rate_limit_events,
         quota_exhausted_events = excluded.quota_exhausted_events,
         network_errors = excluded.network_errors,
         last_rate_limit_at = excluded.last_rate_limit_at,
         opened_at = excluded.opened_at,
         next_retry_at = excluded.next_retry_at,
         last_success_at = excluded.last_success_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`;

    const writePromise = this.db.run(sql, params).catch(() => {});
    this._persistTail = this._persistTail.then(() => writePromise, () => writePromise);
  }

  _evaluateCircuitBeforeCall() {
    const nowMs = this.nowFn();
    if (this.circuitState === 'open') {
      const retryAtMs = this.nextRetryAt ? new Date(this.nextRetryAt).getTime() : 0;
      if (nowMs < retryAtMs) {
        const waitMs = Math.max(100, retryAtMs - nowMs);
        const err = new Error(
          `Gemini circuit breaker is open until ${this.nextRetryAt}. Pending AI work preserved for automatic recovery.`
        );
        err.code = 'GEMINI_CIRCUIT_OPEN';
        err.transient = true;
        err.retryAfterMs = waitMs;
        err.isQuotaExhausted = this._lastTripReason === 'quota';
        throw err;
      }
      this.circuitState = 'half_open';
      this._halfOpenProbeActive = false;
      this._persistState();
      logEvent('info', 'gemini_circuit', 'half_open_probe_ready', {
        previousError: this.lastError,
      });
    }

    if (this.circuitState === 'half_open') {
      if (this._halfOpenProbeActive) {
        const err = new Error(
          'Gemini circuit breaker recovery probe already in progress; deferring additional AI requests.'
        );
        err.code = 'GEMINI_CIRCUIT_OPEN';
        err.transient = true;
        err.retryAfterMs = Math.min(this.circuitCooldownMs, 5000);
        throw err;
      }
      this._halfOpenProbeActive = true;
    }
  }

  _checkWorkspaceRateLimit(workspaceId = 'global') {
    const key = workspaceId || 'global';
    const nowMs = this.nowFn();
    const cutoff = nowMs - 60000;
    const prev = (this._workspaceHistory.get(key) || []).filter((ts) => ts > cutoff);
    if (prev.length >= this.workspaceRpmLimit) {
      const retryAfterMs = Math.max(500, prev[0] + 60000 - nowMs + 50);
      this._workspaceHistory.set(key, prev);
      const err = new Error(
        `Workspace AI request rate limit reached (${this.workspaceRpmLimit} requests/min). Deferred automatically.`
      );
      err.code = 'GEMINI_WORKSPACE_QUOTA';
      err.transient = true;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }
    prev.push(nowMs);
    this._workspaceHistory.set(key, prev);
  }

  _recordSuccess() {
    const wasOpenOrDegraded = this.circuitState !== 'closed' || this.consecutiveFailures > 0;
    this.circuitState = 'closed';
    this._halfOpenProbeActive = false;
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.nextRetryAt = null;
    this.lastError = null;
    this._lastTripReason = null;
    this.lastSuccessAt = new Date(this.nowFn()).toISOString();
    this._persistState();
    if (wasOpenOrDegraded) {
      logEvent('info', 'gemini_circuit', 'circuit_closed_recovered', {});
    }
  }

  _openCircuit(reason, errorMessage, retryAfterMs = null) {
    const nowMs = this.nowFn();
    const waitMs = Math.min(
      Math.max(this.circuitCooldownMs, Number(retryAfterMs) || 0),
      5 * 60 * 1000
    );
    this.circuitState = 'open';
    this._halfOpenProbeActive = false;
    this.openedAt = new Date(nowMs).toISOString();
    this.nextRetryAt = new Date(nowMs + waitMs).toISOString();
    this.lastError = errorMessage;
    this._lastTripReason = reason;
    this._persistState();
    logEvent('warn', 'gemini_circuit', 'circuit_opened', {
      reason,
      nextRetryAt: this.nextRetryAt,
      consecutiveFailures: this.consecutiveFailures,
      error: errorMessage,
    });
  }

  _recordFailure(err, { immediateTrip = false, reason = 'transient' } = {}) {
    const nowIso = new Date(this.nowFn()).toISOString();
    this.consecutiveFailures += 1;
    this.lastError = err?.message || 'Gemini provider error';

    if (err?.code === 'GEMINI_RATE_LIMIT' || err?.code === 'GEMINI_QUOTA_EXHAUSTED') {
      this.rateLimitEventsCount += 1;
      this.lastRateLimitAt = nowIso;
    }
    if (err?.isQuotaExhausted || err?.code === 'GEMINI_QUOTA_EXHAUSTED') {
      this.quotaExhaustedCount += 1;
    }
    if (err?.code === 'GEMINI_NETWORK_ERROR' || err?.code === 'GEMINI_TIMEOUT') {
      this.networkErrorCount += 1;
    }

    if (this.circuitState === 'half_open') {
      this._openCircuit(reason, this.lastError, err?.retryAfterMs);
      return;
    }

    if (immediateTrip || this.consecutiveFailures >= this.circuitFailureThreshold) {
      this._openCircuit(reason, this.lastError, err?.retryAfterMs);
      return;
    }

    this._persistState();
  }

  async _acquireConcurrencyAndPace() {
    this.pendingRequests += 1;
    try {
      if (this.activeRequests >= this.maxConcurrent) {
        await new Promise((resolve) => this._waiters.push(resolve));
      }
      this.activeRequests += 1;
    } finally {
      this.pendingRequests = Math.max(0, this.pendingRequests - 1);
    }

    // Enforce configurable minimum delay between request starts cleanly via serialized pacing
    if (this.minDelayMs > 0) {
      const waitTicket = this._pacingTail.then(async () => {
        const elapsed = this.nowFn() - this._lastDispatchAtMs;
        if (this._lastDispatchAtMs > 0 && elapsed < this.minDelayMs) {
          await this.sleepFn(this.minDelayMs - elapsed);
        }
        this._lastDispatchAtMs = this.nowFn();
      });
      this._pacingTail = waitTicket.catch(() => {});
      await waitTicket;
    }
  }

  _releaseConcurrency() {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    const next = this._waiters.shift();
    if (next) next();
  }

  _computeJitteredBackoffMs(attempt, providerRetryMs = null) {
    const exp = Math.min(this.backoffMaxMs, this.backoffBaseMs * Math.pow(2, attempt));
    const jitterFactor = 0.75 + Math.random() * 0.5;
    const jittered = Math.round(exp * jitterFactor);
    if (providerRetryMs && providerRetryMs > jittered) {
      return providerRetryMs;
    }
    return jittered;
  }

  getStatus() {
    const { isConfigured, model } = getGeminiConfig();
    let providerStatus = 'healthy';
    if (!isConfigured) {
      providerStatus = 'not_configured';
    } else if (this.circuitState === 'open') {
      providerStatus = this._lastTripReason === 'quota' ? 'unavailable' : 'rate_limited';
    } else if (this.circuitState === 'half_open' || this.consecutiveFailures > 0) {
      providerStatus = 'degraded';
    }

    return {
      provider: 'gemini',
      model,
      isConfigured,
      providerStatus,
      circuitState: this.circuitState,
      consecutiveFailures: this.consecutiveFailures,
      pendingRequests: this.pendingRequests,
      activeRequests: this.activeRequests,
      maxConcurrent: this.maxConcurrent,
      minDelayMs: this.minDelayMs,
      workspaceRpmLimit: this.workspaceRpmLimit,
      rateLimitEventsCount: this.rateLimitEventsCount,
      quotaExhaustedCount: this.quotaExhaustedCount,
      networkErrorCount: this.networkErrorCount,
      lastRateLimitAt: this.lastRateLimitAt,
      openedAt: this.openedAt,
      nextRetryAt: this.nextRetryAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
    };
  }

  resetForTests() {
    this.activeRequests = 0;
    this.pendingRequests = 0;
    this._waiters = [];
    this._lastDispatchAtMs = 0;
    this._inFlightDedup.clear();
    this._workspaceHistory.clear();
    this.circuitState = 'closed';
    this._halfOpenProbeActive = false;
    this.consecutiveFailures = 0;
    this.rateLimitEventsCount = 0;
    this.quotaExhaustedCount = 0;
    this.networkErrorCount = 0;
    this.lastRateLimitAt = null;
    this.openedAt = null;
    this.nextRetryAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this._lastTripReason = null;
  }

  async callStructured({
    systemInstruction,
    userPrompt,
    schema,
    maxRetries = this.maxRetries,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    workspaceId = 'global',
    dedupKey = null,
    ignoreConfigCheck = false,
  }) {
    const { apiKey, model, isConfigured } = getGeminiConfig();
    if (!ignoreConfigCheck && !isConfigured) {
      const err = new Error('GEMINI_API_KEY is not configured on the backend.');
      err.code = 'GEMINI_NOT_CONFIGURED';
      throw err;
    }

    if (dedupKey && this._inFlightDedup.has(dedupKey)) {
      return this._inFlightDedup.get(dedupKey);
    }

    const executeTask = async () => {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;
      const doFetch = this.fetchFn || globalThis.fetch;

      let lastError = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        this._evaluateCircuitBeforeCall();
        this._checkWorkspaceRateLimit(workspaceId);
        await this._acquireConcurrencyAndPace();

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let completedNormally = false;

        try {
          const response = await doFetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey || 'test-key',
            },
            signal: controller.signal,
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: systemInstruction }],
              },
              contents: [
                {
                  role: 'user',
                  parts: [{ text: userPrompt }],
                },
              ],
              generationConfig: {
                temperature: 0.2,
                responseMimeType: 'application/json',
              },
            }),
          });

          clearTimeout(timer);

          if (!response.ok) {
            let rawText = '';
            let parsedErrBody = null;
            try {
              rawText = typeof response.text === 'function' ? await response.text() : '';
              parsedErrBody = rawText ? JSON.parse(rawText) : null;
            } catch {
              // Body is non-JSON or unreadable
            }

            const providerRetryMs = parseProviderRetryMs(response, parsedErrBody, this.nowFn());
            const isQuota = detectQuotaExhaustion(response.status, rawText, parsedErrBody);

            const statusErr = new Error(
              response.status === 401 || response.status === 403
                ? 'Gemini API authentication failed. Verify the backend GEMINI_API_KEY configuration.'
                : isQuota
                ? 'Gemini API quota exhausted. Circuit breaker opened until recovery window.'
                : response.status === 429
                ? 'Gemini API rate limit exceeded. Retrying with bounded backoff.'
                : response.status === 404
                ? `Configured Gemini model (${model}) is unavailable for this API key.`
                : `Gemini API returned HTTP ${response.status}.`
            );

            statusErr.httpStatus = response.status;
            statusErr.retryAfterMs = providerRetryMs;
            statusErr.isQuotaExhausted = isQuota;
            statusErr.code =
              response.status === 401 || response.status === 403
                ? 'GEMINI_AUTH_ERROR'
                : isQuota
                ? 'GEMINI_QUOTA_EXHAUSTED'
                : response.status === 429
                ? 'GEMINI_RATE_LIMIT'
                : response.status === 404
                ? 'GEMINI_MODEL_ERROR'
                : response.status >= 500
                ? 'GEMINI_SERVICE_ERROR'
                : 'GEMINI_HTTP_ERROR';
            statusErr.transient = response.status === 429 || response.status >= 500;

            if (isQuota) {
              this._recordFailure(statusErr, { immediateTrip: true, reason: 'quota' });
              throw statusErr;
            }

            if (statusErr.transient) {
              this._recordFailure(statusErr, {
                immediateTrip: false,
                reason: response.status === 429 ? 'rate_limit' : 'service_error',
              });

              const waitMs = this._computeJitteredBackoffMs(attempt, providerRetryMs);
              statusErr.retryAfterMs = waitMs;

              if (
                attempt < maxRetries &&
                this.circuitState !== 'open' &&
                waitMs <= this.inlineRetryCeilingMs
              ) {
                lastError = statusErr;
                this._releaseConcurrency();
                completedNormally = true;
                await this.sleepFn(waitMs);
                continue;
              }
            }
            throw statusErr;
          }

          const payload = await response.json();
          const candidateText =
            payload?.candidates?.[0]?.content?.parts
              ?.map((p) => p?.text || '')
              .join('') || '';

          const parsedJson = extractJsonFromText(candidateText);
          const validated = schema.parse(parsedJson);
          this._recordSuccess();
          return { data: validated, model };
        } catch (err) {
          clearTimeout(timer);
          if (err?.name === 'AbortError') {
            lastError = new Error(`Gemini API request timed out after ${timeoutMs}ms.`);
            lastError.code = 'GEMINI_TIMEOUT';
            lastError.transient = true;
            this._recordFailure(lastError, { immediateTrip: false, reason: 'timeout' });
          } else if (err instanceof TypeError || /ECONNRESET|ETIMEDOUT|ENOTFOUND|network/i.test(err?.message || '')) {
            lastError = new Error('Unable to reach Gemini API over the network.');
            lastError.code = 'GEMINI_NETWORK_ERROR';
            lastError.transient = true;
            this._recordFailure(lastError, { immediateTrip: false, reason: 'network' });
          } else {
            lastError = err;
            if (err?.name === 'ZodError' || err?.message?.includes('Malformed JSON')) {
              lastError.transient = true;
            }
          }

          if (
            attempt < maxRetries &&
            lastError?.transient &&
            !lastError?.isQuotaExhausted &&
            this.circuitState !== 'open'
          ) {
            const waitMs = this._computeJitteredBackoffMs(attempt, lastError?.retryAfterMs);
            if (waitMs <= this.inlineRetryCeilingMs) {
              this._releaseConcurrency();
              completedNormally = true;
              await this.sleepFn(waitMs);
              continue;
            }
          }
          throw lastError;
        } finally {
          if (!completedNormally) {
            if (this.circuitState === 'half_open') {
              this._halfOpenProbeActive = false;
            }
            this._releaseConcurrency();
          }
        }
      }

      throw lastError || new Error('Gemini API call failed.');
    };

    const promise = executeTask().finally(() => {
      if (dedupKey) this._inFlightDedup.delete(dedupKey);
    });
    if (dedupKey) {
      this._inFlightDedup.set(dedupKey, promise);
    }
    return promise;
  }
}

export const geminiClient = new GeminiClientManager({ db: null });

export async function callGeminiStructured(options) {
  return geminiClient.callStructured(options);
}
