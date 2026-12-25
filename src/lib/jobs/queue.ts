// Durable job queue on the runs table. API creates a run, dispatches the worker with a
// shared secret, the worker claims it atomically (queued -> running), executes the
// handler, and persists a terminal state. Nothing relies on in-memory state.
import type { JobContext, JobHandler, JobResult, RunRow } from '../../types/contracts';
import { SOURCE_CODES, type JobType } from '../../types/domain';
import { getSql, type Sql } from '../db/client';
import { env, LIMITS } from '../env';
import { ApiError } from '../http';
import { runDiscovery } from './discover';
import { runRefresh } from './refresh';
import { runResearch } from './research';

const HANDLERS: Partial<Record<JobType, JobHandler>> = { discover: runDiscovery, research: runResearch, refresh: runRefresh };

/** A running job whose lease expired crashed or timed out: fail it visibly so it can be retried. */
export async function failExpiredRuns(sql: Sql, workspaceId: string) {
  const expired = await sql`
    update runs set status = 'failed', finished_at = now(), lease_expires_at = null,
      error = 'The worker stopped before finishing (lease expired). Retry the run.'
    where workspace_id = ${workspaceId} and status = 'running' and lease_expires_at < now()
    returning id`;
  for (const r of expired) await addEvent(sql, workspaceId, r.id, 'worker', 'error', 'Lease expired; run marked failed.');
  // A queued run nobody claimed for 2 minutes was never dispatched successfully.
  const stuck = await sql`
    update runs set status = 'failed', finished_at = now(), error = 'The worker never started this run. Retry the run.'
    where workspace_id = ${workspaceId} and status = 'queued' and created_at < now() - interval '2 minutes'
    returning id`;
  for (const r of stuck) await addEvent(sql, workspaceId, r.id, 'dispatch', 'error', 'Run was never claimed by a worker; marked failed.');
}

export async function addEvent(sql: Sql, workspaceId: string, runId: string, stage: string, status: 'info' | 'ok' | 'warn' | 'error', message: string) {
  await sql`insert into run_events (workspace_id, run_id, stage, status, message) values (${workspaceId}, ${runId}, ${stage}, ${status}, ${message.slice(0, 500)})`;
}

export const isResearchRun = (jobType: JobType, scope: Record<string, unknown>) =>
  jobType === 'discover' || jobType === 'research' || (jobType === 'refresh' && scope.sourceCode === SOURCE_CODES.research);

/** Cost guard for runs that call paid providers. Needs no lock: runs_one_active_per_user already serializes a user's runs. */
export async function assertPaidRunQuota(sql: Sql, workspaceId: string, userId: string): Promise<void> {
  const [{ n }] = await sql`select count(*)::int as n from runs
    where workspace_id = ${workspaceId} and requested_by = ${userId} and created_at > now() - interval '1 hour'
      and (job_type in ('discover', 'research') or (job_type = 'refresh' and scope->>'sourceCode' = ${SOURCE_CODES.research}))`;
  if (n >= LIMITS.maxPaidRunsPerHour) throw new ApiError(429, 'rate_limited', `Live research is limited to ${LIMITS.maxPaidRunsPerHour} runs per hour per user.`, 'Try again later.');
}

export async function createRun(
  sql: Sql,
  input: { workspaceId: string; jobType: JobType; requestedBy: string | null; scope: Record<string, unknown>; retryOf?: string | null; status?: 'queued' | 'running' },
): Promise<{ id: string; status: string }> {
  await failExpiredRuns(sql, input.workspaceId);
  if (input.requestedBy && input.status !== 'running') {
    const [active] = await sql`
      select id from runs where workspace_id = ${input.workspaceId} and requested_by = ${input.requestedBy}
        and status in ('queued', 'running') limit ${LIMITS.maxActiveJobsPerUser}`;
    if (active) {
      throw new ApiError(409, 'job_active', 'You already have a job in progress.', `Wait for run ${active.id} to finish (see Runs), then try again.`);
    }
  }
  const status = input.status ?? 'queued';
  const [run] = await sql`
    insert into runs (workspace_id, job_type, requested_by, scope, retry_of, status, started_at, attempt)
    values (${input.workspaceId}, ${input.jobType}, ${input.requestedBy}, ${sql.json(input.scope as never)}, ${input.retryOf ?? null},
      ${status}, ${status === 'running' ? sql`now()` : null}, ${status === 'running' ? 1 : 0})
    returning id, status`.catch((e: { code?: string }) => {
    // unique index runs_one_active_per_user: two simultaneous starts cannot both win
    if (e.code === '23505') throw new ApiError(409, 'job_active', 'You already have a job in progress.', 'Wait for it to finish (see Runs), then try again.');
    throw e;
  });
  await addEvent(sql, input.workspaceId, run.id, 'queue', 'info', status === 'queued' ? 'Run created and queued.' : 'Run started.');
  return { id: run.id, status: run.status };
}

export async function finishRun(sql: Sql, workspaceId: string, runId: string, r: JobResult) {
  await sql`
    update runs set status = ${r.status}, counts = ${sql.json(r.counts)}, coverage = ${r.coverage ? sql.json(r.coverage as never) : null},
      provider_mode = ${r.providerMode}, result = ${sql.json(r.result)}, error = ${r.error ?? null},
      finished_at = now(), lease_expires_at = null
    where id = ${runId} and workspace_id = ${workspaceId} and status = 'running'`;
  await addEvent(sql, workspaceId, runId, 'finish', r.status === 'failed' ? 'error' : r.status === 'partial' ? 'warn' : 'ok',
    r.status === 'failed' ? `Run failed: ${r.error ?? 'unknown error'}` : `Run finished: ${r.status}.`);
}

/** Errors thrown by handlers are shown to users only when they opt in with `safe: true`. */
function safeMessage(e: unknown): string {
  if (e instanceof Error && (e as { safe?: boolean }).safe === true) return e.message;
  return 'Unexpected error while running the job. Details are in the server log.';
}

/**
 * Worker entry point. Claims the run atomically; a second dispatch of the same run finds
 * nothing to claim and returns false, so duplicate dispatch cannot double-process.
 */
export async function processRun(runId: string, sql: Sql = getSql()): Promise<boolean> {
  const [claimed] = await sql`
    update runs set status = 'running', started_at = now(), attempt = attempt + 1,
      lease_expires_at = now() + ${LIMITS.leaseMs / 1000} * interval '1 second'
    where id = ${runId} and status = 'queued'
    returning id, workspace_id, job_type, requested_by, scope, status, attempt`;
  if (!claimed) return false;
  const run = claimed as unknown as RunRow;
  const ctx: JobContext = {
    sql,
    run,
    deadlineAt: Date.now() + LIMITS.jobDeadlineMs,
    event: (stage, status, message) => addEvent(sql, run.workspaceId, run.id, stage, status, message),
  };
  await ctx.event('worker', 'info', 'Worker claimed the run.');
  let result: JobResult;
  try {
    const handler = HANDLERS[run.jobType];
    if (!handler) throw Object.assign(new Error(`No worker handler for job type ${run.jobType}.`), { safe: true });
    result = await handler(ctx);
  } catch (e) {
    console.error(`[run ${run.id}] ${e instanceof Error ? e.message : 'unknown error'}`);
    result = { status: 'failed', counts: {}, coverage: null, providerMode: 'n/a', result: { leadIds: [], hotelIds: [] }, error: safeMessage(e) };
  }
  await finishRun(sql, run.workspaceId, run.id, result);
  return true;
}

/**
 * Hand the run to the worker. WORKER_ORIGIN set: the Netlify Server worker site. Otherwise on Netlify:
 * this site's background function. Both answer 202 at once. Local: internal route, not awaited.
 */
export async function dispatchRun(sql: Sql, workspaceId: string, runId: string): Promise<void> {
  const secret = env.internalJobSecret();
  const fail = async (why: string) => {
    await sql`update runs set status = 'failed', finished_at = now(), error = ${why} where id = ${runId} and status = 'queued'`;
    await addEvent(sql, workspaceId, runId, 'dispatch', 'error', why);
  };
  if (!secret) return fail('INTERNAL_JOB_SECRET is not configured, so the worker cannot be started.');
  const init = { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': secret }, body: JSON.stringify({ runId }) };
  const workerOrigin = env.workerOrigin();
  if (workerOrigin || env.onNetlify()) {
    const url = workerOrigin ? `${workerOrigin}/run` : `${env.appOrigin()}/.netlify/functions/run-worker-background`;
    try {
      const res = await fetch(url, init);
      if (res.status !== 202 && !res.ok) await fail(`The background worker rejected the dispatch (HTTP ${res.status}).`);
    } catch {
      await fail('The background worker could not be reached.');
    }
  } else {
    // Long-lived local server: the request keeps running after we return.
    void fetch(`${env.appOrigin()}/api/internal/worker`, init).catch(() => fail('The local worker route could not be reached.'));
  }
}
