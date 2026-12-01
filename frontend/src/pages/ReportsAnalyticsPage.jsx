import { useMemo, useState } from 'react';
import { BarChart3, FileText } from 'lucide-react';
import { ConcernBadge } from '../components/ConcernBadge';
import FinalReportView from '../components/FinalReportView';
import {
  ActivityLineChart,
  ConcernDonutChart,
  SignalCategoryBarChart,
} from '../components/OverviewCharts';
import { fetchInvestigationDetail } from '../services/automationApi';
import {
  computeActivityTrend,
  computeConcernDistribution,
  computeWarningSignalStats,
} from '../utils/analytics';

export default function ReportsAnalyticsPage({
  mode = 'reports',
  automationState,
  history,
}) {
  const [concernFilter, setConcernFilter] = useState('ALL');
  const [openedReport, setOpenedReport] = useState(null);

  // Merge real backend investigations + local browser scan history cleanly without duplicates
  const combinedRecords = useMemo(() => {
    const map = new Map();
    for (const inv of automationState?.investigations || []) {
      map.set(inv.scanId || inv.id, {
        id: inv.id,
        savedAt: inv.completedAt || inv.createdAt,
        concernLevel: inv.concernLevel,
        sourceType: inv.sourceType,
        summary: inv.summary,
        isBackendInvestigation: true,
        job: {
          id: inv.scanId || inv.id,
          finalReport: { warningSignals: inv.findings || [] },
        },
      });
    }
    for (const h of history || []) {
      if (!map.has(h.id)) {
        map.set(h.id, {
          id: h.id,
          savedAt: h.savedAt,
          concernLevel: h.concernLevel,
          sourceType: h.job?.source || 'web',
          summary: h.job?.finalReport?.messageSummary || h.messagePreview,
          isBackendInvestigation: false,
          job: h.job,
        });
      }
    }
    return [...map.values()].sort(
      (a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime()
    );
  }, [automationState, history]);

  const filtered =
    concernFilter === 'ALL'
      ? combinedRecords
      : combinedRecords.filter((r) => r.concernLevel === concernFilter);

  const distribution = useMemo(
    () => computeConcernDistribution(combinedRecords),
    [combinedRecords]
  );
  const signalStats = useMemo(() => computeWarningSignalStats(filtered, 8), [filtered]);
  const trend = useMemo(() => computeActivityTrend(filtered), [filtered]);

  async function handleOpenReport(item) {
    if (item.isBackendInvestigation) {
      const detail = await fetchInvestigationDetail(item.id);
      if (detail?.investigation?.job?.finalReport) {
        setOpenedReport({
          report: detail.investigation.job.finalReport,
          job: detail.investigation.job,
        });
      }
    } else if (item.job?.finalReport) {
      setOpenedReport({ report: item.job.finalReport, job: item.job });
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
          {mode === 'analytics' ? (
            <BarChart3 className="h-6 w-6 text-cyan-300" />
          ) : (
            <FileText className="h-6 w-6 text-cyan-300" />
          )}
          <span>{mode === 'analytics' ? 'Platform Analytics' : 'Safety Reports'}</span>
        </h1>
        <p className="text-xs text-slate-400 mt-1">
          Real aggregated analytics and auditable investigation reports across web and automated
          channels.
        </p>
      </div>

      {/* Charts */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white">Concern Distribution</h2>
          <ConcernDonutChart
            distribution={distribution}
            total={combinedRecords.length}
            activeConcern={concernFilter}
            onSelectConcern={setConcernFilter}
          />
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white">Top Threat Signal Categories</h2>
          <SignalCategoryBarChart stats={signalStats} />
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
        <h2 className="text-sm font-semibold text-white">Scan &amp; Investigation Volume</h2>
        <ActivityLineChart points={trend} />
      </div>

      {/* Report List */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
        <h2 className="text-sm font-semibold text-white">
          Generated Reports ({filtered.length})
        </h2>
        {filtered.length === 0 ? (
          <p className="text-xs text-slate-400">No reports recorded yet.</p>
        ) : (
          <div className="space-y-2">
            {filtered.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#060d1f] p-3 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <ConcernBadge level={item.concernLevel} />
                    <span className="text-[11px] text-slate-400 uppercase">{item.sourceType}</span>
                  </div>
                  <p className="truncate text-slate-200">{item.summary}</p>
                </div>
                <button
                  type="button"
                  onClick={() => handleOpenReport(item)}
                  className="rounded border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
                >
                  View Report
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {openedReport && (
        <FinalReportView report={openedReport.report} job={openedReport.job} />
      )}
    </div>
  );
}
