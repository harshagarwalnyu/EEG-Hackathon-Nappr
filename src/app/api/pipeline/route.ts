import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { pipelineOverview } from '@/lib/db/pipeline';
import { route } from '@/lib/http';

export const GET = route(async () => {
  const access = await getAccess();
  return Response.json(await pipelineOverview(getSql(), access.workspace.id, !access.user));
});
