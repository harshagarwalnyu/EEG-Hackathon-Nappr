import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { ApiError, route, uuidParam } from '@/lib/http';
import { requireResearchConfigured, startRun } from '@/lib/jobs/start';

// Retry is explicit and creates a NEW run linked to the old one; prior attempts are preserved.
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const [run] = await getSql()`select job_type, scope, status from runs where workspace_id = ${access.workspace.id} and id = ${id}`;
  if (!run) throw new ApiError(404, 'not_found', 'Run not found.');
  if (!['failed', 'partial'].includes(run.status)) throw new ApiError(409, 'not_retryable', 'Only failed or partial runs can be retried.');
  if (!['discover', 'research', 'refresh'].includes(run.jobType)) {
    throw new ApiError(409, 'not_retryable', 'Imports cannot be retried from here.', 'Upload the file again from Competitors → Import.');
  }
  if (run.jobType !== 'refresh') requireResearchConfigured();
  return startRun(access, run.jobType, run.scope, id);
});
