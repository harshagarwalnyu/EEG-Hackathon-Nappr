// Whop Conversion API delivery: gating, the outbox, deduplication, bounded retries, failure
// logging, and the wire contract of the official SDK (against a local HTTP server, never Whop).
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WhopError } from '@whop/sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { approveDraft, saveGeneratedDraft } from '../../src/lib/db/outreach';
import { pipelineOverview, transitionStage } from '../../src/lib/db/pipeline';
import type { WhopConfig } from '../../src/lib/env';
import { drainWhopDeliveries, requeueFailedWhopDeliveries, sdkSender, WHOP_MAX_ATTEMPTS, type WhopPayload } from '../../src/lib/whop';
import { createTestLead, createTestWorkspace } from '../helpers/db';

const CFG: WhopConfig = { apiKey: 'test-key-not-real', companyId: 'biz_test123', environment: 'sandbox', allowRealData: false };
const SECRET_NAME = 'ZZ Confidential Hotel Name';

async function fixture(mode: 'demo' | 'private' = 'demo', provenance: 'synthetic' | 'public' | 'private_partner' = 'synthetic') {
  const t = await createTestWorkspace(mode);
  return { ...t, ...(await createTestLead(t, { name: SECRET_NAME, provenance })) };
}
type T = Awaited<ReturnType<typeof fixture>>;
const deliveries = (t: T) => t.sql`select d.*, e.to_stage from whop_deliveries d join conversion_events e on e.id = d.event_id where d.workspace_id = ${t.workspaceId} order by e.seq`;
const move = (t: T, stage: Parameters<typeof transitionStage>[3], whop: WhopConfig | null = CFG) => transitionStage(t.sql, t.workspaceId, t.leadId, stage, t.userId, { whop });
const drain = (t: T, send: (p: WhopPayload) => Promise<{ id: string }>, config: WhopConfig | null = CFG) =>
  drainWhopDeliveries(t.sql, { config, send, workspaceId: t.workspaceId });
const makeDue = (t: T) => t.sql`update whop_deliveries set next_attempt_at = now() where workspace_id = ${t.workspaceId} and status = 'pending'`;
const httpError = (statusCode: number) => new WhopError({ statusCode, body: { error: { type: 'server_error', message: 'boom' } } });

describe('what is queued for Whop', () => {
  it('nothing when Whop is disabled', async () => {
    const t = await fixture();
    await move(t, 'qualified', null);
    expect(await deliveries(t)).toHaveLength(0);
  });

  it('synthetic demo records only, unless real data is explicitly authorized', async () => {
    for (const [mode, provenance] of [['private', 'private_partner'], ['private', 'synthetic'], ['demo', 'public']] as const) {
      const t = await fixture(mode, provenance);
      await move(t, 'qualified');
      expect(await deliveries(t), `${mode}/${provenance}`).toHaveLength(0);
      expect((await t.sql`select pipeline_stage from leads where id = ${t.leadId}`)[0].pipelineStage).toBe('qualified'); // core flow unaffected
    }
    const authorized = await fixture('private', 'private_partner');
    await move(authorized, 'qualified', { ...CFG, allowRealData: true });
    expect(await deliveries(authorized)).toHaveLength(1);
  });

  it('one delivery per published event; corrections are recorded but never published', async () => {
    const t = await fixture();
    await move(t, 'qualified');
    await move(t, 'contacted');
    await move(t, 'qualified'); // correction
    const rows = await deliveries(t);
    expect(rows.map((r) => [r.toStage, r.status, r.attempts, r.environment])).toEqual([['qualified', 'pending', 0, 'sandbox'], ['contacted', 'pending', 0, 'sandbox']]);
    expect(await t.sql`select 1 from conversion_events where workspace_id = ${t.workspaceId}`).toHaveLength(3);
    await expect(t.sql`insert into whop_deliveries (workspace_id, event_id, environment) values (${t.workspaceId}, ${rows[0].eventId}, 'sandbox')`).rejects.toThrow(/unique/);
  });

  it('outreach approval is published as its own custom event', async () => {
    const t = await fixture();
    process.env.WHOP_ENABLED = 'true';
    process.env.WHOP_API_KEY = CFG.apiKey;
    process.env.WHOP_COMPANY_ID = CFG.companyId;
    try {
      const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, { subject: 'Confidential subject', body: 'Confidential body', evidenceIds: [], contactId: null, generatedBy: 'fixture' });
      await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
    } finally {
      delete process.env.WHOP_ENABLED;
      delete process.env.WHOP_API_KEY;
      delete process.env.WHOP_COMPANY_ID;
    }
    const sent: WhopPayload[] = [];
    await drain(t, async (p) => (sent.push(p), { id: 'evnt_1' }));
    expect(sent.map((p) => p.event_name)).toEqual(['outreach_approved']);
    expect(JSON.stringify(sent)).not.toMatch(/Confidential/);
  });
});

describe('delivery', () => {
  it('delivers once, stores status and the exact payload, and never re-sends', async () => {
    const t = await fixture();
    const { eventId } = await move(t, 'qualified');
    const send = vi.fn(async () => ({ id: 'evnt_abc' }));
    expect(await drain(t, send)).toEqual({ claimed: 1, delivered: 1, retrying: 0, failed: 0 });
    expect(await drain(t, send)).toMatchObject({ claimed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    const [d] = await deliveries(t);
    expect(d).toMatchObject({ status: 'delivered', attempts: 1, whopEventId: 'evnt_abc', lastError: null, lockedUntil: null });
    expect(d.deliveredAt).toBeInstanceOf(Date);
    expect(d.payload).toMatchObject({ account_id: 'biz_test123', event_name: 'lead', event_id: eventId, action_source: 'system_generated' });
    expect(JSON.stringify(d.payload)).not.toContain(SECRET_NAME);
    expect((await pipelineOverview(t.sql, t.workspaceId)).whop.deliveries).toEqual({ pending: 0, delivered: 1, failed: 0 });
  });

  it('two drains running at once send each event once', async () => {
    const t = await fixture();
    await move(t, 'qualified');
    await move(t, 'contacted');
    const send = vi.fn(async () => (await new Promise((r) => setTimeout(r, 30)), { id: 'evnt_x' }));
    const [a, b] = await Promise.all([drain(t, send), drain(t, send)]);
    expect(a.delivered + b.delivered).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a Whop outage never blocks a stage change; retries back off and stop at the limit', async () => {
    const t = await fixture();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = vi.fn(async () => { throw httpError(503); });
    await move(t, 'qualified');
    expect(await drain(t, send)).toEqual({ claimed: 1, delivered: 0, retrying: 1, failed: 0 });
    await move(t, 'contacted'); // core flow keeps working while Whop is down
    expect((await t.sql`select pipeline_stage from leads where id = ${t.leadId}`)[0].pipelineStage).toBe('contacted');

    let [d] = await deliveries(t);
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 503, lastError: 'HTTP 503 server_error: boom' });
    expect(d.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000); // not retried before its backoff
    expect(await drain(t, send)).toMatchObject({ claimed: 1 }); // only the new event is due

    for (let i = 0; i < WHOP_MAX_ATTEMPTS + 2; i++) {
      await makeDue(t);
      await drain(t, send);
    }
    const rows = await deliveries(t);
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([['failed', WHOP_MAX_ATTEMPTS], ['failed', WHOP_MAX_ATTEMPTS]]);
    expect(send).toHaveBeenCalledTimes(2 * WHOP_MAX_ATTEMPTS); // bounded
    expect(errors.mock.calls.some((c) => /\[whop\] delivery .* failed: HTTP 503/.test(String(c[0])))).toBe(true); // logged
    const o = await pipelineOverview(t.sql, t.workspaceId);
    expect(o.whop.deliveries.failed).toBe(2);
    expect(o.whop.recentFailures[0]).toMatchObject({ status: 'failed', attempts: WHOP_MAX_ATTEMPTS, error: 'HTTP 503 server_error: boom' });

    // after the operator fixes the problem
    expect(await requeueFailedWhopDeliveries(t.sql, t.workspaceId)).toBe(2);
    expect(await drain(t, async () => ({ id: 'evnt_ok' }))).toMatchObject({ delivered: 2 });
    [d] = await deliveries(t);
    expect(d).toMatchObject({ status: 'delivered', lastError: null });
    errors.mockRestore();
  });

  it('an invalid request fails at once; a network error is retried', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = await fixture();
    await move(a, 'qualified');
    expect(await drain(a, async () => { throw httpError(400); })).toMatchObject({ failed: 1, retrying: 0 });
    const b = await fixture();
    await move(b, 'qualified');
    expect(await drain(b, async () => { throw new TypeError('fetch failed'); })).toMatchObject({ failed: 0, retrying: 1 });
    expect((await deliveries(b))[0]).toMatchObject({ status: 'pending', lastError: 'TypeError', lastStatusCode: null });
    errors.mockRestore();
  });

  it('revoking authorization stops events that were already queued', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = await fixture('private', 'private_partner');
    await move(t, 'qualified', { ...CFG, allowRealData: true });
    const send = vi.fn(async () => ({ id: 'evnt_no' }));
    expect(await drain(t, send, CFG)).toMatchObject({ failed: 1, delivered: 0 });
    expect(send).not.toHaveBeenCalled();
    expect((await deliveries(t))[0]).toMatchObject({ status: 'failed', payload: null });
    errors.mockRestore();
  });

  it('a sandbox event is never sent with production credentials', async () => {
    const t = await fixture();
    await move(t, 'qualified');
    const send = vi.fn(async () => ({ id: 'evnt_no' }));
    expect(await drain(t, send, { ...CFG, environment: 'production' })).toMatchObject({ claimed: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('official SDK wire contract (local server)', () => {
  const seen: { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }[] = [];
  let respond: () => { status: number; body: unknown } = () => ({ status: 200, body: { id: 'evnt_local_1' } });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const r = respond();
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
    });
  });
  let baseUrl = '';
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('POSTs /events with a bearer token and only the allowlisted body', async () => {
    const t = await fixture();
    const { eventId } = await move(t, 'meeting_scheduled');
    seen.length = 0;
    expect(await drain(t, sdkSender(CFG, baseUrl))).toMatchObject({ delivered: 1 });
    expect(seen).toHaveLength(1);
    const [req] = seen;
    expect([req.method, req.url]).toEqual(['POST', '/events']);
    expect(req.headers.authorization).toBe('Bearer test-key-not-real');
    expect(req.headers['api-version-date']).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(req.headers['idempotency-key']).toBeUndefined(); // deduplication is by event_id
    const body = JSON.parse(req.body);
    expect(Object.keys(body).sort()).toEqual(['account_id', 'action_source', 'event_id', 'event_name', 'event_time', 'user']);
    expect(body).toMatchObject({ account_id: 'biz_test123', event_name: 'schedule', event_id: eventId, action_source: 'system_generated' });
    expect(req.body).not.toContain(SECRET_NAME);
    expect(req.body).not.toContain(t.leadId);
    expect((await deliveries(t))[0]).toMatchObject({ status: 'delivered', whopEventId: 'evnt_local_1' });
  });

  it('maps SDK errors to retry state without SDK-level retries', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = await fixture();
    await move(t, 'qualified');
    seen.length = 0;
    respond = () => ({ status: 429, body: { error: { type: 'rate_limited', message: 'slow down' } } });
    expect(await drain(t, sdkSender(CFG, baseUrl))).toMatchObject({ retrying: 1 });
    expect(seen).toHaveLength(1); // exactly one HTTP request per attempt
    expect((await deliveries(t))[0]).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 429, lastError: 'HTTP 429 rate_limited: slow down' });
    respond = () => ({ status: 401, body: { error: { type: 'unauthorized', message: 'bad key' } } });
    await makeDue(t);
    expect(await drain(t, sdkSender(CFG, baseUrl))).toMatchObject({ retrying: 1 });
    expect((await deliveries(t))[0].lastError).not.toContain('test-key-not-real');
    errors.mockRestore();
  });
});
