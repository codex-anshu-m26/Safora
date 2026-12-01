import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeActivityTrend,
  computeConcernDistribution,
  computeKpis,
  computeMultiAgentStatus,
  computeWarningSignalStats,
  filterScans,
} from '../src/utils/analytics.js';

const NOW = new Date('2026-12-01T12:00:00Z').getTime();

const SAMPLE_HISTORY = [
  {
    id: 'scan-1',
    savedAt: '2026-12-01T11:00:00Z',
    concernLevel: 'HIGH CONCERN',
    job: {
      id: 'scan-1',
      agents: {
        detective: { status: 'completed' },
        evidence: { status: 'completed' },
        guardian: { status: 'completed' },
      },
      finalReport: {
        warningSignals: [
          { name: 'Upfront Payment Request', severity: 'high' },
          { name: 'Urgency', severity: 'medium' },
        ],
      },
    },
  },
  {
    id: 'scan-2',
    savedAt: '2026-12-01T10:00:00Z',
    concernLevel: 'LOW CONCERN',
    job: {
      id: 'scan-2',
      agents: {
        detective: { status: 'completed' },
        evidence: { status: 'completed' },
        guardian: { status: 'completed' },
      },
      finalReport: {
        warningSignals: [],
      },
    },
  },
  {
    id: 'scan-3',
    savedAt: '2026-11-20T09:00:00Z',
    concernLevel: 'INCONCLUSIVE',
    job: {
      id: 'scan-3',
      agents: {
        detective: { status: 'completed' },
        evidence: { status: 'failed' },
        guardian: { status: 'pending' },
      },
      finalReport: {
        warningSignals: [{ name: 'Urgency', severity: 'low' }],
      },
    },
  },
];

test('Empty history produces zeroed KPIs, zero distribution, and empty trends/signals', () => {
  const kpis = computeKpis([]);
  assert.deepEqual(kpis, { total: 0, high: 0, caution: 0, low: 0, inconclusive: 0 });
  const dist = computeConcernDistribution([]);
  assert.equal(dist.length, 4);
  assert.ok(dist.every((d) => d.count === 0 && d.percentage === 0));
  assert.deepEqual(computeWarningSignalStats([]), []);
  assert.deepEqual(computeActivityTrend([]), []);
});

test('Date range and concern filters slice records accurately', () => {
  const last24h = filterScans(SAMPLE_HISTORY, { dateRange: '24h', concernFilter: 'ALL' }, NOW);
  assert.equal(last24h.length, 2);

  const last30dHigh = filterScans(
    SAMPLE_HISTORY,
    { dateRange: '30d', concernFilter: 'HIGH CONCERN' },
    NOW
  );
  assert.equal(last30dHigh.length, 1);
  assert.equal(last30dHigh[0].id, 'scan-1');
});

test('KPIs, distribution, and warning signal stats match real scan records', () => {
  const kpis = computeKpis(SAMPLE_HISTORY);
  assert.deepEqual(kpis, { total: 3, high: 1, caution: 0, low: 1, inconclusive: 1 });

  const dist = computeConcernDistribution(SAMPLE_HISTORY);
  assert.equal(dist.find((d) => d.level === 'HIGH CONCERN').percentage, 33);

  const signals = computeWarningSignalStats(SAMPLE_HISTORY);
  assert.equal(signals[0].name, 'Urgency');
  assert.equal(signals[0].count, 2);
  assert.equal(signals[0].medium, 1);
  assert.equal(signals[0].low, 1);
  assert.equal(signals[1].name, 'Upfront Payment Request');
  assert.equal(signals[1].high, 1);
});

test('Activity trend groups intra-day vs multi-day scans chronologically', () => {
  const multiDay = computeActivityTrend(SAMPLE_HISTORY);
  assert.equal(multiDay.length, 2);
  assert.equal(multiDay[0].total, 1);
  assert.equal(multiDay[1].total, 2);
  assert.equal(multiDay[1].highConcern, 1);

  const sameDay = computeActivityTrend(SAMPLE_HISTORY.slice(0, 2));
  assert.equal(sameDay.length, 2);
  assert.ok(sameDay[0].label.endsWith(':00'));
});

test('Multi-agent status aggregates completed/failed/pending without double-counting activeJob', () => {
  const activeRunning = {
    id: 'scan-1', // duplicate of history scan-1 should deduplicate by id
    agents: {
      detective: { status: 'completed' },
      evidence: { status: 'completed' },
      guardian: { status: 'completed' },
    },
  };
  const status = computeMultiAgentStatus(SAMPLE_HISTORY, activeRunning);
  const detective = status.find((a) => a.key === 'detective');
  const evidence = status.find((a) => a.key === 'evidence');
  const guardian = status.find((a) => a.key === 'guardian');

  assert.equal(detective.completed, 3);
  assert.equal(evidence.completed, 2);
  assert.equal(evidence.failed, 1);
  assert.equal(guardian.completed, 2);
  assert.equal(guardian.pending, 1);
});
