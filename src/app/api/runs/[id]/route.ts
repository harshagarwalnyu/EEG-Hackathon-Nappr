import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { runDetail } from '@/lib/db/queries';
import { route, uuidParam } from '@/lib/http';
import { failExpiredRuns } from '@/lib/jobs/queue';

export const GET = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const access = await getAccess();
  await failExpiredRuns(getSql(), access.workspace.id);
  return Response.json(await runDetail(getSql(), access.workspace.id, uuidParam((await params).id)));
});
