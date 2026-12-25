import { after } from 'next/server';
import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { approveDraft } from '@/lib/db/outreach';
import { parseBody, route, uuidParam } from '@/lib/http';
import { drainWhopQuietly } from '@/lib/whop';
import { revisionBody } from '@/types/api';

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const { expectedRevision } = await parseBody(req, revisionBody);
  const draft = await approveDraft(getSql(), access.workspace.id, id, expectedRevision, access.user.id);
  await audit(access.workspace.id, access.user.id, 'outreach.approve', 'outreach_drafts', id, { revision: draft.revision });
  after(drainWhopQuietly);
  return Response.json(draft);
});
