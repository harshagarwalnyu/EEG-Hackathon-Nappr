import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { listAlerts } from '@/lib/db/queries';
import { route } from '@/lib/http';
import type { AlertsResponse } from '@/types/api';

export const GET = route(async (req) => {
  const access = await getAccess();
  const state = new URL(req.url).searchParams.get('state') ?? undefined;
  const ok = state === undefined || ['new', 'read', 'dismissed'].includes(state);
  return Response.json({ alerts: await listAlerts(getSql(), access.workspace.id, ok ? state : undefined) } satisfies AlertsResponse);
});
