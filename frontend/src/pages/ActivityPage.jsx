import { Link } from 'react-router-dom';
import { Activity, ScanSearch } from 'lucide-react';
import LiveExecutionWorkspace from '../components/LiveExecutionWorkspace';

export default function ActivityPage({ activeJob }) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Agent Activity &amp; Tool Traces</h1>
          <p className="text-sm text-slate-400 mt-1">
            Inspect orchestrator steps, agent handoffs, review rounds, and backend tool traces.
          </p>
        </div>
        <Link
          to="/scanner"
          className="inline-flex items-center gap-2 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-4 py-2 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
        >
          <ScanSearch className="h-4 w-4" />
          <span>Go to Message Scanner</span>
        </Link>
      </div>

      {!activeJob ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-[#0a142b] p-10 text-center space-y-2">
          <Activity className="h-8 w-8 text-cyan-400/60 mx-auto" />
          <p className="text-sm font-medium text-slate-200">No active or recent scan loaded.</p>
          <p className="text-xs text-slate-400">
            Run a message scan or open a report from Scan History to inspect agent activity.
          </p>
        </div>
      ) : (
        <LiveExecutionWorkspace job={activeJob} />
      )}
    </div>
  );
}
