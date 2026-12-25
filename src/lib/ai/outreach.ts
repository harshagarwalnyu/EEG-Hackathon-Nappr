// Outreach draft generation. Returns text only; the caller persists the draft
// and owns the revision/approval lifecycle. Nothing here sends email.
import type { GenerateOutreachDraft } from '../../types/contracts';
import { MARKET_LABELS, type Market } from '../../types/domain';
import { getProviders, type Providers } from '../sources/capability';
import type { Sql } from '../db/client';
import type { EvidenceItem } from './prompts';
import { draftOutreach } from './schemas';

/** Exported with injectable providers for tests; production uses getProviders(). */
export async function generateDraft(sql: Sql, input: Parameters<GenerateOutreachDraft>[1], deps?: Providers): ReturnType<GenerateOutreachDraft> {
  const ws = input.workspaceId;
  const [row] = await sql`
    select h.id, h.name, h.address, h.market, h.provenance
    from leads l join hotels h on h.workspace_id = l.workspace_id and h.id = l.hotel_id
    where l.workspace_id = ${ws} and l.id = ${input.leadId}`;
  if (!row) throw new Error('Lead not found in this workspace');
  const { llm } = deps ?? getProviders(); // throws ProviderError('not_configured'): no silent fixture fallback

  // Addressee: the requested contact, else the best sourced named contact. Only a sourced,
  // named person is greeted by name; anything else gets a neutral greeting.
  const contacts = await sql`
    select id, name, title, verification_state from contacts
    where workspace_id = ${ws} and hotel_id = ${row.id} ${input.contactId ? sql`and id = ${input.contactId}` : sql``}
    order by (name is not null and verification_state = 'sourced') desc, (email is not null) desc, checked_at desc
    limit 1`;
  const contact = contacts[0];
  const greetable = contact?.name && contact.verificationState === 'sourced' ? { name: contact.name as string, title: contact.title as string | null } : null;

  // Only sourced, non-private evidence is sent to the model; private partner data never is.
  const rows = await sql`
    select id, url, title, excerpt from evidence
    where workspace_id = ${ws} and hotel_id = ${row.id} and verification_state = 'sourced' and provenance <> 'private_partner'
    order by observed_at desc limit 8`;
  const evidence: EvidenceItem[] = rows.map((e, i) => ({ id: e.id, ref: `E${i + 1}`, url: e.url, title: e.title, text: e.excerpt, verification: 'sourced' }));

  const draft = await draftOutreach(llm, {
    evidence,
    hotel: { name: row.name, address: row.address, marketLabel: MARKET_LABELS[row.market as Market] },
    contact: greetable,
  });
  return { ...draft, contactId: contact?.id ?? null, generatedBy: llm.mode === 'fixture' ? 'fixture' : 'llm', provenance: row.provenance };
}

export const generateOutreachDraft: GenerateOutreachDraft = (sql, input) => generateDraft(sql, input);
