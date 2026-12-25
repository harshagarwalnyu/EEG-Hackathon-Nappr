// Outreach draft lifecycle. Approval always refers to the current saved
// revision; every edit or regeneration bumps the revision and clears approval. Export
// is authorized here, server-side, never by a UI filter. Nothing is ever sent.
import type { DraftItem } from '../../types/api';
import type { Provenance } from '../../types/domain';
import { toCsv } from '../csv';
import { ApiError } from '../http';
import { withTx, type Sql } from './client';
import { recordEvent } from './pipeline';

// Guests (demo visitors who are not signed in) may only see fictional contacts from the fixture research,
// never a person entered by hand or found by live research.
export const guestMaySee = (sql: Sql) => sql`(c.origin <> 'manual' and c.provenance = 'synthetic')`;
// A draft can repeat its recipient's details, so guests read it only when both text and recipient are known to be fictional.
// A draft without a contact stays hidden: the contact may have been a real person who was removed.
const DRAFT_SELECT = (sql: Sql, guest = false) => {
  const hide = guest ? sql`(d.generated_by <> 'fixture' or not coalesce(${guestMaySee(sql)}, false))` : sql`false`;
  return sql`
  select d.id, d.lead_id, l.hotel_id, h.name as hotel_name, d.contact_id,
    case when ${hide} then null else c.name end as contact_name, case when ${hide} then null else c.email end as contact_email,
    case when ${hide} then 'Hidden' else d.subject end as subject,
    case when ${hide} then 'Sign in to read this draft.' else d.body end as body, d.revision, d.status, d.approved_at, d.approved_revision, d.last_exported_at,
    d.evidence_ids, d.generated_by, h.provenance, d.updated_at
  from outreach_drafts d
  join leads l on l.id = d.lead_id
  join hotels h on h.id = l.hotel_id
  left join contacts c on c.id = d.contact_id`;
};

export async function listDrafts(sql: Sql, workspaceId: string, guest = false): Promise<DraftItem[]> {
  return (await sql`${DRAFT_SELECT(sql, guest)} where d.workspace_id = ${workspaceId} order by d.updated_at desc limit 200`) as unknown as DraftItem[];
}
export async function getDraft(sql: Sql, workspaceId: string, id: string): Promise<DraftItem> {
  const [d] = await sql`${DRAFT_SELECT(sql)} where d.workspace_id = ${workspaceId} and d.id = ${id}`;
  if (!d) throw new ApiError(404, 'not_found', 'Draft not found.');
  return d as unknown as DraftItem;
}
export async function getDraftForLead(sql: Sql, workspaceId: string, leadId: string, guest = false): Promise<DraftItem | null> {
  const [d] = await sql`${DRAFT_SELECT(sql, guest)} where d.workspace_id = ${workspaceId} and d.lead_id = ${leadId}`;
  return (d as unknown as DraftItem) ?? null;
}

const MAX_GENERATIONS_PER_HOUR = 30;

/** Cost guard. Counts the attempt before the LLM call, so failed and simultaneous requests use up quota too. */
export async function reserveGeneration(sql: Sql, workspaceId: string, userId: string): Promise<void> {
  await withTx(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`outreach.generate:${workspaceId}:${userId}`}, 0))`;
    const [{ n }] = await tx`select count(*)::int as n from audit_events
      where workspace_id = ${workspaceId} and actor = ${userId} and action = 'outreach.generate.attempt' and at > now() - interval '1 hour'`;
    if (n >= MAX_GENERATIONS_PER_HOUR) throw new ApiError(429, 'rate_limited', `Draft generation is limited to ${MAX_GENERATIONS_PER_HOUR} per hour per user.`, 'Edit the existing draft, or try again later.');
    await tx`insert into audit_events (workspace_id, actor, action, target_type) values (${workspaceId}, ${userId}, 'outreach.generate.attempt', 'outreach_drafts')`;
  });
}

/** New draft = revision 1. Regeneration replaces the text, bumps the revision and clears approval. */
export async function saveGeneratedDraft(
  sql: Sql,
  workspaceId: string,
  leadId: string,
  g: { subject: string; body: string; evidenceIds: string[]; contactId: string | null; generatedBy: 'llm' | 'fixture' },
): Promise<DraftItem> {
  const [row] = await sql`
    insert into outreach_drafts (workspace_id, lead_id, contact_id, subject, body, evidence_ids, generated_by)
    values (${workspaceId}, ${leadId}, ${g.contactId}, ${g.subject}, ${g.body}, ${sql.json(g.evidenceIds)}, ${g.generatedBy})
    on conflict (workspace_id, lead_id) do update set
      contact_id = excluded.contact_id, subject = excluded.subject, body = excluded.body,
      evidence_ids = excluded.evidence_ids, generated_by = excluded.generated_by,
      revision = outreach_drafts.revision + 1, status = 'draft',
      approved_by = null, approved_at = null, approved_revision = null, updated_at = now()
    returning id`;
  return getDraft(sql, workspaceId, row.id);
}

async function staleOrMissing(sql: Sql, workspaceId: string, id: string): Promise<never> {
  const [d] = await sql`select revision from outreach_drafts where workspace_id = ${workspaceId} and id = ${id}`;
  if (!d) throw new ApiError(404, 'not_found', 'Draft not found.');
  throw new ApiError(409, 'stale_revision', `This draft changed (now revision ${d.revision}).`, 'Reload the draft and review the latest revision.');
}

// Each transition is one conditional UPDATE on (id, revision): concurrent edit/approve cannot both win.
// An edit can add real names, so the text stops being 'fixture' text and guests can no longer read it.
export async function editDraft(sql: Sql, workspaceId: string, id: string, v: { subject: string; body: string; expectedRevision: number }) {
  const [row] = await sql`
    update outreach_drafts set subject = ${v.subject}, body = ${v.body}, generated_by = 'llm', revision = revision + 1, status = 'draft',
      approved_by = null, approved_at = null, approved_revision = null, updated_at = now()
    where workspace_id = ${workspaceId} and id = ${id} and revision = ${v.expectedRevision} returning id`;
  if (!row) await staleOrMissing(sql, workspaceId, id);
  return getDraft(sql, workspaceId, id);
}
/** Approval is recorded in the conversion ledger once per approved revision, in the same transaction. */
export async function approveDraft(sql: Sql, workspaceId: string, id: string, expectedRevision: number, userId: string) {
  await withTx(sql, async (tx) => {
    const [row] = await tx`
      update outreach_drafts d set status = 'approved', approved_by = ${userId}, approved_at = now(), approved_revision = revision, updated_at = now()
      from leads l
      where d.workspace_id = ${workspaceId} and d.id = ${id} and d.revision = ${expectedRevision} and l.id = d.lead_id
      returning d.lead_id, l.hotel_id, d.revision`;
    if (!row) await staleOrMissing(tx, workspaceId, id);
    await recordEvent(tx, workspaceId, {
      leadId: row.leadId, hotelId: row.hotelId, eventType: 'outreach_approved', actor: userId,
      dedupeKey: `outreach_approved:${id}:${row.revision}`, metadata: { draftId: id, revision: row.revision },
    });
  });
  return getDraft(sql, workspaceId, id);
}
export async function rejectDraft(sql: Sql, workspaceId: string, id: string, expectedRevision: number) {
  const [row] = await sql`
    update outreach_drafts set status = 'rejected', approved_by = null, approved_at = null, approved_revision = null, updated_at = now()
    where workspace_id = ${workspaceId} and id = ${id} and revision = ${expectedRevision} returning id`;
  if (!row) await staleOrMissing(sql, workspaceId, id);
  return getDraft(sql, workspaceId, id);
}

export const EXPORT_HEADERS = [
  'hotel_name', 'address', 'market', 'opportunity_types', 'score', 'score_coverage', 'contact_name', 'contact_title',
  'business_email', 'linkedin', 'business_contact_url', 'subject', 'body', 'evidence_urls', 'provenance', 'approved_at',
];

/** Export exactly the requested drafts, and only if every one is approved at its current revision. */
export async function exportApproved(sql: Sql, workspaceId: string, draftIds: string[], userId: string): Promise<string> {
  const ids = [...new Set(draftIds)];
  return withTx(sql, async (tx) => {
    const rows = await tx`
      select d.id, d.lead_id, l.hotel_id, d.status, d.revision, d.approved_revision, d.subject, d.body, d.approved_at, d.evidence_ids,
        h.name, h.address, h.market, h.provenance, l.score, l.coverage,
        c.name as contact_name, c.title as contact_title, c.email, c.linkedin_url, c.contact_route_url, c.provenance as contact_provenance,
        (select coalesce(string_agg(distinct o.type, '; '), '') from opportunities o where o.lead_id = l.id and o.status = 'open') as types,
        (select coalesce(string_agg(e.url, ' ; '), '') from evidence e
           where e.workspace_id = d.workspace_id and e.url is not null and d.evidence_ids ? e.id::text) as evidence_urls
      from outreach_drafts d
      join leads l on l.id = d.lead_id
      join hotels h on h.id = l.hotel_id
      left join contacts c on c.id = d.contact_id
      where d.workspace_id = ${workspaceId} and d.id in ${tx(ids)}
      for share of d`;
    if (rows.length !== ids.length) throw new ApiError(404, 'not_found', 'One or more selected drafts do not exist in this workspace.', 'Reload the outreach queue.');
    const blocked = rows.filter((r) => r.status !== 'approved' || r.approvedRevision !== r.revision);
    if (blocked.length) {
      throw new ApiError(409, 'not_approved', `${blocked.length} selected draft(s) are not approved at their current revision; nothing was exported.`, 'Approve the current revision of each draft, then export again.');
    }
    await tx`update outreach_drafts set last_exported_at = now() where workspace_id = ${workspaceId} and id in ${tx(ids)}`;
    await tx`insert into audit_events (workspace_id, actor, action, target_type, target_id, metadata)
      values (${workspaceId}, ${userId}, 'outreach.export', 'outreach_drafts', null, ${tx.json({ count: ids.length, draftIds: ids })})`;
    // one ledger event per exported draft, separate from approval
    for (const r of rows) {
      await recordEvent(tx, workspaceId, {
        leadId: r.leadId, hotelId: r.hotelId, eventType: 'outreach_exported', actor: userId, metadata: { draftId: r.id, revision: r.revision },
      });
    }
    const provenance = (r: (typeof rows)[number]): Provenance | string =>
      r.provenance === 'synthetic' || r.contactProvenance === 'synthetic' ? 'synthetic (demo data, not a real hotel or person)' : r.provenance;
    return toCsv([
      EXPORT_HEADERS,
      ...rows.map((r) => [
        r.name, r.address, r.market, r.types, r.score === null ? '' : Math.round(r.score), Math.round(r.coverage * 100) / 100,
        r.contactName, r.contactTitle, r.email, r.linkedinUrl, r.contactRouteUrl, r.subject, r.body, r.evidenceUrls,
        provenance(r), (r.approvedAt as Date).toISOString(),
      ]),
    ]);
  });
}
