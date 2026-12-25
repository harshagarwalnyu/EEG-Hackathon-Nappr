import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { ApiError, parseBody, route } from '@/lib/http';
import { requireResearchConfigured, startRun } from '@/lib/jobs/start';
import { researchBody } from '@/types/api';

export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const { hotelId } = await parseBody(req, researchBody);
  const [hotel] = await getSql()`select id from hotels where workspace_id = ${access.workspace.id} and id = ${hotelId}`;
  if (!hotel) throw new ApiError(404, 'not_found', 'Hotel not found in this workspace.');
  requireResearchConfigured();
  return startRun(access, 'research', { hotelId });
});
