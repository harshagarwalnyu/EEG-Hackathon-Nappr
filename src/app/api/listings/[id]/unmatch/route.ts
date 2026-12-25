import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { unmatchListing } from '@/lib/db/ingest';
import { route, uuidParam } from '@/lib/http';

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const r = await unmatchListing(getSql(), { workspaceId: access.workspace.id, listingId: uuidParam((await params).id), reviewer: access.user.id });
  return Response.json({ ok: true, matchId: r.matchId });
});
