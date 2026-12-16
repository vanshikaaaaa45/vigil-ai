/**
 * Playwright E2E Smoke Test for VIGIL-AI War Room.
 * Requires running frontend (e.g. http://localhost:5173), backend, ai-service, Postgres, Redis,
 * and ENABLE_DEMO=true on backend.
 *
 * Run: npx playwright test frontend/tests/smoke.spec.mjs
 */
import { test, expect } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173';

test('simulate outage -> appears in War Room -> approve -> completed', async ({ page }) => {
  const email = `e2e-${Date.now()}@vigil.local`;
  await page.goto(`${BASE_URL}/register`);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', 'PlaywrightTest123!');
  const nameInput = page.locator('input[name="name"]');
  if (await nameInput.count()) {
    await nameInput.fill('E2E Tester');
  }
  await page.click('button[type="submit"]');

  await page.goto(`${BASE_URL}/investigate`);
  await expect(page.getByText(/War Room|Investigate/i).first()).toBeVisible();

  const simBtn = page.getByRole('button', { name: /Simulate Outage/i });
  await simBtn.click();

  await expect(page.getByText(/awaiting_approval|Awaiting Approval/i).first()).toBeVisible({ timeout: 20000 });
  const approveBtn = page.getByRole('button', { name: /Approve/i }).first();
  await approveBtn.click();

  await expect(page.getByText(/completed|executed/i).first()).toBeVisible({ timeout: 20000 });
});
