import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { listDrafts } from '@/lib/db/outreach';
import { route } from '@/lib/http';
import type { DraftsResponse } from '@/types/api';

export const GET = route(async () => {
  const access = await getAccess();
  return Response.json({ drafts: await listDrafts(getSql(), access.workspace.id, !access.user) } satisfies DraftsResponse);
});
