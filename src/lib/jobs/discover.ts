// Market discovery job: bounded public-source searches -> stored evidence ->
// grounded candidate extraction -> identity resolution + leads via the shared ingest pipeline.
import { z } from 'zod';
import { collectEvidence, safeMessage } from '../ai/evidence';
import { extractCandidates, type Candidate } from '../ai/schemas';
import { ingestObservations, recomputeHotel, sourceKeyFor } from '../db/ingest';
import { LIMITS } from '../env';
import { getProviders, type Providers } from '../sources/capability';
import type { JobContext, JobHandler, JobResult } from '../../types/contracts';
import { MARKET_LABELS, MARKETS, SOURCE_CODES, sourceObservationSchema, type CoverageMeta, type HotelResearch, type SourceObservation } from '../../types/domain';

const scopeSchema = z.object({
  market: z.enum(MARKETS),
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(LIMITS.maxCandidatesPerRun).optional(),
});

const DEMAND: Record<string, string> = {
  midtown: 'Times Square and Grand Central',
  penn_station: 'Penn Station and Madison Square Garden',
  financial_district: 'Wall Street and the World Trade Center',
  jfk: 'JFK Airport',
  laguardia: 'LaGuardia Airport',
  other_nyc: 'New York City',
};

export function discoveryQueries(market: keyof typeof MARKET_LABELS, extra?: string): string[] {
  const label = MARKET_LABELS[market];
  return [
    `day use hotel rooms ${label} New York`,
    `hotel "day rooms" OR "day use" near ${DEMAND[market]} ${label} NYC`,
    `independent boutique hotel near ${DEMAND[market]} ${label} New York official site`,
    `hotel daycation OR "day stay" packages ${label} New York`,
    ...(extra ? [`${extra} ${label} New York hotel`] : []),
  ].slice(0, LIMITS.maxQueriesPerRun);
}

function toObservation(c: Candidate, provenance: SourceObservation['provenance'], urlOf: (id: string) => string | null): SourceObservation | null {
  const o = sourceObservationSchema.safeParse({
    sourceCode: SOURCE_CODES.research,
    provenance,
    externalHotelId: null,
    hotelName: c.name,
    address: c.address,
    latitude: null,
    longitude: null,
    brand: c.brand,
    hotelClass: c.hotelClass,
    guestRating: c.guestRating,
    guestRatingScale: c.guestRatingScale,
    platform: c.platform ?? 'web',
    // day_room only when evidence shows a bookable day-use offer (direct or marketplace)
    productType: c.dayUse === 'direct' || c.dayUse === 'listed' ? 'day_room' : 'unknown',
    sourceUrl: c.listingUrl ?? c.identityEvidenceIds.map(urlOf).find(Boolean) ?? null,
    observedAt: new Date().toISOString(),
    offer: null,
  });
  return o.success ? o.data : null;
}

/** Exported with injectable providers for tests; production uses getProviders(). */
export async function discover(ctx: JobContext, deps?: Providers): Promise<JobResult> {
  const { sql, run } = ctx;
  const empty = { leadIds: [] as string[], hotelIds: [] as string[] };
  const fail = (error: string, providerMode: JobResult['providerMode'] = 'n/a'): JobResult => ({ status: 'failed', counts: {}, coverage: null, providerMode, result: empty, error });

  const scope = scopeSchema.safeParse(run.scope);
  if (!scope.success) return fail('Invalid discovery scope: a supported market is required');
  const { market, query } = scope.data;
  const limit = Math.min(scope.data.limit ?? LIMITS.maxCandidatesPerRun, LIMITS.maxCandidatesPerRun);

  let providers: Providers;
  try {
    providers = deps ?? getProviders();
  } catch (e) {
    await ctx.event('configure', 'error', safeMessage(e));
    return fail(safeMessage(e));
  }
  const { provider, llm, mode } = providers;
  await ctx.event('start', 'info', `Discovery for ${MARKET_LABELS[market]} using the ${mode} research provider (max ${limit} candidates)`);

  const coverage: CoverageMeta = {
    scope: `market:${market}`,
    sourcesAttempted: [SOURCE_CODES.research],
    sourcesSucceeded: [],
    observedAt: new Date().toISOString(),
    complete: false,
    limitations: [
      'Open-ended web search is not complete coverage of the market; hotels not returned are not evidence of absence.',
      'Search snippets are provisional evidence, not proof of current price or availability.',
      ...(mode === 'fixture' ? ['Synthetic fixture provider: results are demo data, not real-world evidence.'] : []),
    ],
    partialFailures: [],
  };

  let collected;
  try {
    collected = await collectEvidence(ctx, provider, { queries: discoveryQueries(market, query), perQuery: 8, maxResults: 30, maxFetch: 8, hotelId: null });
  } catch (e) {
    await ctx.event('search', 'error', safeMessage(e));
    return { ...fail(`Research provider failed: ${safeMessage(e)}`, mode), coverage };
  }
  coverage.partialFailures = collected.failures;
  const counts: Record<string, number> = { ...collected.counts, evidence: collected.items.length, candidates: 0 };
  if (!collected.items.length) return { status: 'failed', counts, coverage, providerMode: mode, result: empty, error: 'No usable public evidence was retrieved' };
  coverage.sourcesSucceeded = [SOURCE_CODES.research];
  const partial = (error: string): JobResult => ({ status: 'partial', counts, coverage, providerMode: mode, result: empty, error });

  let candidates: Candidate[];
  try {
    candidates = await extractCandidates(llm, { evidence: collected.items, marketLabel: MARKET_LABELS[market], limit });
  } catch (e) {
    await ctx.event('extract', 'error', safeMessage(e));
    return partial(`Evidence was stored but candidate extraction failed: ${safeMessage(e)}`);
  }
  counts.candidates = candidates.length;
  await ctx.event('extract', 'ok', `${candidates.length} evidence-backed hotel candidates extracted`);

  const urlById = new Map(collected.items.map((e) => [e.id, e.url]));
  const provenance = mode === 'fixture' ? 'synthetic' : 'public';
  const pairs = candidates.map((c) => ({ c, o: toObservation(c, provenance, (id) => urlById.get(id) ?? null) })).filter((p): p is { c: Candidate; o: SourceObservation } => !!p.o);
  if (!pairs.length) return { status: collected.failures.length ? 'partial' : 'succeeded', counts, coverage, providerMode: mode, result: empty };

  const ingest = await ingestObservations(sql, {
    workspaceId: run.workspaceId,
    runId: run.id,
    sourceCode: SOURCE_CODES.research,
    observations: pairs.map((p) => p.o),
    snapshot: null, // open-ended search: never diffed, never raises alerts
    defaultMarket: market,
  });
  Object.assign(counts, { hotelsCreated: ingest.hotelsCreated, hotelsMatched: ingest.hotelsMatched, matchesQueued: ingest.matchesQueued });

  // Attach evidence to the resolved hotels and record discovery-level indicators.
  const hotelIds = new Set<string>(ingest.hotelIds);
  const leadIds = new Set<string>(ingest.leadIds);
  for (const { c, o } of pairs) {
    const hotelId = ingest.hotelIdBySourceKey[sourceKeyFor(o)];
    if (!hotelId) continue; // match review pending: evidence stays linked to the run
    const evIds = [...new Set([...c.identityEvidenceIds, ...c.dayUseEvidenceIds])];
    await sql`update evidence set hotel_id = ${hotelId} where workspace_id = ${run.workspaceId} and run_id = ${run.id} and id in ${sql(evIds)} and hotel_id is null`;
    const research: HotelResearch = {
      dayUse: c.dayUse === 'none_found' ? { level: 'unknown', evidenceIds: [] } : { level: c.dayUse, evidenceIds: c.dayUseEvidenceIds },
      location: c.address ? { level: 'in_market', evidenceIds: c.identityEvidenceIds } : { level: 'unknown', evidenceIds: [] },
      access: { level: 'unknown', evidenceIds: [] },
      facts: [],
      limitations: ['Discovery-level evidence only. Run hotel research to verify day-use, location and contacts.'],
      researchedAt: new Date().toISOString(),
      runId: run.id,
    };
    // Never overwrite existing (possibly deeper or human-reviewed) research with discovery-level indicators.
    await sql`update hotels set research = ${sql.json(research as never)}, updated_at = now() where workspace_id = ${run.workspaceId} and id = ${hotelId} and research is null`;
    const { leadId } = await recomputeHotel(sql, run.workspaceId, hotelId);
    hotelIds.add(hotelId);
    leadIds.add(leadId);
  }
  counts.leads = leadIds.size;
  await ctx.event('ingest', 'ok', `${ingest.hotelsCreated} new hotels, ${ingest.hotelsMatched} matched to existing hotels, ${ingest.matchesQueued} queued for match review; ${leadIds.size} leads updated`);

  const incomplete = collected.failures.length > 0 || collected.deadlineHit;
  return {
    status: incomplete ? 'partial' : 'succeeded',
    counts,
    coverage,
    providerMode: mode,
    result: { leadIds: [...leadIds], hotelIds: [...hotelIds] },
    ...(incomplete ? { error: collected.deadlineHit ? 'Job deadline reached; partial results were saved' : 'Some searches or page retrievals failed; partial results were saved' } : {}),
  };
}

export const runDiscovery: JobHandler = (ctx) => discover(ctx);
