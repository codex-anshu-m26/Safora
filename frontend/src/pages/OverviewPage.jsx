import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  Filter,
  HelpCircle,
  Layers,
  Lock,
  RotateCcw,
  ScanSearch,
  SearchCheck,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { ConcernBadge, StepStatusBadge } from '../components/ConcernBadge';
import {
  ActivityLineChart,
  ConcernDonutChart,
  SignalCategoryBarChart,
} from '../components/OverviewCharts';
import {
  computeActivityTrend,
  computeConcernDistribution,
  computeKpis,
  computeMultiAgentStatus,
  computeWarningSignalStats,
  filterScans,
} from '../utils/analytics';

const DATE_FILTERS = [
  { id: 'all', label: 'All Time' },
  { id: '24h', label: 'Last 24h' },
  { id: '7d', label: 'Last 7d' },
  { id: '30d', label: 'Last 30d' },
];

const CONCERN_FILTERS = [
  { id: 'ALL', label: 'All Levels' },
  { id: 'HIGH CONCERN', label: 'High Concern' },
  { id: 'CAUTION', label: 'Caution' },
  { id: 'LOW CONCERN', label: 'Low Concern' },
  { id: 'INCONCLUSIVE', label: 'Inconclusive' },
];

const AGENT_ICONS = {
  detective: SearchCheck,
  evidence: Bot,
  guardian: ShieldCheck,
};

const PROJECT_MILESTONES = [
  {
    group: 'AI & Analysis Core',
    items: [
      { label: 'Three-agent sequential orchestrator (Detective → Evidence → Guardian)', done: true },
      { label: 'Live Gemini structured JSON integration + deterministic fallback mode', done: true },
      { label: 'Deterministic signal analyzer & curated safety knowledge base tools', done: true },
      { label: 'Circuit breaker, bounded retries & per-workspace Gemini RPM controls', done: true },
    ],
  },
  {
    group: 'Security & Isolation',
    items: [
      { label: 'UUID v4 scan IDs + SHA-256 hashed bearer & device access tokens', done: true },
      { label: 'Header-based SSE streaming (Authorization Bearer, no URL tokens)', done: true },
      { label: 'Zod v4 validation, Helmet headers, CORS allowlist, SSRF guard & rate limits', done: true },
      { label: 'PII redaction on synced scans, events & interactive scan previews', done: true },
    ],
  },
  {
    group: 'Persistence & Runtime',
    items: [
      { label: 'Dual SQLite + Neon PostgreSQL storage with migrations 001–003', done: true },
      { label: 'Persistent paired device tokens, synced scans & interactive scan state', done: true },
      { label: 'Worker SKIP LOCKED claiming, lease recovery & distributed scheduler locks', done: true },
      { label: 'Production Vite SPA build & automated backend/Playwright verification', done: true },
    ],
  },
];

export default function OverviewPage({ history, activeJob, health, onOpenHistoryItem }) {
  const [dateRange, setDateRange] = useState('all');
  const [concernFilter, setConcernFilter] = useState('ALL');

  const dateScopedScans = useMemo(
    () => filterScans(history, { dateRange, concernFilter: 'ALL' }),
    [history, dateRange]
  );

  const filteredScans = useMemo(
    () => filterScans(history, { dateRange, concernFilter }),
    [history, dateRange, concernFilter]
  );

  const kpis = useMemo(() => computeKpis(dateScopedScans), [dateScopedScans]);
  const distribution = useMemo(
    () => computeConcernDistribution(dateScopedScans),
    [dateScopedScans]
  );
  const signalStats = useMemo(
    () => computeWarningSignalStats(filteredScans, 6),
    [filteredScans]
  );
  const activityTrend = useMemo(
    () => computeActivityTrend(filteredScans),
    [filteredScans]
  );
  const agentStatuses = useMemo(
    () => computeMultiAgentStatus(history, activeJob),
    [history, activeJob]
  );

  const recentScans = filteredScans.slice(0, 5);
  const hasActiveFilter = dateRange !== 'all' || concernFilter !== 'ALL';

  const kpiCards = [
    {
      id: 'ALL',
      label: 'Total Scans',
      value: kpis.total,
      icon: Layers,
      accent: 'text-cyan-300',
      sub: dateRange === 'all' ? 'All local records' : `In selected window`,
    },
    {
      id: 'HIGH CONCERN',
      label: 'High-Concern Scans',
      value: kpis.high,
      icon: ShieldAlert,
      accent: 'text-rose-300',
      sub: kpis.caution > 0 ? `+ ${kpis.caution} caution` : 'Requires verification',
    },
    {
      id: 'LOW CONCERN',
      label: 'Low-Concern Scans',
      value: kpis.low,
      icon: CheckCircle2,
      accent: 'text-teal-300',
      sub: 'No high-risk signals',
    },
    {
      id: 'INCONCLUSIVE',
      label: 'Inconclusive Scans',
      value: kpis.inconclusive,
      icon: HelpCircle,
      accent: 'text-sky-300',
      sub: 'Insufficient context',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header + Primary Action + Filters */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 sm:p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-cyan-400">
              <span>SAFORA Security Overview</span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-400">Stay aware. Stay safe.</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-white">
              Multi-Agent Trust &amp; Safety Analytics
            </h1>
            <p className="text-xs text-slate-400">
              Live metrics calculated strictly from locally saved scans and active orchestrator runs.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              to="/scanner"
              className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-500 to-blue-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:from-cyan-400 hover:to-blue-400 transition"
            >
              <ScanSearch className="h-4 w-4" />
              <span>Scan a Message</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
            <Link
              to="/activity"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#060d1f] px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-cyan-500/40 hover:text-white transition"
            >
              <Activity className="h-3.5 w-3.5 text-cyan-400" />
              <span>Agent Activity</span>
            </Link>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="mt-5 pt-4 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-400 mr-1">
              <Filter className="h-3.5 w-3.5 text-cyan-400" />
              Date:
            </span>
            {DATE_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setDateRange(f.id)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                  dateRange === f.id
                    ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-200'
                    : 'border-slate-800 bg-[#060d1f] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="overview-concern-filter" className="text-xs text-slate-400">
              Concern:
            </label>
            <select
              id="overview-concern-filter"
              value={concernFilter}
              onChange={(e) => setConcernFilter(e.target.value)}
              className="rounded-md border border-slate-700 bg-[#060d1f] px-2.5 py-1 text-xs text-slate-200 focus:border-cyan-400 focus:outline-none"
            >
              {CONCERN_FILTERS.map((cf) => (
                <option key={cf.id} value={cf.id}>
                  {cf.label}
                </option>
              ))}
            </select>

            {hasActiveFilter && (
              <button
                type="button"
                onClick={() => {
                  setDateRange('all');
                  setConcernFilter('ALL');
                }}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:border-cyan-500/40 hover:text-white"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 1. KPI Cards (Clickable to filter) */}
      <section aria-label="Scan KPI Summary" className="grid gap-4 grid-cols-2 lg:grid-cols-4">
        {kpiCards.map((card) => {
          const Icon = card.icon;
          const isSelected =
            card.id === 'ALL' ? concernFilter === 'ALL' : concernFilter === card.id;

          return (
            <button
              key={card.id}
              type="button"
              onClick={() =>
                setConcernFilter((prev) =>
                  card.id === 'ALL' ? 'ALL' : prev === card.id ? 'ALL' : card.id
                )
              }
              className={`text-left rounded-xl border p-4 transition ${
                isSelected
                  ? 'border-cyan-400/60 bg-[#0c1a38]'
                  : 'border-slate-800 bg-[#091227] hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-400">{card.label}</span>
                <Icon className={`h-4 w-4 ${card.accent}`} />
              </div>
              <div className="mt-2 text-2xl font-bold tracking-tight text-white">{card.value}</div>
              <div className="mt-1 text-[11px] text-slate-500">{card.sub}</div>
            </button>
          );
        })}
      </section>

      {/* 2. Scan Analytics: Donut + Warning Signal Categories */}
      <section className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">Concern-Level Distribution</h2>
              <p className="text-[11px] text-slate-400">
                Click a slice or legend item to filter dashboard views
              </p>
            </div>
            <span className="text-xs font-mono text-cyan-300">{dateScopedScans.length} total</span>
          </div>

          <ConcernDonutChart
            distribution={distribution}
            total={dateScopedScans.length}
            activeConcern={concernFilter}
            onSelectConcern={setConcernFilter}
          />
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">Detected Warning Signals</h2>
              <p className="text-[11px] text-slate-400">
                Frequency across filtered scans (hover bars for severity split)
              </p>
            </div>
            <span className="text-xs text-slate-400">Top {signalStats.length || 0}</span>
          </div>

          <SignalCategoryBarChart stats={signalStats} />
        </div>
      </section>

      {/* 3. Activity Trends + Recent Scan Activity */}
      <section className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">Scan Activity Over Time</h2>
              <p className="text-[11px] text-slate-400">
                Chronological scan volume from stored local history
              </p>
            </div>
            <span className="text-xs font-mono text-slate-400">
              {filteredScans.length} scan(s)
            </span>
          </div>

          <ActivityLineChart points={activityTrend} />
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Recent Scan Activity</h2>
            <Link to="/history" className="text-xs text-cyan-300 hover:text-cyan-200">
              All history →
            </Link>
          </div>

          {recentScans.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-800 bg-[#060d1f] p-5 text-center space-y-2">
              <p className="text-xs text-slate-300">No matching scans found.</p>
              <Link
                to="/scanner"
                className="inline-block text-xs font-medium text-cyan-300 hover:text-cyan-200"
              >
                Run a scan in Message Scanner →
              </Link>
            </div>
          ) : (
            <div className="space-y-2">
              {recentScans.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onOpenHistoryItem(item)}
                  className="w-full text-left rounded-lg border border-slate-800/90 bg-[#060d1f] p-3 hover:border-cyan-500/40 transition space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <ConcernBadge level={item.concernLevel} />
                    <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                      <Clock className="h-3 w-3" />
                      {new Date(item.savedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <p className="truncate text-xs text-slate-200">{item.messagePreview}</p>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. Multi-Agent Status (Actual Execution Counts) */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-white">Multi-Agent Execution Status</h2>
            <p className="text-[11px] text-slate-400">
              Real execution counts across recorded scans and active run (no estimated scores)
            </p>
          </div>
          <div className="text-xs text-slate-400">
            Engine:{' '}
            <span className={health?.geminiConfigured ? 'text-cyan-300 font-medium' : 'text-amber-300 font-medium'}>
              {health
                ? health.geminiConfigured
                  ? `Live Gemini (${health.geminiModel})`
                  : 'Demo Mode Available'
                : 'Checking backend...'}
            </span>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          {agentStatuses.map((agent) => {
            const Icon = AGENT_ICONS[agent.key] || Bot;
            return (
              <div
                key={agent.key}
                className="rounded-lg border border-slate-800 bg-[#060d1f] p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className="rounded-md border border-cyan-500/30 bg-cyan-500/10 p-2 text-cyan-300">
                      <Icon className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">{agent.label}</div>
                      <div className="text-[11px] text-slate-400">{agent.role}</div>
                    </div>
                  </div>
                  <StepStatusBadge
                    status={agent.currentStatus === 'idle' ? 'pending' : agent.currentStatus}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800/80 text-center">
                  <div>
                    <div className="text-sm font-bold text-teal-300">{agent.completed}</div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-500">
                      Completed
                    </div>
                  </div>
                  <div>
                    <div className="text-sm font-bold text-rose-300">{agent.failed}</div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-500">
                      Failed
                    </div>
                  </div>
                  <div>
                    <div className="text-sm font-bold text-cyan-300">{agent.pending}</div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-500">
                      Pending
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 5. Project Progress (Explicitly separated from live scan analytics) */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-white">
              Project &amp; Engineering Progress
            </h2>
          </div>
          <span className="rounded border border-slate-700 bg-[#060d1f] px-2.5 py-0.5 text-[11px] text-slate-400">
            Platform Architecture Summary (Separate from Live Scan Data)
          </span>
        </div>

        <div className="grid gap-4 lg:grid-cols-3">
          {PROJECT_MILESTONES.map((col) => (
            <div
              key={col.group}
              className="rounded-lg border border-slate-800 bg-[#060d1f] p-4 space-y-3"
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
                {col.group}
              </div>
              <ul className="space-y-2 text-xs">
                {col.items.map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    {item.done ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-teal-400 mt-0.5" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400 mt-0.5" />
                    )}
                    <span className={item.done ? 'text-slate-200' : 'text-slate-400'}>
                      {item.label}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
