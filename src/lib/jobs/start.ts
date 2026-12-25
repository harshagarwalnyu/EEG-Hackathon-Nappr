// Shared "create run + dispatch worker" used by the run-starting routes.
import type { RunAccepted } from '../../types/api';
import type { JobType } from '../../types/domain';
import { audit } from '../auth';
import { getSql } from '../db/client';
import { ApiError } from '../http';
import { researchCapability } from '../sources/capability';
import { assertPaidRunQuota, createRun, dispatchRun, isResearchRun } from './queue';

export function requireResearchConfigured() {
  const cap = researchCapability();
  if (cap.status === 'not configured') {
    throw new ApiError(409, 'research_not_configured', `Research is not configured: ${cap.detail}`, 'Configure the research provider environment variables, then retry.');
  }
}

export async function startRun(
  access: { workspace: { id: string }; user: { id: string } },
  jobType: JobType,
  scope: Record<string, unknown>,
  retryOf: string | null = null,
): Promise<Response> {
  const sql = getSql();
  if (researchCapability().status === 'live configured' && isResearchRun(jobType, scope)) await assertPaidRunQuota(sql, access.workspace.id, access.user.id);
  const run = await createRun(sql, { workspaceId: access.workspace.id, jobType, requestedBy: access.user.id, scope, retryOf });
  await audit(access.workspace.id, access.user.id, `run.${jobType}.start`, 'runs', run.id);
  await dispatchRun(sql, access.workspace.id, run.id);
  return Response.json({ runId: run.id, status: 'queued' } satisfies RunAccepted, { status: 202 });
}
