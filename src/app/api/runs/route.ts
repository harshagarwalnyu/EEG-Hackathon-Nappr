import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { listRuns } from '@/lib/db/queries';
import { route } from '@/lib/http';
import { failExpiredRuns } from '@/lib/jobs/queue';
import type { RunsResponse } from '@/types/api';

export const GET = route(async () => {
  const access = await getAccess();
  await failExpiredRuns(getSql(), access.workspace.id);
  return Response.json({ runs: await listRuns(getSql(), access.workspace.id) } satisfies RunsResponse);
});
