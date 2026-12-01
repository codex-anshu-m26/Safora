import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApiUrl, normalizeApiBase, startAnalysis, fetchHealth } from '../src/services/api.js';

test('normalizeApiBase handles bare origin, /api suffix, and trailing slashes cleanly', () => {
  assert.equal(
    normalizeApiBase('https://safora-backend-rrzt.onrender.com'),
    'https://safora-backend-rrzt.onrender.com'
  );
  assert.equal(
    normalizeApiBase('https://safora-backend-rrzt.onrender.com/'),
    'https://safora-backend-rrzt.onrender.com'
  );
  assert.equal(
    normalizeApiBase('https://safora-backend-rrzt.onrender.com/api'),
    'https://safora-backend-rrzt.onrender.com'
  );
  assert.equal(
    normalizeApiBase('https://safora-backend-rrzt.onrender.com/api/'),
    'https://safora-backend-rrzt.onrender.com'
  );
  assert.equal(
    normalizeApiBase('https://safora-backend-rrzt.onrender.com/API///'),
    'https://safora-backend-rrzt.onrender.com'
  );
  assert.equal(normalizeApiBase(''), 'http://localhost:3001');
});

test('buildApiUrl produces single /api/... paths across all VITE_API_BASE_URL variants', () => {
  const baseVariants = [
    'https://safora-backend-rrzt.onrender.com',
    'https://safora-backend-rrzt.onrender.com/api',
    'https://safora-backend-rrzt.onrender.com/api/',
  ];
  const endpoints = [
    '/api/health',
    '/api/analyze',
    '/api/analyze/job-123',
    '/api/analyze/job-123/stream',
    '/api/automation/overview',
    '/api/devices/pair',
  ];

  for (const base of baseVariants) {
    for (const endpoint of endpoints) {
      const fullUrl = buildApiUrl(endpoint, base);
      assert.equal(fullUrl, `https://safora-backend-rrzt.onrender.com${endpoint}`);
      assert.equal(fullUrl.includes('/api/api/'), false);
    }
  }
});

test('api client requests never hit /api/api/ endpoints', async () => {
  const prevFetch = globalThis.fetch;
  const calledUrls = [];
  globalThis.fetch = async (url) => {
    calledUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', jobId: 'job-1', accessToken: 'tok', job: {} }),
    };
  };

  try {
    await fetchHealth();
    await startAnalysis({ message: 'Test suspicious message', demoMode: true });
    assert.equal(calledUrls.length, 2);
    assert.ok(calledUrls[0].endsWith('/api/health'));
    assert.ok(calledUrls[1].endsWith('/api/analyze'));
    assert.ok(calledUrls.every((u) => !u.includes('/api/api/')));
  } finally {
    globalThis.fetch = prevFetch;
  }
});
