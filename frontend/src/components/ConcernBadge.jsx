import { AlertTriangle, CheckCircle2, HelpCircle, ShieldAlert } from 'lucide-react';

const CONCERN_STYLES = {
  'HIGH CONCERN': {
    classes: 'border-rose-500/40 bg-rose-500/12 text-rose-200',
    icon: ShieldAlert,
  },
  CAUTION: {
    classes: 'border-amber-500/40 bg-amber-500/12 text-amber-200',
    icon: AlertTriangle,
  },
  'LOW CONCERN': {
    classes: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-200',
    icon: CheckCircle2,
  },
  INCONCLUSIVE: {
    classes: 'border-cyan-500/40 bg-cyan-500/12 text-cyan-200',
    icon: HelpCircle,
  },
};

export function ConcernBadge({ level, size = 'md' }) {
  const config = CONCERN_STYLES[level] || CONCERN_STYLES.INCONCLUSIVE;
  const Icon = config.icon;
  const sizeClass =
    size === 'lg' ? 'px-3.5 py-1.5 text-sm font-semibold' : 'px-2.5 py-1 text-xs font-medium';

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border ${config.classes} ${sizeClass}`}
    >
      <Icon className={size === 'lg' ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
      <span>{level || 'INCONCLUSIVE'}</span>
    </span>
  );
}

const STEP_STATUS_STYLES = {
  pending: 'border-slate-700/70 bg-slate-800/60 text-slate-300',
  running: 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200',
  completed: 'border-teal-500/40 bg-teal-500/12 text-teal-200',
  failed: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
};

export function StepStatusBadge({ status }) {
  const cls = STEP_STATUS_STYLES[status] || STEP_STATUS_STYLES.pending;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium capitalize ${cls}`}>
      {status === 'running' && (
        <span className="h-1.5 w-1.5 rounded-full bg-cyan-300 animate-pulse" />
      )}
      {status}
    </span>
  );
}
