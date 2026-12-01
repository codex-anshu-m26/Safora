import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  RotateCcw,
  SearchCheck,
  ShieldCheck,
  Wrench,
  XCircle,
} from 'lucide-react';
import { StepStatusBadge } from './ConcernBadge';

const AGENT_META = {
  detective: {
    icon: SearchCheck,
    accent: 'text-cyan-300 border-cyan-500/30 bg-cyan-500/10',
  },
  evidence: {
    icon: Bot,
    accent: 'text-teal-300 border-teal-500/30 bg-teal-500/10',
  },
  guardian: {
    icon: ShieldCheck,
    accent: 'text-sky-300 border-sky-500/30 bg-sky-500/10',
  },
};

export default function LiveExecutionWorkspace({ job }) {
  if (!job) return null;

  const hasRevision = job.handoffs?.some((h) => h.type === 'revision');

  return (
    <section className="space-y-6">
      {/* Execution Mode Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#0b1630]/90 px-4 py-3">
        <div className="flex items-center gap-2.5 text-sm">
          <span className="font-medium text-white">Orchestrator Run:</span>
          <code className="rounded bg-slate-900 px-2 py-0.5 text-xs text-cyan-300">{job.id}</code>
          <StepStatusBadge status={job.status === 'queued' ? 'pending' : job.status} />
        </div>
        <div className="text-xs text-slate-300">
          {job.mode === 'demo' ? (
            <span className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-amber-200 font-medium">
              Visibly Labeled Demo Mode (Backend tools real; agent reasoning deterministic)
            </span>
          ) : (
            <span className="rounded-md border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1 text-cyan-200 font-medium">
              Live Gemini Execution ({job.modelUsed})
            </span>
          )}
        </div>
      </div>

      {/* Analysis Plan */}
      <div className="rounded-xl border border-slate-800 bg-[#0a142b] p-5">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
            Orchestrator Task Plan
          </h3>
          <span className="text-xs text-slate-400">
            Review rounds: {job.reviewRounds?.length || 0} / {job.maxRounds || 2}
          </span>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {job.plan.map((step, index) => (
            <div
              key={step.id}
              className="rounded-lg border border-slate-800/90 bg-[#071024] p-3 flex flex-col justify-between gap-2"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-xs font-semibold text-slate-400">0{index + 1}</span>
                <StepStatusBadge status={step.status} />
              </div>
              <div>
                <div className="text-sm font-medium text-white">{step.title}</div>
                <div className="text-[11px] text-cyan-300/80 mt-0.5">{step.owner}</div>
                <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">{step.detail}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Handoff Visualization */}
      <div className="rounded-xl border border-slate-800 bg-[#0a142b] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
            Multi-Agent Handoff Flow
          </h3>
          {hasRevision && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-200">
              <RotateCcw className="h-3.5 w-3.5" />
              Revision Critique Handoff Triggered
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-medium mb-4">
          <span className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-slate-200">
            User Message
          </span>
          <ArrowRight className="h-4 w-4 text-slate-500" />
          <span className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 py-1.5 text-cyan-200">
            Detective
          </span>
          <ArrowRight className="h-4 w-4 text-slate-500" />
          <span className="rounded-lg border border-teal-500/30 bg-teal-500/10 px-3 py-1.5 text-teal-200">
            Evidence + Tools
          </span>
          <ArrowRight className="h-4 w-4 text-slate-500" />
          <span className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-sky-200">
            Guardian
          </span>
          {hasRevision && (
            <>
              <RotateCcw className="h-4 w-4 text-amber-400 mx-1" />
              <span className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-amber-200">
                Return Handoff &amp; Re-Audit
              </span>
            </>
          )}
        </div>

        {job.handoffs?.length > 0 && (
          <div className="space-y-2">
            {job.handoffs.map((h) => (
              <div
                key={h.id}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                  h.type === 'revision'
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-100'
                    : 'border-slate-800 bg-[#071024] text-slate-300'
                }`}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-semibold text-white">{h.from}</span>
                  <ArrowRight className="h-3.5 w-3.5 text-cyan-400" />
                  <span className="font-semibold text-white">{h.to}</span>
                  <span className="text-slate-400">· Round {h.round}</span>
                  <span className="text-slate-300">{h.reason}</span>
                </div>
                <span className="text-[11px] text-slate-500">
                  {new Date(h.timestamp).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Three Agent Cards */}
      <div className="grid gap-4 lg:grid-cols-3">
        {['detective', 'evidence', 'guardian'].map((key) => {
          const agent = job.agents[key];
          const meta = AGENT_META[key];
          const Icon = meta.icon;

          return (
            <div
              key={key}
              className="rounded-xl border border-slate-800 bg-[#0a142b] p-4 flex flex-col gap-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className={`rounded-lg border p-2 ${meta.accent}`}>
                    <Icon className="h-4 w-4" />
                  </div>
                  <div>
                    <div className="font-semibold text-white">{agent.name}</div>
                    <div className="text-xs text-slate-400">{agent.role}</div>
                  </div>
                </div>
                <StepStatusBadge status={agent.status} />
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">{agent.activity}</p>

              {agent.output && key === 'detective' && (
                <div className="rounded-lg border border-slate-800 bg-[#071024] p-3 text-xs space-y-1.5">
                  <div className="text-slate-400 font-medium">
                    Preliminary: <span className="text-cyan-200">{agent.output.preliminaryConcern}</span>
                  </div>
                  <p className="text-slate-300">{agent.output.summary}</p>
                </div>
              )}

              {agent.output && key === 'evidence' && (
                <div className="rounded-lg border border-slate-800 bg-[#071024] p-3 text-xs space-y-1.5">
                  <div className="text-slate-400 font-medium">
                    Refined: <span className="text-teal-200">{agent.output.refinedConcern}</span>
                  </div>
                  <p className="text-slate-300">{agent.output.independentSummary}</p>
                </div>
              )}

              {agent.output && key === 'guardian' && (
                <div className="rounded-lg border border-slate-800 bg-[#071024] p-3 text-xs space-y-1.5">
                  <div className="text-slate-400 font-medium">
                    Verdict: <span className="text-sky-200">{agent.output.verdict}</span>
                  </div>
                  <p className="text-slate-300">{agent.output.critique}</p>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Tool Execution Traces */}
      <div className="rounded-xl border border-slate-800 bg-[#0a142b] p-5">
        <div className="mb-3 flex items-center gap-2">
          <Wrench className="h-4 w-4 text-cyan-300" />
          <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
            Backend Tool Execution Traces
          </h3>
        </div>

        {(!job.toolTraces || job.toolTraces.length === 0) ? (
          <p className="text-xs text-slate-400">Waiting for tool execution...</p>
        ) : (
          <div className="space-y-3">
            {job.toolTraces.map((trace) => (
              <div
                key={trace.id}
                className="rounded-lg border border-slate-800 bg-[#071024] p-3.5 text-xs space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {trace.status === 'success' ? (
                      <CheckCircle2 className="h-4 w-4 text-teal-400" />
                    ) : (
                      <XCircle className="h-4 w-4 text-rose-400" />
                    )}
                    <code className="font-semibold text-cyan-200">{trace.toolName}</code>
                    <span className="text-slate-400">called by {trace.requestingAgent}</span>
                  </div>
                  <div className="flex items-center gap-3 text-slate-400">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      {trace.durationMs} ms
                    </span>
                    <span>{new Date(trace.timestamp).toLocaleTimeString()}</span>
                  </div>
                </div>

                {trace.error && (
                  <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-200">
                    Error: {trace.error}
                  </div>
                )}

                <details className="group">
                  <summary className="cursor-pointer text-cyan-300/90 hover:text-cyan-200">
                    Inspect recorded input &amp; actual output
                  </summary>
                  <div className="mt-2 grid gap-2 md:grid-cols-2">
                    <pre className="overflow-x-auto rounded bg-[#050b18] p-2.5 text-[11px] text-slate-300 border border-slate-800/80">
                      {JSON.stringify(trace.input, null, 2)}
                    </pre>
                    <pre className="overflow-x-auto rounded bg-[#050b18] p-2.5 text-[11px] text-slate-300 border border-slate-800/80 max-h-56">
                      {JSON.stringify(trace.output, null, 2)}
                    </pre>
                  </div>
                </details>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
