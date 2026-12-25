import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { listLeads } from '@/lib/db/queries';
import { parseQuery, route } from '@/lib/http';
import { leadsQuery } from '@/types/api';

export const GET = route(async (req) => {
  const access = await getAccess();
  return Response.json(await listLeads(getSql(), access.workspace.id, parseQuery(req, leadsQuery)));
});
