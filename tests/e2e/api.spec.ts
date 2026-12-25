// End-to-end through the real HTTP API, worker and database (synthetic demo data, fixture provider).
// Covers A5/A6/A7 behaviors at the server boundary. Tests run in order and share state.
import { expect, request as pwRequest, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../../playwright.config';
import { parseCsv } from '../../src/lib/csv';
import { DEMO_USER, OTHER_USER, login, startRun } from './helpers';

test.describe.configure({ mode: 'serial' });

let hotelId: string;
let leadId: string;
let draftId: string;

test('anonymous visitors can read the demo but cannot change anything', async ({ request }) => {
  const me = await (await request.get('/api/me')).json();
  expect(me.user).toBeNull();
  expect(me.canWrite).toBe(false);
  expect(me.workspace.mode).toBe('demo');
  expect((await request.get('/api/dashboard')).status()).toBe(200);
  expect((await request.get('/api/leads')).status()).toBe(200);

  const denied = [
    request.post('/api/runs/discover', { data: { market: 'midtown' } }),
    request.post('/api/runs/refresh', { data: { sourceCode: 'dayuse' } }),
    request.post('/api/outreach/export', { data: { draftIds: ['00000000-0000-4000-8000-000000000000'] } }),
    request.post('/api/import/competitor', { data: { csv: 'a,b\n1,2', sourceCode: 'dayuse', provenance: 'synthetic', commit: true } }),
    request.patch('/api/leads/00000000-0000-4000-8000-000000000000', { data: { status: 'contacted' } }),
  ];
  for (const res of await Promise.all(denied)) {
    expect(res.status()).toBe(401);
    expect((await res.json()).error.code).toBe('unauthenticated');
  }
});

test('the worker endpoint requires the internal secret', async ({ request }) => {
  const body = { data: { runId: '00000000-0000-4000-8000-000000000000' } };
  expect((await request.post('/api/internal/worker', body)).status()).toBe(403);
  expect((await request.post('/api/internal/worker', { ...body, headers: { 'x-internal-secret': 'wrong' } })).status()).toBe(403);
});

test('wrong password and unknown accounts are rejected', async ({ request }) => {
  expect((await request.post('/api/auth/login', { data: { email: DEMO_USER, password: 'nope' } })).status()).toBe(401);
  expect((await request.post('/api/auth/login', { data: { email: 'stranger@nappr.example', password: E2E.password } })).status()).toBe(401);
});

test('cross-site mutation is rejected even with a valid session', async ({ request }) => {
  await login(request);
  const res = await request.post('/api/runs/discover', { data: { market: 'midtown' }, headers: { origin: 'https://evil.example' } });
  expect(res.status()).toBe(403);
  for (const origin of ['https://evil.example', 'null']) {
    const headers = { origin };
    expect((await request.post('/api/auth/login', { data: { email: DEMO_USER, password: E2E.password }, headers })).status()).toBe(403);
    expect((await request.post('/api/auth/logout', { headers })).status()).toBe(403);
    expect((await request.post('/api/runs/discover', { data: { market: 'midtown' }, headers })).status()).toBe(403);
  }
});

test('discover (fixture provider) → persisted run, events, evidence-backed leads', async ({ request }) => {
  await login(request);
  const me = await (await request.get('/api/me')).json();
  expect(me.user.email).toBe(DEMO_USER);
  expect(me.capabilities.research.status).toBe('fixture'); // never reported as live

  const run = await startRun(request, '/api/runs/discover', { market: 'midtown', limit: 5 });
  expect(run.status, run.error ?? '').toBe('succeeded');
  expect(run.providerMode).toBe('fixture');
  expect(run.events.length).toBeGreaterThan(2);
  expect(run.coverage.complete).toBe(false);
  expect(run.resultHotels.length).toBeGreaterThan(0);

  // state is recoverable from the database alone (fresh context = "browser refresh")
  const fresh = await pwRequest.newContext({ baseURL: E2E.origin });
  const again = await (await fresh.get(`/api/runs/${run.id}`)).json();
  expect(again.status).toBe('succeeded');
  expect(again.resultHotels).toEqual(run.resultHotels);
  await fresh.dispose();

  hotelId = run.resultHotels[0].hotelId;
  const detail = await (await request.get(`/api/hotels/${hotelId}`)).json();
  expect(detail.lead).not.toBeNull();
  expect(detail.evidence.length).toBeGreaterThan(0);
  expect(detail.hotel.provenance).toBe('synthetic');
  expect(detail.inventoryCaveat).toMatch(/not confirmed/);
  leadId = detail.lead.id;
});

test('only one active job per user', async ({ request }) => {
  await login(request);
  const [a, b] = await Promise.all([
    request.post('/api/runs/discover', { data: { market: 'jfk', limit: 3 } }),
    request.post('/api/runs/discover', { data: { market: 'laguardia', limit: 3 } }),
  ]);
  const statuses = [a.status(), b.status()].sort();
  expect(statuses).toEqual([202, 409]);
  const accepted = a.status() === 202 ? a : b;
  const { waitForRun } = await import('./helpers');
  await waitForRun(request, (await accepted.json()).runId);
});

test('research → contacts with evidence; draft → edit → approve → export; edits invalidate approval', async ({ request }) => {
  await login(request);
  const run = await startRun(request, '/api/runs/research', { hotelId });
  expect(run.status, run.error ?? '').toBe('succeeded');
  const detail = await (await request.get(`/api/hotels/${hotelId}`)).json();
  expect(detail.contacts.length).toBeGreaterThan(0);
  expect(detail.hotel.research).not.toBeNull();
  expect(['ready', 'new']).toContain(detail.lead.status);

  const gen = await request.post('/api/outreach/generate', { data: { leadId } });
  expect(gen.status(), await gen.text()).toBe(200);
  const draft = await gen.json();
  draftId = draft.id;
  expect(draft).toMatchObject({ revision: 1, status: 'draft' });

  // not approved yet → server refuses export
  const early = await request.post('/api/outreach/export', { data: { draftIds: [draftId] } });
  expect(early.status()).toBe(409);
  expect((await early.json()).error.code).toBe('not_approved');

  const edited = await (await request.patch(`/api/outreach/${draftId}`, { data: { subject: 'Day-use partnership', body: 'Edited by a human.', expectedRevision: 1 } })).json();
  expect(edited.revision).toBe(2);
  // stale approval attempt (revision 1) is refused
  expect((await request.post(`/api/outreach/${draftId}/approve`, { data: { expectedRevision: 1 } })).status()).toBe(409);
  const approved = await (await request.post(`/api/outreach/${draftId}/approve`, { data: { expectedRevision: 2 } })).json();
  expect(approved).toMatchObject({ status: 'approved', approvedRevision: 2 });

  const csvRes = await request.post('/api/outreach/export', { data: { draftIds: [draftId] } });
  expect(csvRes.status()).toBe(200);
  expect(csvRes.headers()['content-type']).toContain('text/csv');
  const rows = parseCsv(await csvRes.text());
  const rec = Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
  expect(rec.body).toBe('Edited by a human.');
  expect(rec.provenance).toMatch(/synthetic/);

  // edit after approval/export → approval gone → export blocked again
  const later = await (await request.patch(`/api/outreach/${draftId}`, { data: { subject: 'Day-use partnership', body: 'Changed after export.', expectedRevision: 2 } })).json();
  expect(later).toMatchObject({ status: 'draft', approvedRevision: null, revision: 3 });
  expect((await request.post('/api/outreach/export', { data: { draftIds: [draftId] } })).status()).toBe(409);
  // reject, then confirm rejected drafts are not exportable either
  expect((await (await request.post(`/api/outreach/${draftId}/reject`, { data: { expectedRevision: 3 } })).json()).status).toBe('rejected');
  expect((await request.post('/api/outreach/export', { data: { draftIds: [draftId] } })).status()).toBe(409);
});

test('a contact added by hand is visible to members but not to anonymous visitors', async ({ request }) => {
  await login(request);
  const added = await request.post(`/api/hotels/${hotelId}/contacts`, { data: { name: 'Pat Realperson', email: 'pat@hotel.example' } });
  expect(added.status(), await added.text()).toBe(200);
  const paths = [`/api/hotels/${hotelId}`, '/api/outreach', '/api/pipeline'];
  const read = async (r: typeof request) => (await Promise.all(paths.map(async (p) => (await r.get(p)).text()))).join();
  const guest = await pwRequest.newContext({ baseURL: E2E.origin });
  expect(await read(guest)).not.toMatch(/Realperson|pat@hotel/);
  expect(await read(guest)).not.toContain(DEMO_USER);
  expect(await read(request)).toContain('Pat Realperson');
  await guest.dispose();
});

test('lead disposition is manual, persistent and not reset by research', async ({ request }) => {
  await login(request);
  expect((await request.patch(`/api/leads/${leadId}`, { data: { status: 'contacted' } })).status()).toBe(200);
  const run = await startRun(request, '/api/runs/research', { hotelId });
  expect(run.status).toBe('succeeded');
  expect((await (await request.get(`/api/hotels/${hotelId}`)).json()).lead.status).toBe('contacted');
  await request.patch(`/api/leads/${leadId}`, { data: { status: 'dismissed' } });
  const bad = await request.patch(`/api/leads/${leadId}`, { data: { status: 'contacted' } });
  expect(bad.status()).toBe(409); // must reopen first
  expect((await request.patch(`/api/leads/${leadId}`, { data: { status: 'new' } })).status()).toBe(200);
});

test('a member of another workspace cannot read or change this workspace’s records', async () => {
  const other = await pwRequest.newContext({ baseURL: E2E.origin });
  await login(other, OTHER_USER);
  const me = await (await other.get('/api/me')).json();
  expect(me.user.email).toBe(OTHER_USER);
  expect((await other.get(`/api/hotels/${hotelId}`)).status()).toBe(404);
  expect((await other.patch(`/api/leads/${leadId}`, { data: { status: 'dismissed' } })).status()).toBe(404);
  expect((await other.post('/api/runs/research', { data: { hotelId } })).status()).toBe(404);
  expect((await other.post('/api/outreach/generate', { data: { leadId } })).status()).toBe(404);
  expect((await other.patch(`/api/outreach/${draftId}`, { data: { subject: 'x', body: 'y', expectedRevision: 3 } })).status()).toBe(404);
  expect((await other.post('/api/outreach/export', { data: { draftIds: [draftId] } })).status()).toBe(404);
  const leads = await (await other.get('/api/leads')).json();
  expect(leads.leads.find((l: { id: string }) => l.id === leadId)).toBeUndefined();
  await other.dispose();
});

test('refresh: second synthetic snapshot raises linked alerts; partial snapshot and replay raise none', async ({ request }) => {
  await login(request);
  const before = (await (await request.get('/api/alerts')).json()).alerts.length;

  const second = await startRun(request, '/api/runs/refresh', { sourceCode: 'dayuse' });
  expect(second.status, second.error ?? '').toBe('succeeded');
  expect(second.providerMode).toBe('fixture');
  expect(second.counts.alertsCreated).toBeGreaterThan(0);
  const alerts = (await (await request.get('/api/alerts')).json()).alerts;
  expect(alerts.length).toBe(before + second.counts.alertsCreated);
  const types = new Set(alerts.map((a: { eventType: string }) => a.eventType));
  expect(types.has('new_listing') || types.has('price_change')).toBe(true);
  for (const a of alerts) {
    expect(a.leadId).toBeTruthy();
    expect((await request.get(`/api/hotels/${a.hotelId}`)).status()).toBe(200);
    expect(a.provenance).toBe('synthetic');
  }

  // third snapshot is a labeled PARTIAL collection: missing listings must not become "not observed"/removed
  const partial = await startRun(request, '/api/runs/refresh', { sourceCode: 'dayuse' });
  expect(partial.status).toBe('partial');
  const afterPartial = (await (await request.get('/api/alerts')).json()).alerts;
  expect(afterPartial.filter((a: { eventType: string }) => a.eventType === 'not_observed')).toHaveLength(0);

  // all snapshots ingested → next refresh replays the latest one and must be a no-op
  const replay = await startRun(request, '/api/runs/refresh', { sourceCode: 'dayuse' });
  expect(replay.counts.observationsInserted).toBe(0);
  expect(replay.counts.alertsCreated).toBe(0);
  expect((await (await request.get('/api/alerts')).json()).alerts.length).toBe(afterPartial.length);

  // alert state persists
  const id = afterPartial[0].id;
  expect((await request.patch(`/api/alerts/${id}`, { data: { state: 'dismissed' } })).status()).toBe(200);
  expect((await (await request.get('/api/alerts')).json()).alerts.find((a: { id: string }) => a.id === id)).toBeUndefined();
});

test('sources without a permitted adapter cannot be refreshed', async ({ request }) => {
  await login(request);
  const res = await request.post('/api/runs/refresh', { data: { sourceCode: 'resortpass' } });
  expect(res.status()).toBe(409);
  expect((await res.json()).error.code).toBe('adapter_not_permitted');
});

test('competitor CSV import: preview, commit, and idempotent replay', async ({ request }) => {
  await login(request);
  const csv = readFileSync(join(__dirname, 'fixtures', 'manual-observations.csv'), 'utf8');
  const data = { csv, sourceCode: 'daybreakhotels', provenance: 'synthetic', complete: false };
  const preview = await (await request.post('/api/import/competitor', { data: { ...data, commit: false } })).json();
  expect(preview.committed).toBe(false);
  expect(preview.report.accepted).toBeGreaterThan(0);
  expect(preview.report.rejected).toBeGreaterThan(0); // the file contains one deliberately invalid row
  expect(JSON.stringify(preview.report.errors)).not.toContain('Harborlight'); // reasons only, no raw rows

  const first = await (await request.post('/api/import/competitor', { data: { ...data, commit: true } })).json();
  expect(first.committed).toBe(true);
  const run1 = await (await request.get(`/api/runs/${first.runId}`)).json();
  expect(run1.status).toBe('succeeded');
  expect(run1.counts.observationsInserted).toBe(preview.report.accepted);

  const second = await (await request.post('/api/import/competitor', { data: { ...data, commit: true } })).json();
  const run2 = await (await request.get(`/api/runs/${second.runId}`)).json();
  expect(run2.counts.observationsInserted).toBe(0);
  expect(run2.counts.observationsDuplicate).toBe(preview.report.accepted);
  expect(run2.counts.alertsCreated).toBe(0);

  // a file with a rejected row is never stored as a complete scan, whatever the user declared
  const third = await (await request.post('/api/import/competitor', { data: { ...data, complete: true, commit: true } })).json();
  const run3 = await (await request.get(`/api/runs/${third.runId}`)).json();
  expect(run3.coverage.complete).toBe(false);
  expect(run3.coverage.limitations[0]).toContain('row(s) were rejected');

  const bad = await request.post('/api/import/competitor', { data: { ...data, sourceCode: 'partner_feed', commit: true } });
  expect(bad.status()).toBe(400);
});

test('match review: pending candidates can be resolved and the decision persists', async ({ request }) => {
  await login(request);
  const { matches } = await (await request.get('/api/matches')).json();
  expect(matches.length).toBeGreaterThan(0);
  const withCandidate = matches.find((m: { candidates: unknown[] }) => m.candidates.length > 0) ?? matches[0];
  const res = withCandidate.candidates.length
    ? await request.post(`/api/matches/${withCandidate.id}/resolve`, { data: { action: 'match', hotelId: withCandidate.candidates[0].hotelId } })
    : await request.post(`/api/matches/${withCandidate.id}/resolve`, { data: { action: 'keep_separate' } });
  expect(res.status(), await res.text()).toBe(200);
  const after = await (await request.get('/api/matches')).json();
  expect(after.matches.find((m: { id: string }) => m.id === withCandidate.id)).toBeUndefined();
  // a later refresh (replay) does not resurrect the resolved candidate
  await startRun(request, '/api/runs/refresh', { sourceCode: 'dayuse' });
  const later = await (await request.get('/api/matches')).json();
  expect(later.matches.find((m: { id: string }) => m.id === withCandidate.id)).toBeUndefined();
});

test('bad inputs return stable, sanitized errors', async ({ request }) => {
  await login(request);
  const noHeaders = await request.post('/api/import/competitor', { data: { csv: 'foo,bar\n1,2\n', sourceCode: 'dayuse', provenance: 'synthetic', commit: false } });
  expect(noHeaders.status()).toBe(400);
  expect((await noHeaders.json()).error.code).toBe('invalid_csv');
  const unclosed = await request.post('/api/import/competitor', { data: { csv: 'observed_at,hotel_name\n2026-12-12T15:00:00Z,"A\n2026-12-12T15:00:00Z,B\n', sourceCode: 'dayuse', provenance: 'synthetic', commit: false } });
  expect(unclosed.status()).toBe(400);
  expect((await unclosed.json()).error.message).toContain('never closed');
  const gone = await request.post('/api/matches/00000000-0000-4000-8000-000000000000/resolve', { data: { action: 'keep_separate' } });
  expect(gone.status()).toBe(404);
  const body = await gone.json();
  expect(body.error.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  expect((await request.get('/api/hotels/not-a-uuid')).status()).toBe(404);
  expect((await request.post('/api/runs/discover', { data: { market: 'paris' } })).status()).toBe(400);
});
