// Read models for the API. Every query is scoped by the caller's workspace id.
import type {
  AlertItem, CompetitorsResponse, ContactItem, DashboardResponse, EvidenceItem, HotelDetailResponse, LeadRow, LeadsResponse,
  ListingItem, MatchItem, ObservationItem, OpportunityItem, RunDetail, RunSummary, SourceSummary,
} from '../../types/api';
import { LEAD_STATUSES, OPPORTUNITY_TYPES, type LeadStatus, type OpportunityType } from '../../types/domain';
import { ApiError } from '../http';
import type { Sql } from './client';
import { loadComparisons } from './ingest';
import { getDraftForLead, guestMaySee } from './outreach';
import { hotelLifecycle } from './pipeline';

export const INVENTORY_CAVEAT =
  'Compared only against the supplied partner inventory (HotelsByDay integration feed, incl. some BYHOURS supply). ' +
  'That feed is not confirmed to be Nappr’s complete coverage, so “not found” does not prove the hotel is absent from Nappr, ' +
  'and its rates are partner-sourced observations, not Nappr retail prices.';
export const COVERAGE_WARNING =
  'Competitor coverage is incomplete: it contains only imported/manual observations and open-ended research. ' +
  'A missing listing, rate or time slot is “not observed”, never proof that it does not exist or is unavailable.';

const RUN_COLS = (sql: Sql) => sql`id, job_type, status, scope, provider_mode, counts, error, attempt, retry_of, created_at, started_at, finished_at`;

const alertSelect = (sql: Sql) => sql`
  select a.id, a.event_type, a.summary, a.proposed_action, a.severity, a.state, a.provenance, a.created_at,
    a.hotel_id, h.name as hotel_name, a.lead_id, a.run_id, a.before, a.after
  from alerts a join hotels h on h.id = a.hotel_id`;

const oppSelect = (sql: Sql) => sql`
  select o.id, o.type, o.status, o.label, o.details, o.provenance, o.first_observed_at, o.last_observed_at,
    o.hotel_id, h.name as hotel_name, o.lead_id, h.market
  from opportunities o join hotels h on h.id = o.hotel_id`;

export async function listSources(sql: Sql, ws: string): Promise<SourceSummary[]> {
  return (await sql`
    select s.code, s.name, s.role, s.provenance, s.permission_state, s.coverage_notes,
      count(l.id)::int as listing_count, max(l.last_observed_at) as last_observed_at
    from sources s left join listings l on l.source_id = s.id
    where s.workspace_id = ${ws} group by s.id order by s.role, s.name`) as unknown as SourceSummary[];
}

export async function listAlerts(sql: Sql, ws: string, state?: string): Promise<AlertItem[]> {
  return (await sql`${alertSelect(sql)} where a.workspace_id = ${ws}
    and ${state ? sql`a.state = ${state}` : sql`a.state <> 'dismissed'`}
    order by a.created_at desc, a.id limit 100`) as unknown as AlertItem[];
}

export async function dashboard(sql: Sql, ws: string): Promise<DashboardResponse> {
  const [[c], byStatus, byType, sources, [lastRun], [lastOk], recent, alerts] = await Promise.all([
    sql`select
      (select count(*)::int from hotels where workspace_id = ${ws}) as hotels,
      (select count(*)::int from leads where workspace_id = ${ws}) as leads,
      (select count(*)::int from opportunities where workspace_id = ${ws} and status = 'open') as opportunities_open,
      (select count(*)::int from match_candidates where workspace_id = ${ws} and resolution = 'pending') as pending_matches,
      (select count(*)::int from outreach_drafts where workspace_id = ${ws} and status = 'draft') as drafts_awaiting_approval,
      (select count(*)::int from outreach_drafts where workspace_id = ${ws} and status = 'approved') as drafts_approved,
      (select count(*)::int from alerts where workspace_id = ${ws} and state = 'new') as alerts_new,
      (select count(distinct hotel_id)::int from contacts where workspace_id = ${ws} and name is not null) as contacts_named,
      (select count(distinct hotel_id)::int from contacts c where workspace_id = ${ws} and name is null
         and (email is not null or contact_route_url is not null)
         and not exists (select 1 from contacts n where n.hotel_id = c.hotel_id and n.name is not null)) as contact_routes`,
    sql`select status, count(*)::int as n from leads where workspace_id = ${ws} group by status`,
    sql`select type, count(*)::int as n from opportunities where workspace_id = ${ws} and status = 'open' group by type`,
    listSources(sql, ws),
    sql`select ${RUN_COLS(sql)} from runs where workspace_id = ${ws} order by created_at desc limit 1`,
    sql`select max(finished_at) as at from runs where workspace_id = ${ws} and status = 'succeeded'
          and job_type in ('discover', 'refresh', 'import_competitor', 'import_inventory')`,
    sql`${oppSelect(sql)} where o.workspace_id = ${ws} and o.status = 'open' order by o.last_observed_at desc, o.id limit 8`,
    listAlerts(sql, ws),
  ]);
  const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  const leadsByStatus = zero<LeadStatus>(LEAD_STATUSES);
  for (const r of byStatus) leadsByStatus[r.status as LeadStatus] = r.n;
  const opportunitiesByType = zero<OpportunityType>(OPPORTUNITY_TYPES);
  for (const r of byType) opportunitiesByType[r.type as OpportunityType] = r.n;
  return {
    counts: {
      hotels: c.hotels, leads: c.leads, leadsByStatus, opportunitiesOpen: c.opportunitiesOpen, opportunitiesByType,
      pendingMatches: c.pendingMatches, draftsAwaitingApproval: c.draftsAwaitingApproval, draftsApproved: c.draftsApproved,
      alertsNew: c.alertsNew, contactsNamed: c.contactsNamed, contactRoutes: c.contactRoutes,
    },
    sources,
    lastRun: (lastRun as unknown as RunSummary) ?? null,
    lastSuccessfulCollectionAt: lastOk?.at ?? null,
    recentOpportunities: recent as unknown as OpportunityItem[],
    alerts,
  };
}

export interface LeadFilters {
  market?: string; type?: string; status?: string; minScore?: number; minCoverage?: number; contact?: string;
  sort: 'score' | 'updated' | 'name'; page: number; pageSize: number;
}
export async function listLeads(sql: Sql, ws: string, f: LeadFilters): Promise<LeadsResponse> {
  const base = sql`
    with rows as (
      select l.id, l.hotel_id, h.name as hotel_name, h.address, h.market, l.status, l.score, l.coverage,
        h.quality_state, h.quality_reason, h.provenance, l.updated_at, l.pipeline_stage,
        coalesce((select array_agg(distinct o.type) from opportunities o where o.lead_id = l.id and o.status = 'open'), '{}') as opportunity_types,
        coalesce((select array_agg(distinct s.code) from listings li join sources s on s.id = li.source_id where li.hotel_id = h.id), '{}') as sources,
        case
          when exists (select 1 from contacts c where c.hotel_id = h.id and c.name is not null) then 'named_contact'
          when exists (select 1 from contacts c where c.hotel_id = h.id and (c.email is not null or c.contact_route_url is not null or c.linkedin_url is not null)) then 'business_route'
          else 'none' end as contact_state,
        (select d.status from outreach_drafts d where d.lead_id = l.id) as draft_status,
        exists (select 1 from match_candidates m where m.workspace_id = l.workspace_id and m.resolution = 'pending'
                  and m.candidates @> jsonb_build_array(jsonb_build_object('hotelId', h.id::text))) as pending_match
      from leads l join hotels h on h.id = l.hotel_id
      where l.workspace_id = ${ws}
    )
    select * from rows where true
      ${f.market ? sql`and market = ${f.market}` : sql``}
      ${f.status ? sql`and status = ${f.status}` : sql``}
      ${f.type ? sql`and ${f.type} = any(opportunity_types)` : sql``}
      ${f.minScore !== undefined ? sql`and score >= ${f.minScore}` : sql``}
      ${f.minCoverage !== undefined ? sql`and coverage >= ${f.minCoverage}` : sql``}
      ${f.contact ? sql`and contact_state = ${f.contact}` : sql``}`;
  // Evidence-poor leads (coverage < 0.75) and unscored leads always rank after well-covered ones.
  const order =
    f.sort === 'name' ? sql`hotel_name, id`
    : f.sort === 'updated' ? sql`updated_at desc, id`
    : sql`(coverage >= 0.75) desc, score desc nulls last, hotel_name, id`;
  const [[{ total }], leads] = await Promise.all([
    sql`select count(*)::int as total from (${base}) t`,
    sql`select * from (${base}) t order by ${order} limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`,
  ]);
  return { leads: leads as unknown as LeadRow[], total, page: f.page, pageSize: f.pageSize };
}

const obsSelect = (sql: Sql) => sql`
  select ro.id, ro.listing_id, l.hotel_id, coalesce(h.name, l.observed_name) as hotel_name, s.code as source_code,
    ro.service_date, ro.check_in_utc, ro.check_out_utc, ro.room_category, ro.fee_basis, ro.price_cents, ro.currency,
    ro.availability, ro.observed_at, l.provenance
  from rate_observations ro
  join listings l on l.id = ro.listing_id
  join sources s on s.id = l.source_id
  left join hotels h on h.id = l.hotel_id`;
// newest snapshot that has offers for the listing
const latestSnapshot = (sql: Sql) => sql`
  ro.snapshot_id = (select r2.snapshot_id from rate_observations r2 join snapshots sn on sn.id = r2.snapshot_id
                    where r2.listing_id = l.id order by sn.observed_at desc limit 1)`;

export async function hotelDetail(sql: Sql, ws: string, hotelId: string, guest = false): Promise<HotelDetailResponse> {
  const [hotel] = await sql`
    select id, name, address, latitude, longitude, market, brand, property_class, guest_rating, guest_rating_scale,
      quality_state, quality_reason, provenance, updated_at,
      ${guest ? sql`case when exists (select 1 from evidence e where e.workspace_id = ${ws} and e.hotel_id = ${hotelId} and e.provenance <> 'synthetic') then null else research end` : sql`research`} as research
    from hotels where workspace_id = ${ws} and id = ${hotelId}`;
  if (!hotel) throw new ApiError(404, 'not_found', 'Hotel not found in this workspace.', 'Return to Opportunities.');
  const [[lead], opportunities, listings, observations, evidence, contacts, alerts, runs, [pm], comparisons, lifecycle] = await Promise.all([
    sql`select id, status, score, coverage, components, updated_at, pipeline_stage, pipeline_stage_at from leads where workspace_id = ${ws} and hotel_id = ${hotelId}`,
    sql`${oppSelect(sql)} where o.workspace_id = ${ws} and o.hotel_id = ${hotelId} order by (o.status = 'open') desc, o.last_observed_at desc`,
    sql`select l.id, s.code as source_code, s.name as source_name, s.role as source_role, l.platform, l.product_type, l.source_url,
          l.observed_name, l.observed_address, l.provenance, l.first_observed_at, l.last_observed_at
        from listings l join sources s on s.id = l.source_id
        where l.workspace_id = ${ws} and l.hotel_id = ${hotelId} order by s.role, s.name`,
    sql`${obsSelect(sql)} where l.workspace_id = ${ws} and l.hotel_id = ${hotelId} and ${latestSnapshot(sql)}
        order by ro.service_date, ro.check_in_utc, s.code limit 300`,
    sql`select e.id, e.url, e.title, e.excerpt, e.observed_at, e.verification_state, e.provenance, s.code as source_code, e.run_id
        from evidence e left join sources s on s.id = e.source_id
        where e.workspace_id = ${ws} and e.hotel_id = ${hotelId} ${guest ? sql`and e.provenance = 'synthetic'` : sql``} order by e.observed_at desc limit 100`,
    sql`select id, name, title, email, linkedin_url, contact_route_url, verification_state, evidence_ids, origin, provenance, checked_at
        from contacts c where workspace_id = ${ws} and hotel_id = ${hotelId} ${guest ? sql`and ${guestMaySee(sql)}` : sql``} order by (name is not null) desc, checked_at desc`,
    sql`${alertSelect(sql)} where a.workspace_id = ${ws} and a.hotel_id = ${hotelId} order by a.created_at desc limit 50`,
    sql`select ${RUN_COLS(sql)} from runs where workspace_id = ${ws} and job_type = 'research' and scope->>'hotelId' = ${hotelId}
        order by created_at desc limit 10`,
    sql`select count(*)::int as n from match_candidates m where m.workspace_id = ${ws} and m.resolution = 'pending'
          and m.candidates @> jsonb_build_array(jsonb_build_object('hotelId', ${hotelId}::text))`,
    loadComparisons(sql, ws, hotelId),
    hotelLifecycle(sql, ws, hotelId, guest),
  ]);
  return {
    hotel: hotel as unknown as HotelDetailResponse['hotel'],
    lead: (lead as unknown as HotelDetailResponse['lead']) ?? null,
    lifecycle,
    opportunities: opportunities as unknown as OpportunityItem[],
    listings: listings as unknown as ListingItem[],
    observations: observations as unknown as ObservationItem[],
    comparisons,
    evidence: evidence as unknown as EvidenceItem[],
    contacts: contacts as unknown as ContactItem[],
    draft: lead ? await getDraftForLead(sql, ws, lead.id, guest) : null,
    alerts: alerts as unknown as AlertItem[],
    runs: runs as unknown as RunSummary[],
    pendingMatches: pm.n,
    inventoryCaveat: INVENTORY_CAVEAT,
  };
}

export async function listRuns(sql: Sql, ws: string, limit = 50): Promise<RunSummary[]> {
  return (await sql`select ${RUN_COLS(sql)} from runs where workspace_id = ${ws} order by created_at desc limit ${limit}`) as unknown as RunSummary[];
}
export async function runDetail(sql: Sql, ws: string, id: string): Promise<RunDetail> {
  const [run] = await sql`select ${RUN_COLS(sql)}, coverage, result from runs where workspace_id = ${ws} and id = ${id}`;
  if (!run) throw new ApiError(404, 'not_found', 'Run not found.', 'Return to Runs.');
  const hotelIds: string[] = run.result?.hotelIds ?? [];
  const [events, resultHotels] = await Promise.all([
    sql`select id, at, stage, status, message from run_events where workspace_id = ${ws} and run_id = ${id} order by id`,
    hotelIds.length
      ? sql`select id as hotel_id, name as hotel_name from hotels where workspace_id = ${ws} and id in ${sql(hotelIds)} order by name`
      : Promise.resolve([]),
  ]);
  return { ...(run as unknown as RunDetail), events: events as unknown as RunDetail['events'], resultHotels: resultHotels as unknown as RunDetail['resultHotels'] };
}

export async function listMatches(sql: Sql, ws: string): Promise<MatchItem[]> {
  const rows = await sql`
    select m.id, s.code as source_code, s.name as source_name, m.incoming, m.candidates, m.created_at
    from match_candidates m join sources s on s.id = m.source_id
    where m.workspace_id = ${ws} and m.resolution = 'pending' order by m.created_at, m.id limit 100`;
  const ids = [...new Set(rows.flatMap((r) => (r.candidates as { hotelId: string }[]).map((c) => c.hotelId)))];
  const hotels = ids.length ? await sql`select id, name, address, market from hotels where workspace_id = ${ws} and id in ${sql(ids)}` : [];
  const byId = new Map(hotels.map((h) => [h.id, h]));
  return rows.map((r) => ({
    id: r.id, sourceCode: r.sourceCode, sourceName: r.sourceName, incoming: r.incoming, createdAt: r.createdAt,
    candidates: (r.candidates as { hotelId: string; score: number; reasons: string[] }[])
      .filter((c) => byId.has(c.hotelId))
      .map((c) => ({ ...c, hotelName: byId.get(c.hotelId)!.name, address: byId.get(c.hotelId)!.address, market: byId.get(c.hotelId)!.market })),
  })) as unknown as MatchItem[];
}

export async function competitors(sql: Sql, ws: string, f: { source?: string; market?: string; date?: string }): Promise<CompetitorsResponse> {
  const [sources, listings, observations] = await Promise.all([
    listSources(sql, ws),
    sql`select l.id as listing_id, l.hotel_id, coalesce(h.name, l.observed_name) as hotel_name, ld.id as lead_id, s.code as source_code,
          l.platform, h.market, (l.hotel_id is null) as pending_match, l.provenance, l.first_observed_at, l.last_observed_at
        from listings l join sources s on s.id = l.source_id
        left join hotels h on h.id = l.hotel_id left join leads ld on ld.hotel_id = h.id
        where l.workspace_id = ${ws} and s.role <> 'supplied_inventory'
          ${f.source ? sql`and s.code = ${f.source}` : sql``} ${f.market ? sql`and h.market = ${f.market}` : sql``}
        order by s.code, hotel_name limit 500`,
    sql`${obsSelect(sql)} where l.workspace_id = ${ws} and ${latestSnapshot(sql)}
          ${f.source ? sql`and s.code = ${f.source}` : sql``} ${f.market ? sql`and h.market = ${f.market}` : sql``}
          ${f.date ? sql`and ro.service_date = ${f.date}` : sql``}
        order by ro.service_date, hotel_name, s.code, ro.check_in_utc limit 500`,
  ]);
  return {
    sources,
    listings: listings as unknown as CompetitorsResponse['listings'],
    observations: observations as unknown as ObservationItem[],
    coverageWarning: COVERAGE_WARNING,
  };
}
