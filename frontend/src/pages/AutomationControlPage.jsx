import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  Bell,
  CheckCircle2,
  Clock,
  Cpu,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sliders,
} from 'lucide-react';
import { StepStatusBadge } from '../components/ConcernBadge';
import {
  decideApproval,
  retryDeadLetterJob,
  retryNotificationDelivery,
  sendTestNotificationEmail,
  triggerMonitoringTick,
  updateAutomationSettings,
} from '../services/automationApi';

export default function AutomationControlPage({ automationState, onRefresh }) {
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const settings = automationState?.settings;
  const sources = automationState?.sources || [];
  const jobs = automationState?.jobs || [];
  const approvals = automationState?.approvals || [];
  const metrics = automationState?.metrics;
  const workerHealth = automationState?.workerHealth;
  const deliverySummary = automationState?.deliverySummary;
  const deliveries = automationState?.deliveries || [];
  const notifications = automationState?.notifications || [];
  const failedNotifications = notifications.filter((n) => n.emailStatus === 'failed');
  const integrity = automationState?.integrity;
  const provider = metrics?.provider || workerHealth?.provider || null;
  const agentStats = metrics?.agentStats || {
    detective: { completed: 0, failed: 0 },
    evidence: { completed: 0, failed: 0 },
    guardian: { completed: 0, failed: 0 },
  };

  const activeWorker = workerHealth?.workers?.[0] || null;
  const activeSources = sources.filter((s) => s.status === 'connected');
  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  const failedOrDeadJobs = jobs.filter(
    (j) => j.status === 'dead_letter' || j.status === 'retrying'
  );
  const scheduledSources = sources.filter((s) =>
    ['url_watcher', 'scheduled_url_check', 'api_integration'].includes(s.sourceType)
  );
  const systemErrors = [
    ...(activeWorker?.last_error ? [`Worker: ${activeWorker.last_error}`] : []),
    ...sources
      .filter((s) => s.lastError)
      .map((s) => `Source (${s.label}): ${s.lastError}`),
    ...failedOrDeadJobs
      .filter((j) => j.last_error)
      .slice(0, 3)
      .map((j) => `Job ${j.id.slice(0, 8)}: ${j.last_error}`),
  ];

  async function patchSetting(patch) {
    setSaving(true);
    setStatusMsg('');
    try {
      await updateAutomationSettings(patch);
      setStatusMsg('Automation policy & monitoring settings saved.');
      await onRefresh?.();
    } catch (err) {
      setStatusMsg(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleQuickApproval(id, decision) {
    await decideApproval(id, decision, 'Decided from Control Center');
    await onRefresh?.();
  }

  async function handleRetryJob(id) {
    await retryDeadLetterJob(id);
    await onRefresh?.();
  }

  async function handleRunTick() {
    setSaving(true);
    try {
      const res = await triggerMonitoringTick();
      setStatusMsg(`Scheduled monitoring check completed (${res.enqueued} job(s) enqueued).`);
      await onRefresh?.();
    } finally {
      setSaving(false);
    }
  }

  async function handleSendTestEmail() {
    setSaving(true);
    setStatusMsg('');
    try {
      const res = await sendTestNotificationEmail();
      setStatusMsg(`Test email sent via ${res.provider} (${res.emailStatus}).`);
      await onRefresh?.();
    } catch (err) {
      setStatusMsg(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleRetryDelivery(deliveryId) {
    setSaving(true);
    setStatusMsg('');
    try {
      const res = await retryNotificationDelivery(deliveryId);
      setStatusMsg(
        res.ok
          ? `Delivery retried successfully via ${res.provider}.`
          : res.error || 'Delivery retry failed.'
      );
      await onRefresh?.();
    } catch (err) {
      setStatusMsg(err.message);
    } finally {
      setSaving(false);
    }
  }

  if (!settings) {
    return (
      <div className="rounded-xl border border-slate-800 bg-[#091227] p-8 text-center text-xs text-slate-400">
        Loading Continuous Monitoring Control Center...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Control Header */}
      <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
            <Sliders className="h-6 w-6 text-cyan-300" />
            <span>Continuous Monitoring Control Center</span>
          </h1>
          <p className="text-xs text-slate-400">
            Backend-driven continuous monitoring, worker health, job leases, schedules, policy
            thresholds, and dead-letter recovery.
          </p>
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300 pt-1">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-cyan-400" />
              Last Monitoring Run:{' '}
              <strong>
                {settings.lastSuccessfulRunAt
                  ? new Date(settings.lastSuccessfulRunAt).toLocaleString()
                  : 'None'}
              </strong>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-teal-400" />
              Last Successful AI Investigation:{' '}
              <strong>
                {metrics?.lastAiInvestigationAt || provider?.lastSuccessAt
                  ? new Date(
                      metrics?.lastAiInvestigationAt || provider?.lastSuccessAt
                    ).toLocaleString()
                  : 'None'}
              </strong>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={saving}
            onClick={handleRunTick}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3.5 py-2 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
            <span>Run Check Now</span>
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => patchSetting({ monitoringEnabled: !settings.monitoringEnabled })}
            className={`inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-xs font-semibold transition ${
              settings.monitoringEnabled
                ? 'border border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                : 'bg-gradient-to-r from-cyan-500 to-teal-500 text-slate-950 hover:from-cyan-400 hover:to-teal-400'
            }`}
          >
            {settings.monitoringEnabled ? (
              <>
                <Pause className="h-4 w-4" />
                <span>Pause Monitoring</span>
              </>
            ) : (
              <>
                <Play className="h-4 w-4" />
                <span>Start Monitoring</span>
              </>
            )}
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-4 py-2.5 text-xs text-cyan-200">
          {statusMsg}
        </div>
      )}

      {/* Live Backend Telemetry KPIs */}
      <section className="grid gap-3 grid-cols-2 md:grid-cols-4 lg:grid-cols-6">
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Monitoring State</div>
          <div
            className={`mt-1 text-base font-bold ${
              settings.monitoringEnabled ? 'text-teal-300' : 'text-slate-300'
            }`}
          >
            {settings.monitoringEnabled ? 'ACTIVE' : 'PAUSED'}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Queue Length</div>
          <div className="mt-1 text-base font-bold text-cyan-300">
            {metrics?.queueLength ?? 0}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Running Jobs</div>
          <div className="mt-1 text-base font-bold text-sky-300">
            {metrics?.runningInvestigations ?? 0}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Scheduled Sources</div>
          <div className="mt-1 text-base font-bold text-white">{scheduledSources.length}</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Dead-Letter Jobs</div>
          <div
            className={`mt-1 text-base font-bold ${
              (metrics?.deadLetterJobs ?? 0) > 0 ? 'text-rose-300' : 'text-teal-300'
            }`}
          >
            {metrics?.deadLetterJobs ?? 0}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-3.5">
          <div className="text-[11px] text-slate-400">Pre-Filtered (AI Saved)</div>
          <div className="mt-1 text-base font-bold text-cyan-200">
            {metrics?.preFilteredInvestigations ?? 0}
          </div>
        </div>
      </section>

      {/* Backend Worker Health + Notification Delivery Status */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Cpu className="h-4 w-4 text-cyan-300" />
              <span>Backend Worker Health &amp; DB Integrity</span>
            </h2>
            <span
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                activeWorker?.status === 'running'
                  ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-200'
              }`}
            >
              {activeWorker?.status || 'offline'}
            </span>
          </div>
          {activeWorker ? (
            <div className="grid gap-2 sm:grid-cols-2 text-slate-300">
              <div>
                Worker ID: <code className="text-cyan-300">{activeWorker.worker_id}</code>
              </div>
              <div>
                Heartbeat:{' '}
                <span className="text-slate-200">
                  {new Date(activeWorker.last_heartbeat_at).toLocaleTimeString()}
                </span>
              </div>
              <div>
                Processed: <strong className="text-teal-300">{activeWorker.processed_total}</strong>
              </div>
              <div>
                Failed: <strong className="text-rose-300">{activeWorker.failed_total}</strong>
              </div>
              <div>
                Database Integrity ({integrity?.driver || 'sqlite'}):{' '}
                <strong className={integrity?.ok ? 'text-teal-300' : 'text-rose-300'}>
                  {integrity?.result || 'unknown'}
                </strong>
              </div>
              <div>Active Leases: {activeWorker.active_jobs_count}</div>
            </div>
          ) : (
            <p className="text-slate-400">No active worker heartbeat recorded yet.</p>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-cyan-300" />
              <h2 className="text-sm font-semibold text-white">Notification Delivery Status</h2>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={handleSendTestEmail}
              className="rounded border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
            >
              Send Test Email
            </button>
          </div>
          <div className="text-[11px] text-slate-400">
            Email Provider:{' '}
            <strong className="text-cyan-300 uppercase">
              {settings.emailProvider || (settings.emailProviderConfigured ? 'configured' : 'none')}
            </strong>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
            <div className="rounded border border-slate-800 bg-[#060d1f] p-2.5">
              <div className="text-base font-bold text-teal-300">
                {deliverySummary?.delivered ?? 0}
              </div>
              <div className="text-[10px] uppercase text-slate-400">Delivered</div>
            </div>
            <div className="rounded border border-slate-800 bg-[#060d1f] p-2.5">
              <div className="text-base font-bold text-cyan-300">
                {deliverySummary?.queued ?? 0}
              </div>
              <div className="text-[10px] uppercase text-slate-400">Queued</div>
            </div>
            <div className="rounded border border-slate-800 bg-[#060d1f] p-2.5">
              <div className="text-base font-bold text-rose-300">
                {deliverySummary?.failed ?? 0}
              </div>
              <div className="text-[10px] uppercase text-slate-400">Failed</div>
            </div>
            <div className="rounded border border-slate-800 bg-[#060d1f] p-2.5">
              <div className="text-base font-bold text-slate-300">
                {deliverySummary?.not_configured ?? 0}
              </div>
              <div className="text-[10px] uppercase text-slate-400">Unconfigured</div>
            </div>
          </div>

          {failedNotifications.length > 0 && (
            <div className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
              {failedNotifications.length} failed email notification(s) recorded:{' '}
              {failedNotifications
                .slice(0, 2)
                .map((n) => n.title)
                .join(', ')}
            </div>
          )}

          {deliveries.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-slate-800/80 max-h-40 overflow-y-auto pr-1">
              <div className="text-[11px] font-semibold text-slate-300">
                Recent Delivery History ({deliveries.length})
              </div>
              {deliveries.slice(0, 12).map((d) => {
                const canRetry =
                  d.channel === 'email' &&
                  (d.status === 'failed' || d.status === 'not_configured') &&
                  Boolean(settings.emailProviderConfigured);
                return (
                  <div
                    key={d.id}
                    className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-cyan-300 uppercase mr-1.5">{d.channel}</span>
                      <span className="text-slate-200 truncate">{d.notificationTitle}</span>
                      {d.lastError && (
                        <div className="text-[10px] text-rose-300 truncate">{d.lastError}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`uppercase text-[10px] font-semibold ${
                          d.status === 'delivered'
                            ? 'text-teal-300'
                            : d.status === 'failed'
                            ? 'text-rose-300'
                            : 'text-slate-400'
                        }`}
                      >
                        {d.status} ({d.attempts}/{d.maxAttempts})
                      </span>
                      {canRetry && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleRetryDelivery(d.id)}
                          className="rounded border border-cyan-500/40 px-2 py-0.5 text-[10px] text-cyan-200 hover:bg-cyan-500/10 disabled:opacity-50"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Gemini Provider Reliability, Circuit Breaker & Agent Telemetry */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-cyan-300" />
              <span>AI Provider Reliability &amp; Circuit Breaker</span>
            </h2>
            <span
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                provider?.providerStatus === 'healthy'
                  ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                  : provider?.providerStatus === 'rate_limited' || provider?.providerStatus === 'degraded'
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              }`}
            >
              {provider?.providerStatus || 'unknown'}
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 text-slate-300">
            <div>
              Circuit State:{' '}
              <strong
                className={
                  provider?.circuitState === 'closed'
                    ? 'text-teal-300 uppercase'
                    : provider?.circuitState === 'half_open'
                    ? 'text-amber-300 uppercase'
                    : 'text-rose-300 uppercase'
                }
              >
                {provider?.circuitState || 'closed'}
              </strong>
            </div>
            <div>
              Model: <code className="text-cyan-300">{provider?.model || 'N/A'}</code>
            </div>
            <div>
              Pending / Active AI Requests:{' '}
              <strong className="text-cyan-300">
                {provider?.pendingRequests ?? 0} / {provider?.activeRequests ?? 0}
              </strong>{' '}
              (max {provider?.maxConcurrent ?? 2})
            </div>
            <div>
              Rate-Limit / Quota Events:{' '}
              <strong className="text-amber-300">
                {provider?.rateLimitEventsCount ?? 0} / {provider?.quotaExhaustedCount ?? 0}
              </strong>
            </div>
            <div>
              Retry Schedule:{' '}
              <span className="text-slate-200">
                {provider?.nextRetryAt
                  ? new Date(provider.nextRetryAt).toLocaleTimeString()
                  : 'Ready now'}
              </span>
            </div>
            <div>
              Min Request Pacing:{' '}
              <strong>{provider?.minDelayMs ?? 1200}ms</strong> ({provider?.workspaceRpmLimit ?? 12} rpm/ws)
            </div>
          </div>
          {provider?.lastError && (
            <div className="rounded border border-amber-500/30 bg-[#060d1f] px-3 py-2 text-[11px] text-amber-200">
              Latest Provider Event: {provider.lastError}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Activity className="h-4 w-4 text-cyan-300" />
              <span>Agent Reliability &amp; Investigation Recovery</span>
            </h2>
            <span className="text-[11px] text-slate-400">
              Incomplete: <strong className="text-amber-300">{metrics?.incompleteInvestigations ?? 0}</strong>{' '}
              · Failed: <strong className="text-rose-300">{metrics?.failedInvestigations ?? 0}</strong>{' '}
              · Recovering: <strong className="text-cyan-300">{metrics?.recoveringJobs ?? 0}</strong>
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2.5 text-center">
            {['detective', 'evidence', 'guardian'].map((agentKey) => (
              <div key={agentKey} className="rounded border border-slate-800 bg-[#060d1f] p-2.5">
                <div className="text-[11px] font-semibold uppercase text-slate-200">
                  {agentKey}
                </div>
                <div className="mt-1 text-xs">
                  <span className="text-teal-300 font-bold">
                    {agentStats[agentKey]?.completed ?? 0} ok
                  </span>{' '}
                  <span className="text-slate-500">/</span>{' '}
                  <span className="text-rose-300 font-bold">
                    {agentStats[agentKey]?.failed ?? 0} fail
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Schedules, Thresholds & Notification Preferences */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
          <h2 className="text-sm font-semibold text-white">Schedule &amp; Policy Thresholds</h2>
          <div className="grid gap-4 sm:grid-cols-2 text-xs">
            <div className="space-y-1.5">
              <label className="block text-slate-300 font-medium">Monitoring Schedule</label>
              <select
                value={settings.scheduleIntervalSec}
                onChange={(e) => patchSetting({ scheduleIntervalSec: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-700 bg-[#060d1f] px-3 py-2 text-white"
              >
                <option value={30}>Every 30 seconds</option>
                <option value={60}>Every 1 minute</option>
                <option value={300}>Every 5 minutes</option>
                <option value={900}>Every 15 minutes</option>
                <option value={3600}>Every 1 hour</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-slate-300 font-medium">Alert Risk Threshold</label>
              <select
                value={settings.riskThreshold}
                onChange={(e) => patchSetting({ riskThreshold: e.target.value })}
                className="w-full rounded-lg border border-slate-700 bg-[#060d1f] px-3 py-2 text-white capitalize"
              >
                <option value="low">Low &amp; Above</option>
                <option value="medium">Medium &amp; Above</option>
                <option value="high">High &amp; Critical</option>
                <option value="critical">Critical Only</option>
              </select>
            </div>
          </div>

          <div className="space-y-2.5 pt-2 border-t border-slate-800 text-xs">
            <div className="font-medium text-slate-300">Permitted Automated Actions</div>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-400">
                Auto-execute reversible low-risk actions (record findings, reports, rechecks)
              </span>
              <input
                type="checkbox"
                checked={settings.autoExecuteLowRisk}
                onChange={(e) => patchSetting({ autoExecuteLowRisk: e.target.checked })}
                className="rounded border-slate-600 bg-slate-900 text-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-400">
                Require explicit human approval for sensitive actions (quarantine/escalation)
              </span>
              <input
                type="checkbox"
                checked={settings.requireApprovalSensitive}
                onChange={(e) => patchSetting({ requireApprovalSensitive: e.target.checked })}
                className="rounded border-slate-600 bg-slate-900 text-cyan-400"
              />
            </label>
          </div>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white">Notification Preferences</h2>
          <div className="space-y-2.5 text-xs">
            {[
              ['notifyHighPriority', 'High-priority threat alerts'],
              ['notifyCompletion', 'Investigation completion notifications'],
              ['notifyApproval', 'Pending user approval alerts'],
              ['notifyIntegrationDisconnect', 'Source unavailable & disconnection notices'],
              ['notifyJobFailure', 'Worker & dead-letter failure alerts'],
              [
                'emailNotificationsEnabled',
                `Email notifications (${
                  settings.emailProviderConfigured
                    ? 'Provider configured'
                    : 'No EMAIL_WEBHOOK_URL configured on backend'
                })`,
              ],
            ].map(([key, label]) => (
              <label key={key} className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-slate-300">{label}</span>
                <input
                  type="checkbox"
                  checked={Boolean(settings[key])}
                  onChange={(e) => patchSetting({ [key]: e.target.checked })}
                  className="rounded border-slate-600 bg-slate-900 text-cyan-400"
                />
              </label>
            ))}
          </div>
        </section>
      </div>

      {/* Connected Sources Sync Schedule + Pending Approvals + System Errors & Failed Jobs */}
      <div className="grid gap-5 lg:grid-cols-3">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              Source Sync Status ({activeSources.length}/{sources.length})
            </h2>
            <Link to="/integrations" className="text-xs text-cyan-300 hover:underline">
              Manage →
            </Link>
          </div>
          {sources.length === 0 ? (
            <p className="text-xs text-slate-400">No sources connected yet.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {sources.map((s) => (
                <li
                  key={s.id}
                  className="rounded border border-slate-800 bg-[#060d1f] p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{s.label}</span>
                    <span className="text-[10px] uppercase text-cyan-300">{s.status}</span>
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Last sync:{' '}
                    {s.lastSuccessAt ? new Date(s.lastSuccessAt).toLocaleTimeString() : 'Never'}
                    {s.nextScheduledAt &&
                      ` · Next: ${new Date(s.nextScheduledAt).toLocaleTimeString()}`}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              Pending Approvals ({pendingApprovals.length})
            </h2>
            <Link to="/actions" className="text-xs text-cyan-300 hover:underline">
              All →
            </Link>
          </div>
          {pendingApprovals.length === 0 ? (
            <p className="text-xs text-slate-400">No pending approvals.</p>
          ) : (
            <div className="space-y-2">
              {pendingApprovals.slice(0, 4).map((app) => (
                <div
                  key={app.id}
                  className="rounded border border-amber-500/30 bg-[#060d1f] p-2.5 text-xs space-y-2"
                >
                  <div className="font-mono text-amber-200">{app.actionType}</div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleQuickApproval(app.id, 'approve')}
                      className="rounded bg-teal-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickApproval(app.id, 'reject')}
                      className="rounded border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-200"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white">
            System Errors &amp; Failed Jobs ({failedOrDeadJobs.length})
          </h2>
          {systemErrors.length === 0 && failedOrDeadJobs.length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-teal-300">
              <CheckCircle2 className="h-4 w-4" />
              <span>No active system errors or dead-letter jobs.</span>
            </div>
          ) : (
            <div className="space-y-2 text-xs">
              {failedOrDeadJobs.map((j) => (
                <div
                  key={j.id}
                  className="rounded border border-rose-500/30 bg-[#060d1f] p-2.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between">
                    <code className="text-rose-200">{j.id.slice(0, 8)}</code>
                    <StepStatusBadge status={j.status === 'dead_letter' ? 'failed' : 'running'} />
                  </div>
                  <p className="text-[11px] text-slate-400 truncate">{j.last_error}</p>
                  {j.status === 'dead_letter' && (
                    <button
                      type="button"
                      onClick={() => handleRetryJob(j.id)}
                      className="inline-flex items-center gap-1 rounded border border-cyan-500/40 px-2 py-0.5 text-[11px] text-cyan-200"
                    >
                      <RotateCcw className="h-3 w-3" /> Retry Job
                    </button>
                  )}
                </div>
              ))}
              {systemErrors.slice(0, 3).map((errText, idx) => (
                <div
                  key={idx}
                  className="flex items-start gap-1.5 text-[11px] text-rose-200/90"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-400" />
                  <span>{errText}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
