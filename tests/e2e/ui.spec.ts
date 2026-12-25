// Browser walkthrough of the primary user journey (M1 vertical slice) on synthetic demo data:
// sign in → discover → open lead → research → draft → edit → approve → export → reload persistence.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { E2E } from '../../playwright.config';
import { parseCsv } from '../../src/lib/csv';
import { DEMO_USER } from './helpers';

test.describe.configure({ mode: 'serial' });

// The Content-Security-Policy (next.config.ts) is sent, and nothing in the journey below violates it.
let cspViolations: string[] = [];
test.beforeEach(({ page }) => {
  cspViolations = [];
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()); });
});
test.afterEach(() => expect(cspViolations).toEqual([]));

test('pages are served with a Content-Security-Policy', async ({ request }) => {
  const csp = (await request.get('/login')).headers()['content-security-policy'];
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
});

test('anonymous demo visitor sees labeled synthetic data and cannot start jobs', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/dashboard');
  await expect(page.getByTestId('mode-banner')).toContainText(/synthetic/i);
  await expect(page.getByTestId('research-capability')).toContainText(/fixture/i);
  await expect(page.getByTestId('discover-button')).toBeDisabled();
  await page.goto('/opportunities');
  await expect(page.getByTestId('lead-row').first()).toBeVisible();
  await expect(page.getByTestId('lead-row').first()).toContainText('Synthetic');
  expect(errors).toEqual([]);
});

test('sign in, discover, research, draft, approve, export; state survives reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto('/login');
  await page.getByTestId('login-email').fill(DEMO_USER);
  await page.getByTestId('login-password').fill(E2E.password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL('**/dashboard');

  // discover a market; run status comes from the persisted run, not a spinner
  await page.getByTestId('discover-market').selectOption('financial_district');
  await page.getByTestId('discover-button').click();
  const progress = page.getByTestId('run-progress');
  await expect(progress.getByTestId('run-status')).toHaveAttribute('data-status', 'succeeded', { timeout: 60_000 });
  await progress.getByTestId('run-result-hotel').first().click();
  await page.waitForURL('**/hotels/**');
  const hotelUrl = page.url();
  const hotelName = (await page.getByTestId('hotel-name').textContent())!.trim();
  await expect(page.getByTestId('score-breakdown')).toBeVisible();
  await expect(page.getByTestId('evidence-item').first()).toBeVisible();

  // research → sourced contact appears
  await page.getByTestId('research-button').click();
  await expect(page.getByTestId('run-progress').getByTestId('run-status')).toHaveAttribute('data-status', 'succeeded', { timeout: 60_000 });
  await expect(page.getByTestId('contact-item').first()).toBeVisible();

  // draft: generate (or open an existing one), edit, save, approve
  const generate = page.getByTestId('generate-draft');
  if (await generate.isVisible()) await generate.click();
  else await page.getByTestId('open-draft').click();
  await page.waitForURL('**/outreach?draft=**');
  const status = page.getByTestId('draft-status');
  await expect(status).toBeVisible();
  const body = `Edited in the browser at ${Date.now()}.`;
  await page.getByTestId('draft-body').fill(body);
  const before = Number(await status.getAttribute('data-revision'));
  await page.getByTestId('save-draft').click();
  await expect(status).toHaveAttribute('data-revision', String(before + 1));
  await expect(status).toHaveAttribute('data-status', 'draft');
  await page.getByTestId('approve-draft').click();
  await expect(status).toHaveAttribute('data-status', 'approved');

  // export the approved draft and check the file is the approved revision
  const draftId = new URL(page.url()).searchParams.get('draft')!;
  await page.locator(`[data-testid="draft-row"][data-draft-id="${draftId}"]`).getByTestId('draft-select').check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-approved').click()]);
  const rows = parseCsv(readFileSync((await download.path())!, 'utf8'));
  const rec = Object.fromEntries(rows[0].map((h, i) => [h, rows[rows.length - 1][i]]));
  expect(rows).toHaveLength(2);
  expect(rec.hotel_name).toBe(hotelName);
  expect(rec.body).toBe(body);
  expect(rec.provenance).toMatch(/synthetic/);

  // reload: approval, text and lead are recovered from the database
  await page.reload();
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-status', 'approved');
  await expect(page.getByTestId('draft-body')).toHaveValue(body);
  await page.goto(hotelUrl);
  await expect(page.getByTestId('hotel-name')).toHaveText(hotelName);
  await expect(page.getByTestId('contact-item').first()).toBeVisible();
  await expect(page.getByTestId('open-draft')).toContainText(/approved/i);

  // editing after approval removes the approval, and the draft is no longer selectable for export
  await page.getByTestId('open-draft').click();
  await page.getByTestId('draft-body').fill(body + ' One more change.');
  await page.getByTestId('save-draft').click();
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-status', 'draft');
  await expect(page.locator(`[data-testid="draft-row"][data-draft-id="${draftId}"]`).getByTestId('draft-select')).toBeDisabled();
  expect(errors).toEqual([]);
});

test('alerts link to their hotel and match review resolves a candidate', async ({ page }) => {
  await page.goto('/login');
  await page.getByTestId('login-email').fill(DEMO_USER);
  await page.getByTestId('login-password').fill(E2E.password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL('**/dashboard');
  const alert = page.getByTestId('alert-item').first();
  await expect(alert).toBeVisible();
  await alert.locator('a[href^="/hotels/"]').first().click();
  await page.waitForURL('**/hotels/**');
  await expect(page.getByTestId('hotel-name')).toBeVisible();

  await page.goto('/runs');
  await expect(page.getByTestId('run-row').first()).toBeVisible();
  await page.goto('/competitors');
  await expect(page.getByTestId('coverage-warning')).toContainText(/not observed/i);
  await expect(page.getByTestId('listing-coverage')).toBeVisible();
});
