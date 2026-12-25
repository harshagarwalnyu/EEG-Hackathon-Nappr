import { audit, requireWrite } from '@/lib/auth';
import { safeMessage } from '@/lib/ai/evidence';
import { generateOutreachDraft } from '@/lib/ai/outreach';
import { getSql } from '@/lib/db/client';
import { saveGeneratedDraft } from '@/lib/db/outreach';
import { ApiError, parseBody, route } from '@/lib/http';
import { requireResearchConfigured } from '@/lib/jobs/start';
import { generateDraftBody } from '@/types/api';

const MAX_GENERATIONS_PER_HOUR = 30;

// Generates (or regenerates) the single draft for a lead. Regeneration bumps the revision and clears approval.
export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const { leadId, contactId } = await parseBody(req, generateDraftBody);
  const sql = getSql();
  const ws = access.workspace.id;
  const [lead] = await sql`select id from leads where workspace_id = ${ws} and id = ${leadId}`;
  if (!lead) throw new ApiError(404, 'not_found', 'Lead not found in this workspace.');
  requireResearchConfigured();
  // Cost guard: each generation is an LLM call.
  const [{ n }] = await sql`select count(*)::int as n from audit_events
    where workspace_id = ${ws} and actor = ${access.user.id} and action = 'outreach.generate' and at > now() - interval '1 hour'`;
  if (n >= MAX_GENERATIONS_PER_HOUR) throw new ApiError(429, 'rate_limited', `Draft generation is limited to ${MAX_GENERATIONS_PER_HOUR} per hour per user.`, 'Edit the existing draft, or try again later.');
  let g;
  try {
    g = await generateOutreachDraft(sql, { workspaceId: ws, leadId, contactId: contactId ?? null });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error(`draft generation failed: ${e instanceof Error ? e.message : 'unknown'}`);
    throw new ApiError(502, 'generation_failed', `The draft could not be generated: ${safeMessage(e)}`, 'Retry, or run Research on the hotel first so there is sourced evidence to cite.');
  }
  const draft = await saveGeneratedDraft(sql, ws, leadId, g);
  await audit(ws, access.user.id, 'outreach.generate', 'outreach_drafts', draft.id, { revision: draft.revision });
  return Response.json(draft);
});
