import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eraser,
  Loader2,
  Play,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { SAMPLE_MESSAGES } from '../data/sampleMessages';
import { fetchJobStatus, startAnalysis, streamJobUpdates } from '../services/api';
import LiveExecutionWorkspace from '../components/LiveExecutionWorkspace';
import FinalReportView from '../components/FinalReportView';

const MAX_CHARS = 4000;

function normalizeInputText(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n');
}

export default function ScannerPage({
  health,
  activeJob,
  setActiveJob,
  onJobCompleted,
  prefillMessage,
  clearPrefill,
}) {
  const [message, setMessage] = useState(SAMPLE_MESSAGES[0].text);
  const [demoMode, setDemoMode] = useState(false);
  const [simulateToolFailure, setSimulateToolFailure] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState('');
  const [geminiUnavailableBanner, setGeminiUnavailableBanner] = useState(false);

  const cleanupStreamRef = useRef(null);

  useEffect(() => {
    if (prefillMessage) {
      setMessage(prefillMessage);
      clearPrefill?.();
    }
  }, [prefillMessage, clearPrefill]);

  // If backend reports Gemini key is missing, surface clear notice instead of pretending Live AI runs
  useEffect(() => {
    if (health && !health.geminiConfigured) {
      setGeminiUnavailableBanner(true);
    } else if (health?.geminiConfigured) {
      setGeminiUnavailableBanner(false);
    }
  }, [health]);

  useEffect(() => {
    return () => {
      cleanupStreamRef.current?.();
    };
  }, []);

  const trimmedLength = message.trim().length;
  const validationError =
    trimmedLength === 0
      ? 'Paste or select a message to analyze.'
      : trimmedLength < 5
      ? 'Message must be at least 5 characters.'
      : message.length > MAX_CHARS
      ? `Message cannot exceed ${MAX_CHARS} characters.`
      : '';

  async function launchAnalysis(useDemoOverride = null) {
    if (validationError) {
      setError(validationError);
      return;
    }

    const useDemo = useDemoOverride !== null ? useDemoOverride : demoMode;

    cleanupStreamRef.current?.();
    setError('');
    setIsRunning(true);

    try {
      const cleanMessage = normalizeInputText(message).trim();
      const { jobId, accessToken, job } = await startAnalysis({
        message: cleanMessage,
        demoMode: useDemo,
        simulateToolFailure,
      });
      setActiveJob(job);

      // Subscribe to live backend SSE updates
      let finished = false;
      const stopStream = streamJobUpdates(
        jobId,
        accessToken,
        (snapshot) => {
          setActiveJob(snapshot);
          if ((snapshot.status === 'completed' || snapshot.status === 'failed') && !finished) {
            finished = true;
            setIsRunning(false);
            if (snapshot.finalReport) {
              onJobCompleted?.(snapshot);
            }
            if (snapshot.status === 'failed' && snapshot.error) {
              setError(snapshot.error);
            }
          }
        },
        async () => {
          // Bounded automatic fallback polling if SSE closes before completion
          for (let attempt = 0; attempt < 4; attempt++) {
            if (finished) return;
            try {
              const { job: latest } = await fetchJobStatus(jobId, accessToken);
              setActiveJob(latest);
              if (latest.status === 'completed' || latest.status === 'failed') {
                finished = true;
                setIsRunning(false);
                if (latest.finalReport) onJobCompleted?.(latest);
                if (latest.status === 'failed' && latest.error) setError(latest.error);
                return;
              }
              await new Promise((r) => setTimeout(r, 1200));
            } catch {
              break;
            }
          }
          if (!finished) {
            setIsRunning(false);
            setError(
              'Lost connection while monitoring analysis progress. Please verify the backend is running and retry.'
            );
          }
        }
      );

      cleanupStreamRef.current = stopStream;
    } catch (err) {
      setIsRunning(false);
      if (err.code === 'GEMINI_NOT_CONFIGURED') {
        setGeminiUnavailableBanner(true);
        setError(
          'Live Gemini AI is unavailable because GEMINI_API_KEY is not configured on the backend. Configure an API key or run explicitly in Visibly Labeled Demo Mode.'
        );
      } else if (err.message?.includes('429')) {
        setError('Rate limit reached. Please wait a minute before starting another scan.');
      } else {
        setError(
          err.message ||
            'Unable to start analysis. Ensure the backend server is reachable and try again.'
        );
      }
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Message Scanner</h1>
          <p className="text-sm text-slate-400 mt-1">
            Submit a suspicious message to run Detective, Evidence, and Guardian with real backend
            tools.
          </p>
        </div>
      </div>

      {/* Gemini Unavailable Notice */}
      {geminiUnavailableBanner && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-100">
          <div className="flex items-start gap-2.5 max-w-2xl">
            <AlertTriangle className="h-4 w-4 text-amber-300 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-amber-200">
                Live Gemini API Not Configured on Backend
              </div>
              <p className="mt-0.5 text-amber-100/85">
                SAFORA will never pretend simulated output is live AI. To test the complete real
                backend orchestrator and deterministic tools without a Gemini key, switch on{' '}
                <strong>Visibly Labeled Demo Mode</strong> or click the button to run in Demo Mode.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isRunning || Boolean(validationError)}
            onClick={() => {
              setDemoMode(true);
              launchAnalysis(true);
            }}
            className="rounded-lg border border-amber-400/50 bg-amber-500/20 px-3.5 py-2 text-xs font-semibold text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
          >
            Run in Demo Mode
          </button>
        </div>
      )}

      {/* Input Workspace */}
      <section className="rounded-2xl border border-slate-800 bg-[#0a142b] p-5 sm:p-6 space-y-5">
        {/* Sample Selector Buttons */}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
            <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
            <span>Load Realistic Sample Message</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {SAMPLE_MESSAGES.map((sample) => (
              <button
                key={sample.id}
                type="button"
                disabled={isRunning}
                onClick={() => {
                  setMessage(sample.text);
                  setError('');
                }}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  message === sample.text
                    ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100'
                    : 'border-slate-700/80 bg-[#071024] text-slate-300 hover:border-cyan-500/40 hover:text-white'
                } disabled:opacity-50`}
              >
                {sample.label}
              </button>
            ))}
          </div>
        </div>

        {/* Textarea */}
        <div className="space-y-2">
          <label htmlFor="safora-message-input" className="block text-xs font-medium text-slate-300">
            Message Content to Inspect (treated strictly as untrusted input)
          </label>
          <textarea
            id="safora-message-input"
            rows={5}
            maxLength={MAX_CHARS}
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              if (error) setError('');
            }}
            placeholder="Paste an SMS, WhatsApp message, email excerpt, job offer, or payment request here..."
            className="w-full rounded-xl border border-slate-700/90 bg-[#060d1f] p-4 text-sm text-slate-100 placeholder-slate-500 focus:border-cyan-400 focus:outline-none focus:ring-1 focus:ring-cyan-400/40"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>
              {message.length} / {MAX_CHARS} characters
            </span>
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-300">
                <input
                  type="checkbox"
                  checked={demoMode}
                  onChange={(e) => setDemoMode(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900 text-cyan-400 focus:ring-cyan-500"
                />
                <span>Visibly Labeled Demo Mode</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-400">
                <input
                  type="checkbox"
                  checked={simulateToolFailure}
                  onChange={(e) => setSimulateToolFailure(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900 text-amber-400 focus:ring-amber-500"
                />
                <span>Simulate Tool 1 Failure (Test)</span>
              </label>
            </div>
          </div>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            <ShieldAlert className="h-4 w-4 shrink-0 text-rose-300 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <button
            type="button"
            disabled={isRunning || message.length === 0}
            onClick={() => {
              setMessage('');
              setError('');
            }}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900/70 px-4 py-2.5 text-xs font-medium text-slate-300 hover:border-slate-600 hover:text-white disabled:opacity-40"
          >
            <Eraser className="h-4 w-4" />
            <span>Clear Input</span>
          </button>

          <button
            type="button"
            disabled={isRunning}
            onClick={() => launchAnalysis(null)}
            className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-500 to-teal-500 px-6 py-2.5 text-sm font-semibold text-slate-950 hover:from-cyan-400 hover:to-teal-400 disabled:opacity-60 transition"
          >
            {isRunning ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Running Multi-Agent Analysis...</span>
              </>
            ) : (
              <>
                <Play className="h-4 w-4" />
                <span>Analyze Message</span>
              </>
            )}
          </button>
        </div>
        <p className="text-[11px] text-slate-500">
          Human oversight: SAFORA only inspects text and recommends actions—it never clicks links,
          sends messages, transfers funds, or blocks accounts automatically.
        </p>
      </section>

      {/* Empty / Loading / Live / Final States */}
      {!activeJob && !isRunning && !error && (
        <div className="rounded-xl border border-slate-800/80 bg-[#091227]/60 px-5 py-8 text-center">
          <p className="text-sm font-medium text-slate-300">Ready to inspect a message</p>
          <p className="mt-1 text-xs text-slate-400">
            Paste text or choose a sample above, then click Analyze Message to run Detective,
            Evidence, and Guardian.
          </p>
        </div>
      )}

      {isRunning && !activeJob && (
        <div className="flex items-center justify-center gap-3 rounded-xl border border-slate-800 bg-[#091227] px-5 py-8 text-xs text-slate-300">
          <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
          <span>Initializing SAFORA orchestrator and assigning Detective...</span>
        </div>
      )}

      {/* Show live pipeline while running or if scan stopped without a report */}
      {activeJob && !activeJob.finalReport && <LiveExecutionWorkspace job={activeJob} />}

      {/* Final Report (with expandable technical & agent details) */}
      {activeJob?.finalReport && (
        <FinalReportView report={activeJob.finalReport} job={activeJob} />
      )}
    </div>
  );
}
