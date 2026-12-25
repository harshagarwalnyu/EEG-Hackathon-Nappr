// Hotel research + contact enrichment job. Only the public hotel name and
// location leave the system; rates, scores and inventory status are never sent.
import { z } from 'zod';
import { collectEvidence, safeMessage } from '../ai/evidence';
import { researchHotel, type ResearchOutput } from '../ai/schemas';
import { recomputeHotel } from '../db/ingest';
import { getProviders, type Providers } from '../sources/capability';
import type { JobContext, JobHandler, JobResult } from '../../types/contracts';
import { MARKET_LABELS, SOURCE_CODES, type CoverageMeta, type HotelResearch, type Market } from '../../types/domain';

export function researchQueries(name: string): string[] {
  const n = `"${name}"`;
  return [
    `${n} New York hotel official site`,
    `${n} "day use" OR "day rooms" OR daycation`,
    `${n} "general manager"`,
    `${n} "director of sales" OR "director of revenue"`,
    `${n} hotel owner OR "management company"`,
    `${n} sales contact OR partnerships`,
  ];
}

/** name+title identify a person; an unnamed route is identified by where it leads. */
export function contactDedupeKey(c: { name: string | null; title: string | null; email: string | null; linkedinUrl: string | null; contactRouteUrl: string | null }): string {
  const l = (s: string | null) => (s ?? '').toLowerCase().trim();
  return `${l(c.name)}|${l(c.title)}|${c.name ? '' : l(c.contactRouteUrl ?? c.email ?? c.linkedinUrl)}`;
}

/** Exported with injectable providers for tests; production uses getProviders(). */
export async function research(ctx: JobContext, deps?: Providers): Promise<JobResult> {
  const { sql, run } = ctx;
  const ws = run.workspaceId;
  const empty = { leadIds: [] as string[], hotelIds: [] as string[] };
  const fail = (error: string, providerMode: JobResult['providerMode'] = 'n/a'): JobResult => ({ status: 'failed', counts: {}, coverage: null, providerMode, result: empty, error });

  const scope = z.object({ hotelId: z.string().uuid() }).safeParse(run.scope);
  if (!scope.success) return fail('Invalid research scope: hotelId is required');
  const hotelId = scope.data.hotelId;
  const [hotel] = await sql`select id, name, address, market from hotels where workspace_id = ${ws} and id = ${hotelId}`;
  if (!hotel) return fail('Hotel not found in this workspace');

  let providers: Providers;
  try {
    providers = deps ?? getProviders();
  } catch (e) {
    await ctx.event('configure', 'error', safeMessage(e));
    return fail(safeMessage(e));
  }
  const { provider, llm, mode } = providers;
  const result = { leadIds: [] as string[], hotelIds: [hotelId] };
  const coverage: CoverageMeta = {
    scope: `hotel:${hotelId}`,
    sourcesAttempted: [SOURCE_CODES.research],
    sourcesSucceeded: [],
    observedAt: new Date().toISOString(),
    complete: false,
    limitations: [
      'Open-ended web research; a missing fact or contact is not evidence that none exists.',
      'A sourced email is not deliverability-verified.',
      ...(mode === 'fixture' ? ['Synthetic fixture provider: results are demo data, not real-world evidence.'] : []),
    ],
    partialFailures: [],
  };

  // Human dispositions (ready/contacted/dismissed) are never touched; only new <-> researching.
  await sql`update leads set status = 'researching', updated_at = now() where workspace_id = ${ws} and hotel_id = ${hotelId} and status = 'new'`;
  await ctx.event('start', 'info', `Researching ${hotel.name} using the ${mode} research provider`);
  try {
    let collected;
    try {
      collected = await collectEvidence(ctx, provider, { queries: researchQueries(hotel.name), perQuery: 6, maxResults: 24, maxFetch: 6, hotelId });
    } catch (e) {
      await ctx.event('search', 'error', safeMessage(e));
      return { ...fail(`Research provider failed: ${safeMessage(e)}`, mode), coverage, result };
    }
    coverage.partialFailures = collected.failures;
    const counts: Record<string, number> = { ...collected.counts, evidence: collected.items.length, contacts: 0, namedContacts: 0, facts: 0 };
    if (!collected.items.length) return { status: 'failed', counts, coverage, providerMode: mode, result, error: 'No usable public evidence was retrieved' };
    coverage.sourcesSucceeded = [SOURCE_CODES.research];

    let out: ResearchOutput;
    try {
      out = await researchHotel(llm, {
        evidence: collected.items,
        hotel: { name: hotel.name, address: hotel.address, marketLabel: MARKET_LABELS[hotel.market as Market] },
      });
    } catch (e) {
      await ctx.event('extract', 'error', safeMessage(e));
      return { status: 'partial', counts, coverage, providerMode: mode, result, error: `Evidence was stored but research extraction failed: ${safeMessage(e)}` };
    }

    const record: HotelResearch = { ...out.research, researchedAt: new Date().toISOString(), runId: run.id };
    await sql`update hotels set research = ${sql.json(record as never)}, updated_at = now() where workspace_id = ${ws} and id = ${hotelId}`;
    const provenance = mode === 'fixture' ? 'synthetic' : 'public';
    for (const c of out.contacts) {
      // Manual (human-entered or corrected) contacts are authoritative and never overwritten.
      await sql`
        insert into contacts (workspace_id, hotel_id, name, title, email, linkedin_url, contact_route_url, verification_state, evidence_ids, origin, provenance, dedupe_key, checked_at)
        values (${ws}, ${hotelId}, ${c.name}, ${c.title}, ${c.email}, ${c.linkedinUrl}, ${c.contactRouteUrl}, ${c.verificationState},
                ${sql.json(c.evidenceIds)}, 'research', ${provenance}, ${contactDedupeKey(c)}, now())
        on conflict (workspace_id, hotel_id, dedupe_key) do update set
          email = excluded.email, linkedin_url = excluded.linkedin_url, contact_route_url = excluded.contact_route_url,
          verification_state = excluded.verification_state, evidence_ids = excluded.evidence_ids, provenance = excluded.provenance, checked_at = now()
        where contacts.origin <> 'manual'`;
    }
    counts.contacts = out.contacts.length;
    counts.namedContacts = out.contacts.filter((c) => c.name).length;
    counts.facts = out.research.facts.length;
    await ctx.event('extract', 'ok', `${counts.facts} sourced facts; ${counts.namedContacts} named contacts and ${counts.contacts - counts.namedContacts} business contact routes`);

    const { leadId } = await recomputeHotel(sql, ws, hotelId);
    result.leadIds = [leadId];
    await ctx.event('score', 'ok', 'Lead score and opportunities recomputed from stored evidence');

    const incomplete = collected.failures.length > 0 || collected.deadlineHit;
    return {
      status: incomplete ? 'partial' : 'succeeded',
      counts,
      coverage,
      providerMode: mode,
      result,
      ...(incomplete ? { error: collected.deadlineHit ? 'Job deadline reached; partial results were saved' : 'Some searches or page retrievals failed; partial results were saved' } : {}),
    };
  } finally {
    // researching -> ready when any contact or business route exists, else back to new.
    await sql`
      update leads set updated_at = now(),
        status = case when exists (select 1 from contacts c where c.workspace_id = ${ws} and c.hotel_id = ${hotelId}) then 'ready' else 'new' end
      where workspace_id = ${ws} and hotel_id = ${hotelId} and status = 'researching'`;
  }
}

export const runResearch: JobHandler = (ctx) => research(ctx);
