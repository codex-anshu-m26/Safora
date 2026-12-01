import { useState } from 'react';

const CONCERN_COLORS = {
  'HIGH CONCERN': { stroke: '#f43f5e', dot: 'bg-rose-500', label: 'High Concern' },
  CAUTION: { stroke: '#f59e0b', dot: 'bg-amber-500', label: 'Caution' },
  'LOW CONCERN': { stroke: '#14b8a6', dot: 'bg-teal-500', label: 'Low Concern' },
  INCONCLUSIVE: { stroke: '#38bdf8', dot: 'bg-sky-400', label: 'Inconclusive' },
};

export function ConcernDonutChart({
  distribution,
  total,
  activeConcern,
  onSelectConcern,
}) {
  const [hovered, setHovered] = useState(null);

  if (!total) {
    return (
      <div className="flex h-52 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#060d1f]/60 p-4 text-center text-xs text-slate-400">
        No scans match the selected filters yet.
      </div>
    );
  }

  const radius = 56;
  const circumference = 2 * Math.PI * radius;
  let cumulativeOffset = 0;

  const nonZero = distribution.filter((d) => d.count > 0);
  const hoveredItem = distribution.find((d) => d.level === hovered) || null;

  return (
    <div className="flex flex-col sm:flex-row items-center gap-6">
      <div className="relative h-40 w-40 shrink-0">
        <svg viewBox="0 0 148 148" className="h-full w-full -rotate-90" role="img" aria-label="Concern level distribution donut chart">
          <circle
            cx="74"
            cy="74"
            r={radius}
            fill="none"
            stroke="#0f1c38"
            strokeWidth="18"
          />
          {nonZero.map((seg) => {
            const dash = (seg.count / total) * circumference;
            const gap = circumference - dash;
            const offset = -cumulativeOffset;
            cumulativeOffset += dash;
            const color = CONCERN_COLORS[seg.level]?.stroke || '#38bdf8';
            const isDimmed =
              (activeConcern !== 'ALL' && activeConcern !== seg.level) ||
              (hovered && hovered !== seg.level);

            return (
              <circle
                key={seg.level}
                cx="74"
                cy="74"
                r={radius}
                fill="none"
                stroke={color}
                strokeWidth={hovered === seg.level ? 21 : 18}
                strokeDasharray={`${dash} ${gap}`}
                strokeDashoffset={offset}
                className="cursor-pointer transition-all duration-150"
                style={{ opacity: isDimmed ? 0.35 : 1 }}
                onMouseEnter={() => setHovered(seg.level)}
                onMouseLeave={() => setHovered(null)}
                onClick={() =>
                  onSelectConcern(activeConcern === seg.level ? 'ALL' : seg.level)
                }
              />
            );
          })}
        </svg>

        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-xl font-bold text-white">
            {hoveredItem ? hoveredItem.count : total}
          </span>
          <span className="text-[10px] uppercase tracking-wider text-slate-400">
            {hoveredItem ? `${hoveredItem.percentage}%` : 'Scans'}
          </span>
        </div>

        {hoveredItem && (
          <div className="pointer-events-none absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border border-slate-700 bg-[#050b18] px-2.5 py-1 text-[11px] text-slate-100 shadow-lg">
            {CONCERN_COLORS[hoveredItem.level]?.label}: {hoveredItem.count} ({hoveredItem.percentage}%)
          </div>
        )}
      </div>

      {/* Interactive Legend */}
      <div className="w-full space-y-2">
        {distribution.map((item) => {
          const meta = CONCERN_COLORS[item.level];
          const isSelected = activeConcern === item.level;
          return (
            <button
              key={item.level}
              type="button"
              onMouseEnter={() => setHovered(item.level)}
              onMouseLeave={() => setHovered(null)}
              onClick={() => onSelectConcern(isSelected ? 'ALL' : item.level)}
              className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs transition ${
                isSelected
                  ? 'border-cyan-400/60 bg-cyan-500/10 text-white'
                  : 'border-slate-800/90 bg-[#060d1f] text-slate-300 hover:border-slate-700 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2">
                <span className={`h-2.5 w-2.5 rounded-full ${meta.dot}`} />
                <span className="font-medium">{meta.label}</span>
              </span>
              <span className="font-mono text-slate-300">
                {item.count} <span className="text-slate-500">({item.percentage}%)</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SignalCategoryBarChart({ stats }) {
  const [hoveredName, setHoveredName] = useState(null);

  if (!stats || stats.length === 0) {
    return (
      <div className="flex h-52 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#060d1f]/60 p-4 text-center text-xs text-slate-400">
        No detected warning signals in the selected scan set.
      </div>
    );
  }

  const maxCount = Math.max(...stats.map((s) => s.count), 1);

  return (
    <div className="space-y-3">
      {stats.map((item) => {
        const widthPct = Math.max(8, Math.round((item.count / maxCount) * 100));
        const isHovered = hoveredName === item.name;
        return (
          <div
            key={item.name}
            onMouseEnter={() => setHoveredName(item.name)}
            onMouseLeave={() => setHoveredName(null)}
            className="relative space-y-1"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-slate-200">{item.name}</span>
              <span className="shrink-0 font-mono text-cyan-300">{item.count}</span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#060d1f] border border-slate-800/80">
              <div
                className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-blue-500 transition-all duration-200"
                style={{ width: `${widthPct}%`, opacity: hoveredName && !isHovered ? 0.55 : 1 }}
              />
            </div>
            {isHovered && (
              <div className="text-[11px] text-slate-400">
                High: {item.high} · Medium: {item.medium} · Low: {item.low}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ActivityLineChart({ points }) {
  const [hoveredIdx, setHoveredIdx] = useState(null);

  if (!points || points.length === 0) {
    return (
      <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#060d1f]/60 p-4 text-center text-xs text-slate-400">
        Run scans to view activity trends over time.
      </div>
    );
  }

  const width = 520;
  const height = 180;
  const padLeft = 34;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 32;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxY = Math.max(...points.map((p) => p.total), 1);

  const coords = points.map((p, idx) => {
    const x =
      points.length === 1
        ? padLeft + plotW / 2
        : padLeft + (idx / (points.length - 1)) * plotW;
    const y = padTop + plotH - (p.total / maxY) * plotH;
    return { ...p, x, y };
  });

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ');

  const areaPath =
    coords.length > 1
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${padTop + plotH} L ${coords[0].x.toFixed(1)} ${padTop + plotH} Z`
      : '';

  const hoveredPoint = hoveredIdx !== null ? coords[hoveredIdx] : null;

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-48 overflow-visible"
        role="img"
        aria-label="Scan activity over time line chart"
      >
        <defs>
          <linearGradient id="saforaTrendArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#22d3ee" stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Horizontal grid lines */}
        {[0, 0.5, 1].map((ratio) => {
          const y = padTop + plotH * (1 - ratio);
          const val = Math.round(maxY * ratio);
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="#162544"
                strokeDasharray="3 3"
              />
              <text
                x={padLeft - 8}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-500 text-[10px]"
              >
                {val}
              </text>
            </g>
          );
        })}

        {areaPath && <path d={areaPath} fill="url(#saforaTrendArea)" />}

        {coords.length > 1 && (
          <path
            d={linePath}
            fill="none"
            stroke="#22d3ee"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {coords.map((c, idx) => (
          <g key={c.key}>
            <circle
              cx={c.x}
              cy={c.y}
              r={hoveredIdx === idx ? 5.5 : 4}
              fill="#091227"
              stroke="#38bdf8"
              strokeWidth="2.2"
              className="cursor-pointer transition-all"
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
            />
            <text
              x={c.x}
              y={height - 10}
              textAnchor="middle"
              className="fill-slate-400 text-[10px]"
            >
              {c.label}
            </text>
          </g>
        ))}
      </svg>

      {hoveredPoint && (
        <div className="pointer-events-none absolute top-2 right-2 rounded-md border border-slate-700 bg-[#050b18] px-2.5 py-1.5 text-[11px] text-slate-200 shadow-lg">
          <span className="font-semibold text-cyan-300">{hoveredPoint.label}:</span>{' '}
          {hoveredPoint.total} scan(s) · {hoveredPoint.highConcern} high concern
        </div>
      )}
    </div>
  );
}
