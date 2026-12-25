import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { rejectDraft } from '@/lib/db/outreach';
import { parseBody, route, uuidParam } from '@/lib/http';
import { revisionBody } from '@/types/api';

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const { expectedRevision } = await parseBody(req, revisionBody);
  const draft = await rejectDraft(getSql(), access.workspace.id, id, expectedRevision);
  await audit(access.workspace.id, access.user.id, 'outreach.reject', 'outreach_drafts', id, { revision: draft.revision });
  return Response.json(draft);
});
