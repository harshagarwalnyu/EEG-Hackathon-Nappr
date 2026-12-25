// The worker entry points (Netlify background function and Netlify Server): secret-gated,
// each processes exactly the named run.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRun, dispatchRun } from '../../src/lib/jobs/queue';
import { createTestWorkspace } from '../helpers/db';
import { TEST_DATABASE_URL } from '../helpers/global-setup';

const SECRET = 'worker-test-secret';
let handler: (req: Request) => Promise<Response>;
const call = (runId: unknown, secret?: string) =>
  handler(new Request('http://localhost/.netlify/functions/run-worker-background', {
    method: 'POST', body: JSON.stringify({ runId }), headers: secret ? { 'x-internal-secret': secret } : {},
  }));

beforeAll(async () => {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.INTERNAL_JOB_SECRET = SECRET;
  process.env.APP_MODE = 'demo';
  delete process.env.LIVE_RESEARCH_ENABLED;
  handler = (await import('../../netlify/functions/run-worker-background')).default;
});

describe('background worker function', () => {
  it('rejects missing or wrong secrets and malformed run ids without touching the run', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'dayuse' } });
    expect((await call(run.id)).status).toBe(403);
    expect((await call(run.id, 'wrong-secret-of-same-len')).status).toBe(403);
    expect((await call('1; drop table runs', SECRET)).status).toBe(400);
    const [row] = await t.sql`select status from runs where id = ${run.id}`;
    expect(row.status).toBe('queued');
  });

  it('runs a queued synthetic refresh to a persisted terminal state with real events', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'dayuse' } });
    expect((await call(run.id, SECRET)).status).toBe(202);
    const [row] = await t.sql`select status, provider_mode, counts, coverage from runs where id = ${run.id}`;
    expect(row.status).toBe('succeeded');
    expect(row.providerMode).toBe('fixture');
    expect(row.counts.observationsInserted).toBeGreaterThan(0);
    expect(row.coverage.limitations.join(' ')).toMatch(/synthetic/i);
    const events = await t.sql`select stage from run_events where run_id = ${run.id} order by id`;
    expect(events.map((e) => e.stage)).toEqual(['queue', 'worker', 'collect', 'ingest', 'finish']);
  });
});

describe('Netlify Server worker', () => {
  let server: (req: Request, context: { waitUntil: (p: Promise<unknown>) => void }) => Promise<Response>;
  const background: Promise<unknown>[] = [];
  const callServer = (runId: unknown, secret?: string, method = 'POST') =>
    server(new Request('https://worker.example/run', {
      method, body: method === 'POST' ? JSON.stringify({ runId }) : undefined, headers: secret ? { 'x-internal-secret': secret } : {},
    }), { waitUntil: (p) => void background.push(p) });

  beforeAll(async () => {
    server = (await import('../../worker/netlify/server/index')).default;
  });
  afterEach(() => {
    background.length = 0;
    vi.unstubAllGlobals();
    delete process.env.WORKER_ORIGIN;
  });

  it('rejects other methods, wrong secrets and malformed run ids without starting work', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'dayuse' } });
    expect((await callServer(run.id, SECRET, 'GET')).status).toBe(404);
    expect((await callServer(run.id)).status).toBe(403);
    expect((await callServer(run.id, 'wrong-secret-of-same-len')).status).toBe(403);
    expect((await callServer('1; drop table runs', SECRET)).status).toBe(400);
    expect(background).toHaveLength(0);
    const [row] = await t.sql`select status from runs where id = ${run.id}`;
    expect(row.status).toBe('queued');
  });

  it('answers 202 at once and finishes the run in the background it hands to waitUntil', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'dayuse' } });
    expect((await callServer(run.id, SECRET)).status).toBe(202);
    expect(background).toHaveLength(1);
    await background[0];
    const [row] = await t.sql`select status, provider_mode, counts from runs where id = ${run.id}`;
    expect(row.status).toBe('succeeded');
    expect(row.providerMode).toBe('fixture');
    expect(row.counts.observationsInserted).toBeGreaterThan(0);
  });

  it('is where dispatch sends the run when WORKER_ORIGIN is set', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'dayuse' } });
    process.env.WORKER_ORIGIN = 'https://worker.example/';
    // Route the outbound request straight into the server handler, as Netlify would.
    const fetchMock = vi.fn((url: string, init: RequestInit) => server(new Request(url, init), { waitUntil: (p) => void background.push(p) }));
    vi.stubGlobal('fetch', fetchMock);
    await dispatchRun(t.sql, t.workspaceId, run.id);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://worker.example/run');
    await Promise.all(background);
    const [row] = await t.sql`select status from runs where id = ${run.id}`;
    expect(row.status).toBe('succeeded');
  });
});
