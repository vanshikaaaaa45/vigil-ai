/**
 * Playwright E2E Smoke Tests for VIGIL-AI War Room.
 * Requires running frontend (http://localhost:5173), backend, ai-service, Postgres, Redis,
 * and ENABLE_DEMO=true on backend.
 */
import { test, expect } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173';

async function signupAndOpenWarRoom(page) {
  const email = `e2e-${Date.now()}-${Math.floor(Math.random() * 1000)}@vigil.local`;
  await page.goto(`${BASE_URL}/signup`);
  await page.fill('input[placeholder="Your Name"]', 'E2E Tester');
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', 'PlaywrightTest123!');
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => !url.pathname.includes('/signup'), { timeout: 15000 });

  await page.goto(`${BASE_URL}/investigate`);
  await expect(page.getByText(/AI SRE War Room/i).first()).toBeVisible({ timeout: 15000 });
}

test('simulate outage -> appears in War Room -> approve -> resolved', async ({ page }) => {
  await signupAndOpenWarRoom(page);

  await page.getByRole('button', { name: /Simulate Outage/i }).click();
  await expect(page.getByText(/AWAITING APPROVAL/i).first()).toBeVisible({ timeout: 25000 });

  await page.getByRole('button', { name: /Approve/i }).first().click();
  await expect(page.getByText(/RESOLVED/i).first()).toBeVisible({ timeout: 25000 });
});

test('simulate outage -> reject -> status becomes rejected', async ({ page }) => {
  await signupAndOpenWarRoom(page);

  await page.getByRole('button', { name: /Simulate Outage/i }).click();
  await expect(page.getByText(/AWAITING APPROVAL/i).first()).toBeVisible({ timeout: 25000 });

  await page.getByRole('button', { name: /Reject/i }).first().click();
  await expect(page.getByText(/REJECTED/i).first()).toBeVisible({ timeout: 25000 });
});
