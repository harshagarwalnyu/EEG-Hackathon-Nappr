import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { resolveMatch } from '@/lib/db/ingest';
import { ApiError, parseBody, route, uuidParam } from '@/lib/http';
import { resolveMatchBody } from '@/types/api';

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const matchId = uuidParam((await params).id);
  const { action, hotelId } = await parseBody(req, resolveMatchBody);
  if (action === 'match' && !hotelId) throw new ApiError(400, 'invalid_request', 'hotelId is required to match.');
  const r = await resolveMatch(getSql(), { workspaceId: access.workspace.id, matchId, action, hotelId, reviewer: access.user.id });
  return Response.json({ ok: true, hotelId: r.hotelId });
});
