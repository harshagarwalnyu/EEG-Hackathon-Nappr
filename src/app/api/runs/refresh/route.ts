import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { ApiError, parseBody, route } from '@/lib/http';
import { refreshableSources } from '@/lib/jobs/refresh';
import { startRun } from '@/lib/jobs/start';
import { SOURCE_CODES } from '@/types/domain';
import { refreshBody } from '@/types/api';

export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const scope = await parseBody(req, refreshBody);
  if (!(await refreshableSources(getSql(), access.workspace.id)).includes(scope.sourceCode)) {
    throw new ApiError(409, 'adapter_not_permitted', `There is no authorized automated collection for "${scope.sourceCode}" in this environment.`,
      'Import a CSV of permitted observations from Competitors → Import.');
  }
  if (scope.sourceCode === SOURCE_CODES.research && !scope.market) throw new ApiError(400, 'invalid_request', 'Choose a market to refresh public research.');
  return startRun(access, 'refresh', scope);
});
