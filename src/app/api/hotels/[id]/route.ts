import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { hotelDetail } from '@/lib/db/queries';
import { route, uuidParam } from '@/lib/http';

export const GET = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const access = await getAccess();
  return Response.json(await hotelDetail(getSql(), access.workspace.id, uuidParam((await params).id), !access.user));
});
