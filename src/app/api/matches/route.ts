import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { listMatches } from '@/lib/db/queries';
import { route } from '@/lib/http';
import type { MatchesResponse } from '@/types/api';

export const GET = route(async () => {
  const access = await getAccess();
  return Response.json({ matches: await listMatches(getSql(), access.workspace.id) } satisfies MatchesResponse);
});
