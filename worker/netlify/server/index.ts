// Netlify Server entry for the worker site (Netlify package directory: worker/).
// A long-running Node process that executes queued runs: it answers 202 at once and
// keeps the run going with context.waitUntil, so a job is not tied to a function timeout.
// Callable only with the shared INTERNAL_JOB_SECRET; the browser never has it.
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { Config, Context } from '@netlify/server';
import { processRun } from '../../../src/lib/jobs/queue';

// Synthetic demo snapshots read at runtime (never private data). Patterns are relative to this file.
export const config: Config = { includedFiles: ['../../../fixtures/demo/competitor/**'] };
// The server's working directory is not the repo root, so the refresh job is told where they are.
process.env.DEMO_FIXTURES_DIR ??= join(import.meta.dirname, '../../../fixtures/demo');

export default async function worker(req: Request, context: Pick<Context, 'waitUntil'>) {
  if (req.method !== 'POST') return new Response('not found', { status: 404 });
  const secret = process.env.INTERNAL_JOB_SECRET ?? '';
  const given = Buffer.from(req.headers.get('x-internal-secret') ?? '');
  const want = Buffer.from(secret);
  if (!secret || given.length !== want.length || !timingSafeEqual(given, want)) return new Response('forbidden', { status: 403 });
  const { runId } = (await req.json().catch(() => ({}))) as { runId?: string };
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) return new Response('bad request', { status: 400 });
  // processRun records job failures on the run itself. If the instance is stopped mid-run,
  // the lease expires and the run is failed visibly for retry (failExpiredRuns).
  context.waitUntil(processRun(runId));
  return new Response(null, { status: 202 });
}
