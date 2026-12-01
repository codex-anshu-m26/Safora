import { useState } from 'react';
import { Bot, ShieldAlert, X } from 'lucide-react';
import { ConcernBadge } from '../components/ConcernBadge';
import FinalReportView from '../components/FinalReportView';
import { fetchInvestigationDetail, updateThreatStatus } from '../services/automationApi';

const RISK_BADGE = {
  critical: 'border-rose-500/50 bg-rose-500/15 text-rose-200',
  high: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
  medium: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
  low: 'border-teal-500/40 bg-teal-500/10 text-teal-200',
};

const THREAT_STATUSES = ['open', 'monitoring', 'mitigated', 'dismissed', 'quarantined', 'escalated'];

export default function ThreatsInvestigationsPage({ mode = 'threats', automationState, onRefresh }) {
  const [riskFilter, setRiskFilter] = useState('all');
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actionError, setActionError] = useState('');

  const investigations = (automationState?.investigations || []).filter(
    (inv) => riskFilter === 'all' || inv.riskClassification === riskFilter
  );

  async function handleInspect(id) {
    setLoadingDetail(true);
    setActionError('');
    try {
      const detail = await fetchInvestigationDetail(id);
      setSelectedDetail(detail);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setLoadingDetail(false);
    }
  }

  async function handleThreatStatusChange(id, threatStatus) {
    setActionError('');
    try {
      await updateThreatStatus(id, threatStatus);
      await onRefresh?.();
      if (selectedDetail?.investigation?.id === id) {
        setSelectedDetail((prev) => ({
          ...prev,
          investigation: { ...prev.investigation, threatStatus },
        }));
      }
    } catch (err) {
      setActionError(err.message);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
            {mode === 'threats' ? (
              <ShieldAlert className="h-6 w-6 text-rose-300" />
            ) : (
              <Bot className="h-6 w-6 text-cyan-300" />
            )}
            <span>{mode === 'threats' ? 'Threat Intelligence' : 'AI Investigations'}</span>
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            {mode === 'threats'
              ? 'Deterministic risk classifications, evidence quality, and threat lifecycle statuses.'
              : 'Completed Detective, Evidence, and Guardian investigations with policy evaluations.'}
          </p>
        </div>

        <select
          value={riskFilter}
          onChange={(e) => setRiskFilter(e.target.value)}
          className="rounded-lg border border-slate-700 bg-[#091227] px-3 py-1.5 text-xs text-slate-200"
        >
          <option value="all">All Risk Tiers</option>
          <option value="critical">Critical</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>
      </div>

      {actionError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {actionError}
        </div>
      )}

      {investigations.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-[#091227] p-10 text-center text-xs text-slate-400">
          No automated investigations recorded yet. Ingest an event in Live Monitoring to run
          Detective, Evidence, and Guardian.
        </div>
      ) : (
        <div className="space-y-3">
          {investigations.map((inv) => (
            <div
              key={inv.id}
              className="rounded-xl border border-slate-800 bg-[#091227] p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4"
            >
              <div className="space-y-1.5 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ConcernBadge level={inv.concernLevel} />
                  <span
                    className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      RISK_BADGE[inv.riskClassification] || RISK_BADGE.low
                    }`}
                  >
                    Risk: {inv.riskClassification}
                  </span>
                  <span className="text-[11px] text-slate-400">
                    Evidence: <strong className="text-slate-200">{inv.evidenceQuality}</strong> ·
                    Confidence: <strong className="text-cyan-300">{inv.confidenceScore}%</strong> ·
                    FP Risk: <strong className="text-slate-200">{inv.falsePositiveProbability}</strong>
                  </span>
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">{inv.summary}</p>
                <div className="text-[11px] text-slate-500">
                  Source: {inv.sourceType} · {new Date(inv.createdAt).toLocaleString()}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <select
                  aria-label="Threat status"
                  value={inv.threatStatus}
                  onChange={(e) => handleThreatStatusChange(inv.id, e.target.value)}
                  className="rounded-md border border-slate-700 bg-[#060d1f] px-2.5 py-1.5 text-xs text-slate-200 capitalize"
                >
                  {THREAT_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={loadingDetail}
                  onClick={() => handleInspect(inv.id)}
                  className="rounded-md border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
                >
                  Inspect Report
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {selectedDetail && (
        <div className="rounded-xl border border-cyan-500/30 bg-[#071024] p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div className="text-sm font-semibold text-white">
              Investigation &amp; Policy Decision ({selectedDetail.investigation.id.slice(0, 8)})
            </div>
            <button
              type="button"
              onClick={() => setSelectedDetail(null)}
              className="rounded p-1 text-slate-400 hover:text-white"
              aria-label="Close report detail"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {selectedDetail.policyDecision && (
            <div className="rounded-lg border border-slate-800 bg-[#091227] p-3.5 text-xs space-y-1.5">
              <div className="font-semibold text-cyan-300">
                Deterministic Policy Decision: {selectedDetail.policyDecision.decision} (Requires
                Approval: {selectedDetail.policyDecision.requiresApproval ? 'Yes' : 'No'})
              </div>
              <div className="text-slate-400">
                Evaluated Rules: {selectedDetail.policyDecision.evaluatedRules.join(' · ')}
              </div>
            </div>
          )}

          {selectedDetail.investigation.job?.finalReport && (
            <FinalReportView
              report={selectedDetail.investigation.job.finalReport}
              job={selectedDetail.investigation.job}
            />
          )}
        </div>
      )}
    </div>
  );
}
