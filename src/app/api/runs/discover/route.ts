import { requireWrite } from '@/lib/auth';
import { parseBody, route } from '@/lib/http';
import { requireResearchConfigured, startRun } from '@/lib/jobs/start';
import { discoverBody } from '@/types/api';

export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const scope = await parseBody(req, discoverBody);
  requireResearchConfigured();
  return startRun(access, 'discover', scope);
});
