import { safeEqual } from '@/lib/auth';
import { env } from '@/lib/env';
import { ApiError, route } from '@/lib/http';
import { processRun } from '@/lib/jobs/queue';

// Local stand-in for the Netlify background function. Requires the shared secret.
export const POST = route(async (req) => {
  const secret = env.internalJobSecret();
  if (!secret || !safeEqual(req.headers.get('x-internal-secret') ?? '', secret)) throw new ApiError(403, 'forbidden', 'Forbidden.');
  const { runId } = (await req.json().catch(() => ({}))) as { runId?: string };
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) throw new ApiError(400, 'invalid_request', 'runId required.');
  return Response.json({ claimed: await processRun(runId) });
});
