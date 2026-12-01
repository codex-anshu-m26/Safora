import { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  FileSearch,
  ShieldCheck,
} from 'lucide-react';
import { ConcernBadge, StepStatusBadge } from './ConcernBadge';

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

const SEVERITY_PILL = {
  high: 'text-rose-300 border-rose-500/30 bg-rose-500/10',
  medium: 'text-amber-300 border-amber-500/30 bg-amber-500/10',
  low: 'text-slate-300 border-slate-700 bg-slate-800/60',
};

function toConciseLine(text) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  const firstSentence = cleaned.match(/^[^.!?]+[.!?]/);
  const candidate = firstSentence ? firstSentence[0].trim() : cleaned;
  return candidate.length > 140 ? `${candidate.slice(0, 137)}...` : candidate;
}

export default function FinalReportView({ report, job = null }) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [technicalOpen, setTechnicalOpen] = useState(false);

  if (!report) return null;

  const sortedSignals = [...(report.warningSignals || [])].sort(
    (a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3)
  );
  const keySignals = sortedSignals.slice(0, 5);

  const allRecommendations =
    Array.isArray(report.safetyRecommendations) && report.safetyRecommendations.length > 0
      ? report.safetyRecommendations
      : (report.safeNextSteps || []).map((action) => ({
          action,
          basis: 'Practical precaution from safety review.',
          source: 'Guardian Review',
        }));
  const topActions = allRecommendations.slice(0, 4);

  const transparency = report.transparency || {
    verified: report.factsVsInterpretations?.directlyObserved || [],
    inferred: report.factsVsInterpretations?.inferred || [],
    unknownOrUncertain: [
      ...(report.factsVsInterpretations?.unverified || []),
      ...(report.missingInformation || []),
    ],
    limitations: report.limitations || [],
  };

  const baseUnknowns = transparency.unknownOrUncertain || [];
  const defaultLimitPoint =
    'Text analysis highlights risk patterns but cannot prove fraud or confirm sender identity.';
  const cannotVerifyPoints =
    baseUnknowns.length >= 2
      ? baseUnknowns.slice(0, 3)
      : [...baseUnknowns, defaultLimitPoint].slice(0, 3);
  const verdictLine = toConciseLine(report.messageSummary);

  return (
    <section aria-label="SAFORA Final Report" className="space-y-4">
      {/* Incomplete / Partial Notice */}
      {report.incompleteAssessment && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
          <AlertCircle className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
          <div>
            <span className="font-semibold">Incomplete Assessment: </span>
            <span className="text-amber-200/90">{report.incompleteReason}</span>
          </div>
        </div>
      )}

      {/* Unified Primary Report Surface */}
      <div className="rounded-xl border border-slate-800 bg-[#091227] divide-y divide-slate-800/80">
        {/* 1. Concern Level + Concise One-Line Verdict */}
        <div className="p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-2 min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <ConcernBadge level={report.concernLevel} size="lg" />
              <span className="text-xs font-medium text-slate-400">
                {report.executionMode === 'demo' ? 'Demo Mode' : 'Live Gemini'}
              </span>
            </div>
            <p className="text-sm text-slate-200 leading-relaxed">{verdictLine}</p>
          </div>
          <div className="shrink-0 text-left sm:text-right">
            <span className="inline-flex items-center rounded border border-slate-700/80 bg-[#060d1f] px-2.5 py-1 text-[11px] font-medium text-slate-300">
              Guardian: {report.guardianReview?.verdict || 'Reviewed'}
            </span>
          </div>
        </div>

        {/* 2 & 3. Key Warning Signs (max 5) + Recommended Actions (max 4) */}
        <div className="grid divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80 lg:grid-cols-2">
          {/* 2. Key Warning Signs */}
          <div className="p-5 sm:p-6 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
                Key Warning Signs
              </h3>
              {sortedSignals.length > 0 && (
                <span className="text-[11px] text-slate-500">
                  {keySignals.length} of {sortedSignals.length}
                </span>
              )}
            </div>

            {keySignals.length === 0 ? (
              <p className="text-xs text-slate-400 leading-relaxed">
                No high-risk warning patterns were detected in the message text.
              </p>
            ) : (
              <ul className="space-y-2.5">
                {keySignals.map((sig, i) => (
                  <li key={`${sig.name}-${i}`} className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-100">{sig.name}</div>
                      <p className="text-xs text-slate-400 leading-snug">
                        {toConciseLine(sig.explanation)}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                        SEVERITY_PILL[sig.severity] || SEVERITY_PILL.low
                      }`}
                    >
                      {sig.severity}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 3. Recommended Actions */}
          <div className="p-5 sm:p-6 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
              Recommended Actions
            </h3>
            <ul className="space-y-2.5 text-xs text-slate-200">
              {topActions.map((rec, idx) => (
                <li key={idx} className="flex items-start gap-2.5 leading-relaxed">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-cyan-400" />
                  <span>{rec.action}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* 4. What SAFORA Cannot Verify (max 2-3 concise points) */}
        <div className="p-5 sm:p-6 space-y-2.5 bg-[#070f21]/60">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            What SAFORA Cannot Verify
          </h3>
          <ul className="space-y-1.5 text-xs text-slate-400 list-disc pl-4">
            {(cannotVerifyPoints.length > 0
              ? cannotVerifyPoints
              : [
                  'Sender identity, phone ownership, and official domain authenticity cannot be confirmed from text.',
                  'Text analysis highlights risk patterns but does not prove fraud or malicious intent.',
                ]
            ).map((point, idx) => (
              <li key={idx}>{toConciseLine(point)}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* 5. Two Expandable Sections */}
      <div className="space-y-2.5">
        {/* Expandable 1: Evidence & Agent Analysis */}
        <div className="rounded-xl border border-slate-800 bg-[#091227]">
          <button
            type="button"
            aria-expanded={evidenceOpen}
            onClick={() => setEvidenceOpen((prev) => !prev)}
            className="flex w-full items-center justify-between px-5 py-3.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-200 hover:text-cyan-200 transition-colors"
          >
            <span className="flex items-center gap-2.5">
              <FileSearch className="h-4 w-4 text-cyan-400" />
              <span>Evidence &amp; Agent Analysis</span>
            </span>
            {evidenceOpen ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronRight className="h-4 w-4 text-slate-400" />
            )}
          </button>

          {evidenceOpen && (
            <div className="border-t border-slate-800/80 p-5 space-y-5 text-xs">
              {/* Full Summary if truncated */}
              {report.messageSummary && report.messageSummary !== verdictLine && (
                <div className="space-y-1">
                  <div className="font-semibold text-slate-300">Full Assessment Summary</div>
                  <p className="text-slate-400 leading-relaxed">{report.messageSummary}</p>
                </div>
              )}

              {/* Exact Quoted Evidence */}
              <div className="space-y-2">
                <div className="font-semibold text-slate-300">
                  Exact Quoted Evidence ({report.evidenceQuotes?.length || 0})
                </div>
                {!report.evidenceQuotes?.length ? (
                  <p className="text-slate-400">No risk-bearing excerpts quoted from the text.</p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {report.evidenceQuotes.map((quote, idx) => (
                      <div
                        key={idx}
                        className="rounded border border-slate-800 bg-[#060d1f] px-3 py-2 text-cyan-100 font-mono"
                      >
                        &ldquo;{quote}&rdquo;
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Additional Signals beyond top 5 */}
              {sortedSignals.length > 5 && (
                <div className="space-y-2">
                  <div className="font-semibold text-slate-300">
                    Additional Signals ({sortedSignals.length - 5})
                  </div>
                  <ul className="space-y-1.5 text-slate-300 list-disc pl-4">
                    {sortedSignals.slice(5).map((sig, idx) => (
                      <li key={idx}>
                        <span className="font-medium text-white">{sig.name}</span> ({sig.severity}
                        ): {sig.explanation}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Facts vs Interpretations */}
              <div className="grid gap-4 md:grid-cols-3">
                <div className="space-y-1.5">
                  <div className="font-semibold text-cyan-300">Verified / Directly Observed</div>
                  <ul className="space-y-1 text-slate-300 list-disc pl-4">
                    {(transparency.verified || []).map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <div className="font-semibold text-amber-300">Inferred</div>
                  <ul className="space-y-1 text-slate-300 list-disc pl-4">
                    {(transparency.inferred || []).map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1.5">
                  <div className="font-semibold text-slate-300">Unknowns &amp; Missing Info</div>
                  <ul className="space-y-1 text-slate-400 list-disc pl-4">
                    {(transparency.unknownOrUncertain || []).map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>

              {/* Guardian Review & Agent Summaries */}
              <div className="space-y-2 border-t border-slate-800/70 pt-4">
                <div className="flex items-center gap-2 font-semibold text-slate-200">
                  <ShieldCheck className="h-4 w-4 text-cyan-400" />
                  <span>
                    Guardian Critique ({report.guardianReview?.verdict} ·{' '}
                    {report.guardianReview?.reviewRoundsCount ?? 1} round(s))
                  </span>
                </div>
                <p className="text-slate-400 leading-relaxed">{report.guardianReview?.critique}</p>
                {report.guardianReview?.corrections?.length > 0 && (
                  <ul className="list-disc pl-4 text-amber-200/90 space-y-1">
                    {report.guardianReview.corrections.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                )}
              </div>

              {job?.agents && (
                <div className="grid gap-3 md:grid-cols-3">
                  {['detective', 'evidence', 'guardian'].map((key) => {
                    const agent = job.agents[key];
                    if (!agent) return null;
                    return (
                      <div
                        key={key}
                        className="rounded-lg border border-slate-800 bg-[#060d1f] p-3 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-white">{agent.name}</span>
                          <StepStatusBadge status={agent.status} />
                        </div>
                        <p className="text-slate-400 leading-relaxed">{agent.activity}</p>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Safety Guidance Sources & Full Limitations */}
              {report.safetyGuidance?.length > 0 && (
                <div className="space-y-2 border-t border-slate-800/70 pt-4">
                  <div className="font-semibold text-slate-300">Retrieved Safety Guidance</div>
                  <div className="grid gap-2.5 md:grid-cols-2">
                    {report.safetyGuidance.map((rec) => (
                      <div
                        key={rec.id}
                        className="rounded-lg border border-slate-800 bg-[#060d1f] p-3 space-y-1"
                      >
                        <div className="font-semibold text-slate-100">{rec.title}</div>
                        <p className="text-slate-400 leading-relaxed">{rec.guidance}</p>
                        <div className="text-[11px] text-cyan-300/80">{rec.source}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-1 border-t border-slate-800/70 pt-4">
                <div className="font-semibold text-slate-300">Limitations</div>
                <ul className="list-disc pl-4 space-y-1 text-slate-400">
                  {(transparency.limitations || report.limitations || []).map((lim, i) => (
                    <li key={i}>{lim}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>

        {/* Expandable 2: Technical Details & Tool Activity */}
        <div className="rounded-xl border border-slate-800 bg-[#091227]">
          <button
            type="button"
            aria-expanded={technicalOpen}
            onClick={() => setTechnicalOpen((prev) => !prev)}
            className="flex w-full items-center justify-between px-5 py-3.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-200 hover:text-cyan-200 transition-colors"
          >
            <span className="flex items-center gap-2.5">
              <Cpu className="h-4 w-4 text-cyan-400" />
              <span>Technical Details &amp; Tool Activity</span>
            </span>
            {technicalOpen ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronRight className="h-4 w-4 text-slate-400" />
            )}
          </button>

          {technicalOpen && (
            <div className="border-t border-slate-800/80 p-5 space-y-5 text-xs">
              {/* Metadata Row */}
              <div className="flex flex-wrap gap-2.5 text-[11px] text-slate-300">
                <span className="rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1">
                  Scan ID: <code className="text-cyan-300">{report.scanId}</code>
                </span>
                <span className="rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1">
                  Mode: {report.executionMode === 'demo' ? 'Demo Fallback' : 'Live Gemini'}
                </span>
                {report.modelUsed && (
                  <span className="rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1">
                    Model: {report.modelUsed}
                  </span>
                )}
                <span className="rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1">
                  Review Rounds: {report.guardianReview?.reviewRoundsCount ?? 0}
                </span>
                {report.completedAt && (
                  <span className="rounded border border-slate-800 bg-[#060d1f] px-2.5 py-1">
                    Completed: {new Date(report.completedAt).toLocaleString()}
                  </span>
                )}
              </div>

              {/* Orchestrator Plan */}
              {job?.plan?.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-slate-300">Orchestrator Execution Plan</div>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                    {job.plan.map((step) => (
                      <div
                        key={step.id}
                        className="rounded border border-slate-800 bg-[#060d1f] p-2.5 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-slate-100">{step.title}</span>
                          <StepStatusBadge status={step.status} />
                        </div>
                        <div className="text-[11px] text-slate-400">{step.owner}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Handoffs */}
              {job?.handoffs?.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-slate-300">
                    Agent Handoffs ({job.handoffs.length})
                  </div>
                  <div className="space-y-1.5">
                    {job.handoffs.map((h) => (
                      <div
                        key={h.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#060d1f] px-3 py-2 text-slate-300"
                      >
                        <span>
                          <strong className="text-white">{h.from}</strong> →{' '}
                          <strong className="text-white">{h.to}</strong> · Round {h.round}:{' '}
                          {h.reason}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {new Date(h.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Tool Traces */}
              {job?.toolTraces?.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-slate-300">
                    Backend Tool Traces ({job.toolTraces.length})
                  </div>
                  <div className="space-y-2">
                    {job.toolTraces.map((trace) => (
                      <div
                        key={trace.id}
                        className="rounded-lg border border-slate-800 bg-[#060d1f] p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <code className="font-semibold text-cyan-200">{trace.toolName}</code>{' '}
                            <span className="text-slate-400">
                              by {trace.requestingAgent} · {trace.status}
                            </span>
                          </div>
                          <span className="inline-flex items-center gap-1 text-slate-400">
                            <Clock className="h-3 w-3" />
                            {trace.durationMs} ms
                          </span>
                        </div>
                        {trace.error && (
                          <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-200">
                            {trace.error}
                          </div>
                        )}
                        <details>
                          <summary className="cursor-pointer text-cyan-300/90 hover:text-cyan-200">
                            Inspect tool input &amp; output JSON
                          </summary>
                          <div className="mt-2 grid gap-2 md:grid-cols-2">
                            <pre className="overflow-x-auto rounded bg-[#040916] p-2.5 text-[11px] text-slate-300 border border-slate-800">
                              {JSON.stringify(trace.input, null, 2)}
                            </pre>
                            <pre className="max-h-48 overflow-auto rounded bg-[#040916] p-2.5 text-[11px] text-slate-300 border border-slate-800">
                              {JSON.stringify(trace.output, null, 2)}
                            </pre>
                          </div>
                        </details>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
