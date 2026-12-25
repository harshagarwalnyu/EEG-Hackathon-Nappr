import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { editDraft } from '@/lib/db/outreach';
import { parseBody, route, uuidParam } from '@/lib/http';
import { patchDraftBody } from '@/types/api';

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const draft = await editDraft(getSql(), access.workspace.id, id, await parseBody(req, patchDraftBody));
  await audit(access.workspace.id, access.user.id, 'outreach.edit', 'outreach_drafts', id, { revision: draft.revision });
  return Response.json(draft);
});
