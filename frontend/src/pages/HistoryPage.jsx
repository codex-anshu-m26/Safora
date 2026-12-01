import { Clock, FolderOpen, Lock, Trash2 } from 'lucide-react';
import { ConcernBadge } from '../components/ConcernBadge';

export default function HistoryPage({ history, onOpenScan, onDeleteScan, onClearHistory }) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Scan History</h1>
          <p className="text-sm text-slate-400 mt-1">
            Reopen previous safety reports saved locally in your browser.
          </p>
        </div>
        {history.length > 0 && (
          <button
            type="button"
            onClick={onClearHistory}
            className="inline-flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
          >
            <Trash2 className="h-4 w-4" />
            <span>Clear History</span>
          </button>
        )}
      </div>

      {/* Privacy & Data Minimization Note */}
      <div className="flex items-start gap-3 rounded-xl border border-cyan-500/25 bg-[#0a142b] p-4 text-xs text-slate-300">
        <Lock className="h-4 w-4 text-cyan-300 shrink-0 mt-0.5" />
        <div>
          <span className="font-semibold text-white">Privacy &amp; Data Minimization:</span> Saved
          reports are stored locally in your browser&apos;s <code className="text-cyan-300">localStorage</code>{' '}
          with truncated message previews (max 120 characters) and up to 25 recent scans. No user
          login is required and nothing is published publicly.
        </div>
      </div>

      {history.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-[#0a142b] p-10 text-center space-y-2">
          <p className="text-sm font-medium text-slate-200">Your scan history is empty.</p>
          <p className="text-xs text-slate-400">
            Completed scans from the Message Scanner appear here automatically.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {history.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-[#0a142b] p-4"
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <ConcernBadge level={item.concernLevel} />
                  <span className="text-[11px] rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">
                    {item.executionMode === 'demo' ? 'Demo Mode' : 'Live Gemini'}
                  </span>
                  {item.incompleteAssessment && (
                    <span className="text-[11px] rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-amber-200">
                      Partial / Incomplete
                    </span>
                  )}
                </div>
                <p className="text-sm text-slate-200 truncate">{item.messagePreview}</p>
                <div className="flex items-center gap-1.5 text-xs text-slate-400">
                  <Clock className="h-3.5 w-3.5" />
                  <span>{new Date(item.savedAt).toLocaleString()}</span>
                  <span className="text-slate-600">·</span>
                  <code className="text-[11px] text-slate-500">{item.id}</code>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onOpenScan(item)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>Open Report</span>
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteScan(item.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 hover:border-rose-500/40 hover:text-rose-200"
                  title="Delete scan"
                  aria-label="Delete scan"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
