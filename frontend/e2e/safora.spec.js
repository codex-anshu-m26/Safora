import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const SCREENSHOT_DIR = process.env.PLAYWRIGHT_ARTIFACT_DIR || '';

async function saveShot(page, testInfo, label) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const filePath = path.join(SCREENSHOT_DIR, `pw-${testInfo.project.name}-${label}.png`);
  await page.screenshot({ path: filePath, fullPage: true });
}

test.describe('SAFORA E2E Verification Suite', () => {
  test('Navigation across all core routes renders cleanly with responsive layout and zero console errors', async ({
    page,
  }, testInfo) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('test-email')) {
        errors.push(`http-${res.status()}: ${res.url()}`);
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const loc = msg.location()?.url ? ` (${msg.location().url})` : '';
        errors.push(`console.error: ${msg.text()}${loc}`);
      }
    });

    const routes = [
      { path: '/', heading: /Overview|SAFORA|Safety/i },
      { path: '/scanner', heading: /Message Scanner/i },
      { path: '/monitoring', heading: /Monitoring|Background Job Queue/i },
      { path: '/threats', heading: /Threat|Investigation/i },
      { path: '/actions', heading: /Automated Actions/i },
      { path: '/reports', heading: /Safety Reports/i },
      { path: '/analytics', heading: /Platform Analytics/i },
      { path: '/integrations', heading: /Integrations|Connected/i },
      { path: '/automation', heading: /Continuous Monitoring Control Center|Notification Delivery Status/i },
      { path: '/settings', heading: /Settings|Workspace|Retention/i },
      { path: '/history', heading: /Scan History/i },
    ];

    // Confirm backend health badge reaches Connected before sweeping pages
    await page.goto('/scanner', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Connected/i, { timeout: 15_000 });

    for (const r of routes) {
      await page.goto(r.path, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('body')).toContainText(r.heading, { timeout: 15_000 });

      const overflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflowPx, `Horizontal overflow on ${r.path} (${testInfo.project.name})`).toBeLessThanOrEqual(4);
    }

    await page.goto('/scanner', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#safora-message-input')).toBeVisible();
    await saveShot(page, testInfo, 'scanner-overview');
    expect(errors, 'Unexpected browser runtime errors').toEqual([]);
  });

  test('Scanner validation, visibly labeled Demo Mode analysis, Report view, and History persistence', async ({
    page,
  }, testInfo) => {
    await page.goto('/scanner', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Connected/i, { timeout: 15_000 });

    // Validation: clear input & check short-message validation
    await page.getByRole('button', { name: /Clear Input/i }).click();
    await expect(page.locator('#safora-message-input')).toHaveValue('');
    await page.locator('#safora-message-input').fill('hi');
    await page.getByRole('button', { name: /Analyze Message/i }).click();
    await expect(page.locator('body')).toContainText(/at least 5 characters/i);

    // Enable Visibly Labeled Demo Mode & pick suspicious sample
    const demoCheckbox = page.locator('label', { hasText: 'Visibly Labeled Demo Mode' }).locator('input');
    if (!(await demoCheckbox.isChecked())) {
      await demoCheckbox.check();
    }

    const sampleBtn = page.getByRole('button', { name: /Suspicious Job Offer/i }).first();
    if (await sampleBtn.count()) {
      await sampleBtn.click();
    } else {
      await page
        .locator('#safora-message-input')
        .fill('URGENT: Congrats! You are hired immediately. Send $150 onboarding deposit and SSN via Telegram.');
    }

    await page.getByRole('button', { name: /Analyze Message/i }).click();

    // Assert actual FinalReportView sections render (not static header text)
    await expect(page.locator('body')).toContainText(/Key Warning Signs/i, { timeout: 25_000 });
    await expect(page.locator('body')).toContainText(/Recommended Actions/i, { timeout: 25_000 });
    await saveShot(page, testInfo, 'scanner-demo-result');

    // History persists completed scan across reload
    await page.goto('/history', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/HIGH CONCERN|CAUTION|INCONCLUSIVE|LOW CONCERN/i, {
      timeout: 15_000,
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/HIGH CONCERN|CAUTION|INCONCLUSIVE|LOW CONCERN/i);

    // Analytics renders with merged scan record
    await page.goto('/analytics', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Platform Analytics/i);
    await saveShot(page, testInfo, 'analytics');
  });

  test('Monitoring event ingestion, Automation test-email validation, and Auth isolation', async ({
    page,
    request,
  }, testInfo) => {
    const apiBase = process.env.PLAYWRIGHT_API_URL || 'http://127.0.0.1:3001';

    // Protected route rejects unauthenticated access
    const unauthRes = await request.get(`${apiBase}/api/automation/overview`);
    expect(unauthRes.status()).toBe(401);

    // Worker health exposes role, databaseDriver, schedulerLocks
    const workerRes = await request.get(`${apiBase}/api/worker/health`);
    expect(workerRes.ok()).toBeTruthy();
    const workerBody = await workerRes.json();
    expect(workerBody).toHaveProperty('databaseDriver');
    expect(workerBody).toHaveProperty('role');

    // Wait for workspace session initialization before monitoring submit
    await page.goto('/monitoring', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Connected/i, { timeout: 15_000 });

    const demoBox = page.locator('input[type="checkbox"]').first();
    if ((await demoBox.isEnabled()) && !(await demoBox.isChecked())) {
      await demoBox.check();
    }

    const textarea = page.locator('textarea').first();
    await textarea.fill('URGENT SECURITY NOTICE: Click https://example.org/reset-pin to avoid suspension.');
    await page.getByRole('button', { name: /Ingest & Queue Investigation/i }).click();
    await expect(page.locator('body')).toContainText(/queued|ingested|duplicate|investigation/i, {
      timeout: 15_000,
    });

    // Automation Control Center: Send Test Email handles unconfigured safely
    await page.goto('/automation', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Notification Delivery Status/i, { timeout: 15_000 });
    await expect(page.locator('body')).toContainText(/Email Provider:/i);
    await page.getByRole('button', { name: /Send Test Email/i }).click();
    await expect(page.locator('body')).toContainText(
      /Email provider is not configured|Test email sent via/i,
      { timeout: 10_000 }
    );
    await saveShot(page, testInfo, 'automation-control');

    // Settings page renders workspace & retention controls
    await page.goto('/settings', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Retention/i);
  });

  test('Live Vercel production deployment check (when PLAYWRIGHT_LIVE_URL is provided)', async ({
    page,
    request,
  }, testInfo) => {
    const liveUrl = process.env.PLAYWRIGHT_LIVE_URL;
    test.skip(!liveUrl, 'PLAYWRIGHT_LIVE_URL not set');

    const badRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/api/')) {
        badRequests.push(req.url());
      }
    });

    // Wake Render backend first so live Scanner call succeeds even after cold sleep
    const liveBackend = process.env.PLAYWRIGHT_LIVE_API || 'https://safora-backend-rrzt.onrender.com';
    const healthResp = await request.get(`${liveBackend}/api/health`, { timeout: 35_000 });
    expect(healthResp.ok()).toBeTruthy();

    await page.goto(`${liveUrl}/scanner`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toContainText(/Message Scanner/i, { timeout: 20_000 });
    await expect(page.locator('body')).toContainText(/Connected/i, { timeout: 20_000 });

    const liveDemo = page.locator('label', { hasText: 'Visibly Labeled Demo Mode' }).locator('input');
    if (!(await liveDemo.isChecked())) {
      await liveDemo.check();
    }
    await page.getByRole('button', { name: /Analyze Message/i }).click();
    await expect(page.locator('body')).toContainText(/Key Warning Signs/i, { timeout: 35_000 });
    await expect(page.locator('body')).not.toContainText(/Request failed: 404/i);
    await saveShot(page, testInfo, 'live-vercel-scanner');

    expect(badRequests, 'No double /api/api/ URL requests allowed on live site').toEqual([]);
  });
});
