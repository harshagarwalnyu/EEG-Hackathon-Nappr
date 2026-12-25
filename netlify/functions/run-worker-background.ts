// Netlify background function (15 min limit; responds 202 immediately). Executes one
// queued run. Callable only with the shared INTERNAL_JOB_SECRET; the browser never has it.
import { timingSafeEqual } from 'node:crypto';
import { processRun } from '../../src/lib/jobs/queue';

export default async function runWorker(req: Request) {
  const secret = process.env.INTERNAL_JOB_SECRET ?? '';
  const given = Buffer.from(req.headers.get('x-internal-secret') ?? '');
  const want = Buffer.from(secret);
  if (!secret || given.length !== want.length || !timingSafeEqual(given, want)) return new Response('forbidden', { status: 403 });
  const { runId } = (await req.json().catch(() => ({}))) as { runId?: string };
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) return new Response('bad request', { status: 400 });
  await processRun(runId);
  return new Response(null, { status: 202 });
}
