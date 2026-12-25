// Partnership pipeline through the real HTTP API and the browser, on synthetic demo data.
// Whop is not configured in E2E, so this also proves the core flow does not depend on it.
import { expect, test } from '@playwright/test';
import { E2E } from '../../playwright.config';
import { DEMO_USER, login, OTHER_USER } from './helpers';

test.describe.configure({ mode: 'serial' });
const shot = (name: string) => (process.env.SHOT_DIR ? { path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true } : undefined);

test('stage API: auth, optimistic concurrency, workspace isolation, ledger in hotel history', async ({ request, playwright }) => {
  const { leads } = await (await request.get('/api/leads?sort=name&pageSize=100')).json();
  const lead = leads.find((l: { pipelineStage: string | null; status: string }) => l.pipelineStage === null && l.status === 'new');
  expect(lead, 'a lead that is not in the pipeline').toBeTruthy();
  const stage = (ctx: typeof request, data: unknown) => ctx.post(`/api/leads/${lead.id}/stage`, { data });

  // anonymous demo visitors can read the pipeline but not change it
  expect((await request.get('/api/pipeline')).status()).toBe(200);
  expect((await stage(request, { stage: 'qualified', expectedStage: null })).status()).toBe(401);

  // a member of another workspace cannot move this lead
  const other = await playwright.request.newContext({ baseURL: E2E.origin });
  await login(other, OTHER_USER);
  expect((await stage(other, { stage: 'qualified', expectedStage: null })).status()).toBe(404);
  await other.dispose();

  await login(request);
  expect((await stage(request, { stage: 'nonsense', expectedStage: null })).status()).toBe(400);
  const ok = await stage(request, { stage: 'qualified', expectedStage: null });
  expect(ok.status(), await ok.text()).toBe(200);
  const { eventId } = await ok.json();
  // the same click again (stale expectedStage) is rejected, not recorded twice
  const again = await stage(request, { stage: 'qualified', expectedStage: null });
  expect(again.status()).toBe(409);
  expect((await again.json()).error.code).toBe('stale_stage');
  expect((await stage(request, { stage: 'responded', expectedStage: 'qualified' })).status()).toBe(200);

  const detail = await (await request.get(`/api/hotels/${lead.hotelId}`)).json();
  expect(detail.lead).toMatchObject({ pipelineStage: 'responded', status: 'contacted' });
  expect(detail.lifecycle.map((e: { toStage: string }) => e.toStage)).toEqual(['responded', 'qualified']);
  expect(detail.lifecycle[1]).toMatchObject({ id: eventId, actorEmail: DEMO_USER, whopStatus: null });

  const overview = await (await request.get('/api/pipeline')).json();
  expect(overview.whop).toMatchObject({ enabled: false, deliveries: { pending: 0, delivered: 0, failed: 0 } });
  expect(overview.performance.total.reached.responded).toBeGreaterThanOrEqual(1);
});

test('pipeline and performance views; hotel activity history; state survives reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/login');
  await page.getByTestId('login-email').fill(DEMO_USER);
  await page.getByTestId('login-password').fill(E2E.password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL('**/dashboard');

  // put a lead into the pipeline from the Leads view
  await page.goto('/opportunities?status=new&sort=name');
  const row = page.getByTestId('lead-row').filter({ has: page.locator('[data-testid="stage-select"] option[value=""]') }).first();
  const leadId = (await row.getAttribute('data-lead-id'))!;
  const hotelId = (await row.getAttribute('data-hotel-id'))!;
  await row.getByTestId('stage-select').selectOption('qualified');
  await expect(page.locator(`[data-lead-id="${leadId}"]`).getByTestId('stage-select')).toHaveValue('qualified');

  // Pipeline view: the card is in Qualified; move it to Meeting scheduled
  await page.getByTestId('view-pipeline').click();
  const card = page.locator(`[data-testid="pipeline-card"][data-lead-id="${leadId}"]`);
  await expect(page.locator('[data-testid="pipeline-column"][data-stage="qualified"]').locator(card)).toBeVisible();
  await card.getByTestId('stage-select').selectOption('meeting_scheduled');
  await expect(page.locator('[data-testid="pipeline-column"][data-stage="meeting_scheduled"]').locator(card)).toBeVisible();
  await page.screenshot(shot('pipeline'));
  await page.reload();
  await expect(page.locator('[data-testid="pipeline-column"][data-stage="meeting_scheduled"]').locator(card)).toBeVisible();

  // Performance view
  await page.getByTestId('view-performance').click();
  await expect(page.getByTestId('performance-view')).toBeVisible();
  expect(Number(await page.getByTestId('perf-in-pipeline').textContent())).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('funnel-table').locator('tr[data-stage="meeting_scheduled"]')).toBeVisible();
  await expect(page.getByTestId('market-table')).toBeVisible();
  await expect(page.getByTestId('whop-detail')).toContainText(/disabled/i);
  await expect(page.getByTestId('lifecycle-event').first()).toContainText('Qualified → Meeting scheduled');
  await page.screenshot(shot('performance'));

  // Hotel activity history shows both transitions, newest first
  await page.goto(`/hotels/${hotelId}`);
  const events = page.getByTestId('lifecycle-event');
  await expect(events).toHaveCount(2);
  await expect(events.nth(0)).toContainText('Qualified → Meeting scheduled');
  await expect(events.nth(1)).toContainText('Entered pipeline: Qualified');
  await expect(events.nth(0)).toContainText(DEMO_USER);
  await page.screenshot(shot('hotel'));
  expect(errors).toEqual([]);
});
