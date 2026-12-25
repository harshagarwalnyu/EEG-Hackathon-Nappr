import { after } from 'next/server';
import { requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { transitionStage } from '@/lib/db/pipeline';
import { parseBody, route, uuidParam } from '@/lib/http';
import { drainWhopQuietly } from '@/lib/whop';
import { stageBody } from '@/types/api';

// Move a lead through the partnership pipeline. The transition, its ledger event and audit row
// commit together; publishing to Whop (when enabled) happens after the response and cannot fail this.
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const { stage, expectedStage } = await parseBody(req, stageBody);
  const result = await transitionStage(getSql(), access.workspace.id, id, stage, access.user.id, { expectedStage });
  after(drainWhopQuietly);
  return Response.json(result);
});
