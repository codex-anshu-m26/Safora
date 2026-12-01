import { useState } from 'react';
import {
  AlertTriangle,
  FileUp,
  Link as LinkIcon,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { StepStatusBadge } from '../components/ConcernBadge';
import {
  ingestAutomationEvent,
  retryDeadLetterJob,
  triggerMonitoringTick,
} from '../services/automationApi';

export default function MonitoringPage({ automationState, onRefresh, health }) {
  const [eventType, setEventType] = useState('text');
  const [content, setContent] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [demoMode, setDemoMode] = useState(!health?.geminiConfigured);
  const [submitting, setSubmitting] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const events = automationState?.events || [];
  const jobs = automationState?.jobs || [];
  const settings = automationState?.settings;

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 64 * 1024) {
      setFeedback({ type: 'error', text: 'File exceeds 64 KB limit for safe text inspection.' });
      return;
    }
    const text = await file.text();
    setEventType('upload');
    setContent(text.slice(0, 4000));
    setFeedback({ type: 'info', text: `Loaded "${file.name}" (${Math.min(text.length, 4000)} chars).` });
  }

  async function handleIngest(e) {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await ingestAutomationEvent({
        eventType,
        sourceType: 'manual',
        content: eventType === 'url' ? urlInput : content,
        url: eventType === 'url' ? urlInput : null,
        demoMode: demoMode || !health?.geminiConfigured,
      });
      if (res.duplicate) {
        setFeedback({ type: 'info', text: res.message });
      } else {
        setFeedback({
          type: 'success',
          text: `Event queued for automated 3-agent investigation (Job ${res.jobId.slice(0, 8)}).`,
        });
        setContent('');
        setUrlInput('');
      }
      await onRefresh?.();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTick() {
    setTicking(true);
    try {
      const res = await triggerMonitoringTick();
      setFeedback({
        type: 'info',
        text: `Monitoring check ran: ${res.enqueued} scheduled job(s) enqueued.`,
      });
      await onRefresh?.();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setTicking(false);
    }
  }

  async function handleRetry(jobId) {
    try {
      await retryDeadLetterJob(jobId);
      setFeedback({ type: 'success', text: `Re-queued job ${jobId.slice(0, 8)}.` });
      await onRefresh?.();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Live Monitoring &amp; Event Ingestion</h1>
          <p className="text-xs text-slate-400 mt-1">
            Submit text, URLs, or uploaded files into the persistent background pipeline and monitor
            live SSE job status.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={ticking}
            onClick={handleTick}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3.5 py-2 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${ticking ? 'animate-spin' : ''}`} />
            <span>Run Scheduled Tick</span>
          </button>
        </div>
      </div>

      {/* Automated Ingestion Form */}
      <form
        onSubmit={handleIngest}
        className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {['text', 'url', 'upload'].map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setEventType(mode)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium capitalize transition ${
                  eventType === mode
                    ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                    : 'border-slate-800 bg-[#060d1f] text-slate-400 hover:text-white'
                }`}
              >
                {mode === 'url' ? 'Suspicious URL' : mode === 'upload' ? 'Upload Content' : 'Message Text'}
              </button>
            ))}
          </div>

          <span className="text-[11px] text-slate-400">
            Last successful run:{' '}
            {settings?.lastSuccessfulRunAt
              ? new Date(settings.lastSuccessfulRunAt).toLocaleString()
              : 'None yet'}
          </span>
        </div>

        {eventType === 'url' ? (
          <div className="space-y-1.5">
            <label className="flex items-center gap-1.5 text-xs text-slate-300">
              <LinkIcon className="h-3.5 w-3.5 text-cyan-400" />
              <span>URL to Inspect (analyzed safely without clicking or fetching untrusted pages)</span>
            </label>
            <input
              type="url"
              required
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://example-verify-login.com/secure"
              className="w-full rounded-lg border border-slate-700 bg-[#060d1f] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
            />
          </div>
        ) : (
          <div className="space-y-2">
            {eventType === 'upload' && (
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-[#060d1f] px-3.5 py-2 text-xs text-cyan-200 hover:border-cyan-500/40">
                <FileUp className="h-4 w-4" />
                <span>Choose .txt / .eml / .json / .csv file (max 64 KB)</span>
                <input
                  type="file"
                  accept=".txt,.eml,.json,.csv,.log"
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </label>
            )}
            <textarea
              rows={4}
              maxLength={4000}
              required
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste suspicious text or email content for automated background investigation..."
              className="w-full rounded-lg border border-slate-700 bg-[#060d1f] p-3.5 text-sm text-white placeholder-slate-500 focus:border-cyan-400 focus:outline-none"
            />
          </div>
        )}

        {feedback && (
          <div
            className={`rounded-lg border px-3.5 py-2 text-xs ${
              feedback.type === 'error'
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                : feedback.type === 'success'
                ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200'
            }`}
          >
            {feedback.text}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={demoMode || !health?.geminiConfigured}
              disabled={!health?.geminiConfigured}
              onChange={(e) => setDemoMode(e.target.checked)}
              className="rounded border-slate-600 bg-slate-900 text-cyan-400"
            />
            <span>
              {health?.geminiConfigured
                ? 'Run in Demo Mode (unchecked = Live Gemini)'
                : 'Demo Mode active (Gemini key not configured)'}
            </span>
          </label>

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-500 to-teal-500 px-5 py-2 text-xs font-semibold text-slate-950 hover:from-cyan-400 hover:to-teal-400 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            <span>{submitting ? 'Ingesting...' : 'Ingest & Queue Investigation'}</span>
          </button>
        </div>
      </form>

      {/* Background Jobs & Recent Ingested Events */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Radio className="h-4 w-4 text-cyan-400" />
              Background Job Queue ({jobs.length})
            </h2>
          </div>
          {jobs.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">No background jobs queued yet.</p>
          ) : (
            <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {jobs.map((job) => (
                <div
                  key={job.id}
                  className="rounded-lg border border-slate-800 bg-[#060d1f] p-3 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-cyan-300">{job.id.slice(0, 8)}</span>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-slate-400">
                        Attempts: {job.attempts}/{job.max_attempts}
                      </span>
                      <StepStatusBadge
                        status={job.status === 'dead_letter' ? 'failed' : job.status === 'retrying' ? 'running' : job.status}
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>Type: {job.job_type}</span>
                    <span>{new Date(job.created_at).toLocaleTimeString()}</span>
                  </div>
                  {job.last_error && (
                    <div className="flex items-center justify-between gap-2 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
                      <span className="truncate">{job.last_error}</span>
                      {job.status === 'dead_letter' && (
                        <button
                          type="button"
                          onClick={() => handleRetry(job.id)}
                          className="shrink-0 inline-flex items-center gap-1 rounded border border-rose-400/50 px-2 py-0.5 text-[10px] font-semibold hover:bg-rose-500/20"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Retry
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-300" />
            Ingested Events (PII-Redacted Previews) ({events.length})
          </h2>
          {events.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">No events ingested yet.</p>
          ) : (
            <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {events.map((evt) => (
                <div
                  key={evt.id}
                  className="rounded-lg border border-slate-800 bg-[#060d1f] p-3 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="rounded border border-slate-700 px-2 py-0.5 text-[10px] uppercase text-cyan-200">
                      {evt.source_type} · {evt.event_type}
                    </span>
                    <StepStatusBadge status={evt.status === 'processing' ? 'running' : evt.status === 'queued' ? 'pending' : evt.status} />
                  </div>
                  <p className="text-slate-300 truncate">{evt.redacted_preview}</p>
                  <div className="text-[10px] text-slate-500 flex justify-between">
                    <span>Hash: {evt.content_hash.slice(0, 12)}</span>
                    <span>{new Date(evt.created_at).toLocaleTimeString()}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
