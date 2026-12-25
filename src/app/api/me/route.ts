import { authMode, getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { env } from '@/lib/env';
import { route } from '@/lib/http';
import { refreshableSources } from '@/lib/jobs/refresh';
import { researchCapability } from '@/lib/sources/capability';
import type { MeResponse } from '@/types/api';

export const GET = route(async () => {
  const access = await getAccess();
  const body: MeResponse = {
    ...access,
    capabilities: {
      research: researchCapability(),
      authMode: authMode(),
      scheduledRefresh: env.scheduledRefreshEnabled(),
      refreshSources: await refreshableSources(getSql(), access.workspace.id),
    },
  };
  return Response.json(body);
});
