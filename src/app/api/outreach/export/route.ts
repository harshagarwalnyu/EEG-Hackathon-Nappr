import { after } from 'next/server';
import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { exportApproved } from '@/lib/db/outreach';
import { parseBody, route } from '@/lib/http';
import { drainWhopQuietly } from '@/lib/whop';
import { exportBody } from '@/types/api';

// Returns a CSV of the selected drafts only if every one is approved at its current revision.
export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const { draftIds } = await parseBody(req, exportBody);
  const csv = await exportApproved(getSql(), access.workspace.id, draftIds, access.user.id);
  after(drainWhopQuietly);
  return new Response(csv, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="nappr-approved-outreach-${new Date().toISOString().slice(0, 10)}.csv"` },
  });
});
