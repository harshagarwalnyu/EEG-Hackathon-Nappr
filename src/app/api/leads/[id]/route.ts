import { after } from 'next/server';
import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { setLeadStatus } from '@/lib/db/pipeline';
import { parseBody, route, uuidParam } from '@/lib/http';
import { drainWhopQuietly } from '@/lib/whop';
import { patchLeadBody } from '@/types/api';

// Lead disposition is a human assertion. A dismissed lead must be explicitly reopened (-> new) first.
// Where the change is also a partnership stage change, it is recorded in the same transaction.
export const PATCH = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const { status } = await parseBody(req, patchLeadBody);
  await setLeadStatus(getSql(), access.workspace.id, id, status, access.user.id);
  after(drainWhopQuietly);
  return Response.json({ ok: true });
});
