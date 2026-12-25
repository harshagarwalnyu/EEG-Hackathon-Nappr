// Durable job contract: atomic claim, duplicate dispatch, visible failure, lease expiry, per-user limit.
import { describe, expect, it } from 'vitest';
import { createRun, failExpiredRuns, processRun } from '../../src/lib/jobs/queue';
import { createTestWorkspace } from '../helpers/db';

describe('job queue', () => {
  it('duplicate dispatch processes a run exactly once and persists a terminal state', async () => {
    const t = await createTestWorkspace();
    // "refresh" of a source with no permitted adapter: the handler runs and fails visibly.
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'refresh', requestedBy: t.userId, scope: { sourceCode: 'no_such_source' } });
    const claims = await Promise.all([processRun(run.id, t.sql), processRun(run.id, t.sql), processRun(run.id, t.sql)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const [row] = await t.sql`select status, attempt, error, finished_at, lease_expires_at from runs where id = ${run.id}`;
    expect(row).toMatchObject({ status: 'failed', attempt: 1, leaseExpiresAt: null });
    expect(row.error).toMatch(/No authorized automated adapter/);
    expect(row.finishedAt).toBeInstanceOf(Date);
    const events = await t.sql`select stage, status from run_events where run_id = ${run.id} order by id`;
    expect(events.map((e) => e.stage)).toEqual(['queue', 'worker', 'finish']);
    expect(await processRun(run.id, t.sql)).toBe(false); // terminal runs are never re-processed
  });

  it('a job type without a worker handler fails with a safe message', async () => {
    const t = await createTestWorkspace();
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'import_inventory', requestedBy: null, scope: {} });
    await processRun(run.id, t.sql);
    const [row] = await t.sql`select status, error from runs where id = ${run.id}`;
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/No worker handler/);
  });

  it('enforces one active job per user and frees the slot when the lease expires', async () => {
    const t = await createTestWorkspace();
    const first = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'discover', requestedBy: t.userId, scope: { market: 'midtown' } });
    await expect(createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'discover', requestedBy: t.userId, scope: { market: 'jfk' } }))
      .rejects.toMatchObject({ code: 'job_active', status: 409 });
    // simulate a worker that crashed mid-run
    await t.sql`update runs set status = 'running', lease_expires_at = now() - interval '1 minute' where id = ${first.id}`;
    await failExpiredRuns(t.sql, t.workspaceId);
    const [row] = await t.sql`select status, error from runs where id = ${first.id}`;
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/lease expired/i);
    const next = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'discover', requestedBy: t.userId, scope: { market: 'jfk' } });
    expect(next.status).toBe('queued');
  });
});
