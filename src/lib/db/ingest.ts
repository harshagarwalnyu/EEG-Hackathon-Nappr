// Persistence pipeline for normalized observations (W1): identity resolution, listings, snapshots,
// rate observations, lead/opportunity recompute and snapshot diff -> alerts. Idempotent: replaying
// the same collection inserts nothing and raises no new alerts.
import type {
  IngestObservations,
  RecomputeHotel,
  ResolveMatch,
  SourceKeyFor,
  UnmatchListing,
} from '../../types/contracts';
import { MARKETS, type ComparisonRow, type Market, type Provenance, type SourceObservation, type SourceRole } from '../../types/domain';
import { compareOffers, type Offer } from '../domain/comparison';
import { diffSnapshots, offerKey, type Change, type SnapOffer, type SnapshotView } from '../domain/diff';
import { fingerprint } from '../domain/fingerprint';
import { assignMarket } from '../domain/markets';
import { matchHotel, scoreCandidate, type MatchRecord } from '../domain/matching';
import { normalizeAddress, normalizeName, nyTime, usd } from '../domain/normalize';
import { detectOpportunities, LABELS, opportunityFingerprint, type OppListing } from '../domain/opportunities';
import { screenQuality } from '../domain/quality';
import { scoreLead } from '../domain/scoring';
import { withTx, type Sql } from './client';

/** Expected, user-correctable failure. `code` is stable for API error mapping. */
export class DomainError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export const sourceKeyFor: SourceKeyFor = (o) =>
  o.externalHotelId ?? `h:${fingerprint(normalizeName(o.hotelName), normalizeAddress(o.address)).slice(0, 32)}`;

/** What we keep about an incoming record for matching, review and "keep separate". Stored in match_candidates.incoming. */
interface Incoming extends MatchRecord {
  platform: string;
  sourceUrl: string | null;
  brand: string | null;
  hotelClass: number | null;
  guestRating: number | null;
  guestRatingScale: number | null;
  provenance: Provenance;
  defaultMarket: string | null;
}
interface SourceRow {
  id: string;
  code: string;
  name: string;
  role: SourceRole;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const isoOrNull = (d: Date | string | null) => (d == null ? null : iso(d));
const validMarket = (m: string | null | undefined): Market | null => ((MARKETS as readonly string[]).includes(m ?? '') ? (m as Market) : null);

async function getSource(sql: Sql, workspaceId: string, code: string): Promise<SourceRow> {
  const [s] = await sql<SourceRow[]>`select id, code, name, role from sources where workspace_id = ${workspaceId} and code = ${code}`;
  if (!s) throw new DomainError('unknown_source', `Source "${code}" is not registered for this workspace`);
  return s;
}

async function createHotel(sql: Sql, workspaceId: string, inc: Incoming): Promise<string> {
  const q = screenQuality({ name: inc.name, propertyClass: inc.hotelClass, guestRating: inc.guestRating, guestRatingScale: inc.guestRatingScale });
  const [h] = await sql`insert into hotels ${sql({
    workspaceId,
    name: inc.name,
    normalizedName: normalizeName(inc.name),
    address: inc.address,
    normalizedAddress: normalizeAddress(inc.address),
    latitude: inc.latitude,
    longitude: inc.longitude,
    market: inc.latitude != null && inc.longitude != null ? assignMarket(inc.latitude, inc.longitude) : (validMarket(inc.defaultMarket) ?? 'other_nyc'),
    brand: inc.brand,
    propertyClass: inc.hotelClass,
    guestRating: inc.guestRating,
    guestRatingScale: inc.guestRatingScale,
    qualityState: q.state,
    qualityReason: q.reason,
    provenance: inc.provenance,
  })} returning id`;
  return h.id;
}

/** Fill facts the canonical hotel is missing from a newly matched record. Never overwrites known values. */
async function enrichHotel(sql: Sql, workspaceId: string, hotelId: string, inc: Incoming) {
  const [h] = await sql`select * from hotels where id = ${hotelId} and workspace_id = ${workspaceId}`;
  const patch: Record<string, unknown> = {};
  if (!h.address && inc.address) Object.assign(patch, { address: inc.address, normalizedAddress: normalizeAddress(inc.address) });
  if (h.latitude == null && inc.latitude != null && inc.longitude != null)
    Object.assign(patch, { latitude: inc.latitude, longitude: inc.longitude, market: assignMarket(inc.latitude, inc.longitude) });
  if (!h.brand && inc.brand) patch.brand = inc.brand;
  if (h.propertyClass == null && inc.hotelClass != null) patch.propertyClass = inc.hotelClass;
  if (h.guestRating == null && inc.guestRating != null) Object.assign(patch, { guestRating: inc.guestRating, guestRatingScale: inc.guestRatingScale });
  if (!Object.keys(patch).length) return;
  const merged = { ...h, ...patch };
  const q = screenQuality({ name: h.name, propertyClass: merged.propertyClass, guestRating: merged.guestRating, guestRatingScale: merged.guestRatingScale });
  await sql`update hotels set ${sql({ ...patch, qualityState: q.state, qualityReason: q.reason, updatedAt: new Date() })} where id = ${hotelId}`;
}

// ---------------------------------------------------------------- ingest

export const ingestObservations: IngestObservations = (sql, input) =>
  withTx(sql, async (tx) => {
    const ws = input.workspaceId;
    const source = await getSource(tx, ws, input.sourceCode);
    const result = {
      hotelsCreated: 0, hotelsMatched: 0, matchesQueued: 0, listingsUpserted: 0, observationsInserted: 0,
      observationsDuplicate: 0, alertsCreated: 0, hotelIds: [] as string[], leadIds: [] as string[],
      hotelIdBySourceKey: {} as Record<string, string | null>,
    };

    // One group per source listing; later rows fill fields earlier rows left null.
    const groups = new Map<string, { inc: Incoming; productType: SourceObservation['productType']; first: string; last: string; obs: SourceObservation[] }>();
    for (const o of input.observations) {
      const key = sourceKeyFor(o);
      const at = iso(o.observedAt);
      const g = groups.get(key);
      if (!g) {
        groups.set(key, {
          inc: {
            name: o.hotelName, address: o.address, latitude: o.latitude, longitude: o.longitude, platform: o.platform, sourceUrl: o.sourceUrl,
            brand: o.brand, hotelClass: o.hotelClass, guestRating: o.guestRating, guestRatingScale: o.guestRatingScale,
            provenance: o.provenance, defaultMarket: input.defaultMarket ?? null,
          },
          productType: o.productType, first: at, last: at, obs: [o],
        });
        continue;
      }
      g.obs.push(o);
      if (at < g.first) g.first = at;
      if (at > g.last) g.last = at;
      if (g.productType === 'unknown') g.productType = o.productType;
      g.inc.address ??= o.address;
      g.inc.sourceUrl ??= o.sourceUrl;
      g.inc.brand ??= o.brand;
      g.inc.hotelClass ??= o.hotelClass;
      if (g.inc.latitude == null) Object.assign(g.inc, { latitude: o.latitude, longitude: o.longitude });
      if (g.inc.guestRating == null) Object.assign(g.inc, { guestRating: o.guestRating, guestRatingScale: o.guestRatingScale });
    }

    // ponytail: matches against every hotel in the workspace in memory; index by market/geohash past a few thousand hotels.
    const hotels = (await tx`select id, name, address, latitude, longitude from hotels where workspace_id = ${ws}`) as unknown as (MatchRecord & { id: string })[];
    const listingIdByKey = new Map<string, string>();
    const affected = new Set<string>(); // hotels that gained/updated a listing in this batch
    const flagged = new Set<string>(); // hotels named as candidates of a newly queued review

    for (const [key, g] of groups) {
      const [existing] = await tx`select id, hotel_id from listings where workspace_id = ${ws} and source_id = ${source.id} and source_key = ${key} for update`;
      let hotelId: string | null;
      let listingId: string;
      if (existing) {
        // Same-source identity (incl. any human correction made earlier) always wins.
        listingId = existing.id;
        hotelId = existing.hotelId;
        await tx`update listings set
            first_observed_at = least(first_observed_at, ${g.first}), last_observed_at = greatest(last_observed_at, ${g.last}),
            source_url = coalesce(${g.inc.sourceUrl}, source_url),
            product_type = case when ${g.productType} = 'unknown' then product_type else ${g.productType} end
          where id = ${listingId}`;
      } else {
        const [prior] = await tx`select mc.resolved_hotel_id from match_candidates mc join hotels h on h.id = mc.resolved_hotel_id
          where mc.workspace_id = ${ws} and mc.source_id = ${source.id} and mc.source_key = ${key} and mc.resolution <> 'pending'`;
        let queued: ReturnType<typeof matchHotel> | null = null;
        if (prior) hotelId = prior.resolvedHotelId;
        else {
          const decision = matchHotel(g.inc, hotels);
          if (decision.decision === 'auto') {
            hotelId = decision.hotelId;
            result.hotelsMatched++;
          } else if (decision.decision === 'new') {
            hotelId = await createHotel(tx, ws, g.inc);
            hotels.push({ id: hotelId, name: g.inc.name, address: g.inc.address, latitude: g.inc.latitude, longitude: g.inc.longitude });
            result.hotelsCreated++;
          } else {
            hotelId = null;
            queued = decision;
          }
        }
        const [l] = await tx`insert into listings ${tx({
          workspaceId: ws, hotelId, sourceId: source.id, sourceKey: key, platform: g.inc.platform, productType: g.productType,
          sourceUrl: g.inc.sourceUrl, observedName: g.inc.name, observedAddress: g.inc.address, provenance: g.inc.provenance,
          firstObservedAt: g.first, lastObservedAt: g.last,
        })} returning id`;
        listingId = l.id;
        if (queued) {
          await tx`insert into match_candidates (workspace_id, source_id, source_key, listing_id, incoming, candidates)
            values (${ws}, ${source.id}, ${key}, ${listingId}, ${tx.json({ ...g.inc })}, ${tx.json(queued.candidates)})
            on conflict (workspace_id, source_id, source_key) do update
              set listing_id = excluded.listing_id, incoming = excluded.incoming, candidates = excluded.candidates`;
          for (const c of queued.candidates) flagged.add(c.hotelId);
          result.matchesQueued++;
        }
      }
      if (hotelId) {
        await enrichHotel(tx, ws, hotelId, g.inc);
        affected.add(hotelId);
      }
      listingIdByKey.set(key, listingId);
      result.hotelIdBySourceKey[key] = hotelId;
      result.listingsUpserted++;
    }

    // Snapshot identity. Open-ended collections (web discovery) that still carry offers get a private
    // 'open' snapshot so the offers persist; it is never diffed.
    const offers = input.observations.filter((o) => o.offer);
    const maxAt = input.observations.reduce((m, o) => (iso(o.observedAt) > m ? iso(o.observedAt) : m), '');
    const snapIn =
      input.snapshot ??
      (offers.length ? { scopeKey: 'open', snapshotKey: `open:${input.runId ?? maxAt}`, observedAt: maxAt, complete: false, partial: true } : null);
    if (snapIn) {
      await tx`insert into snapshots ${tx({
        workspaceId: ws, sourceId: source.id, scopeKey: snapIn.scopeKey, snapshotKey: snapIn.snapshotKey, observedAt: snapIn.observedAt,
        complete: snapIn.complete, partial: snapIn.partial, provenance: input.observations[0]?.provenance ?? 'public', runId: input.runId,
      })} on conflict (workspace_id, source_id, scope_key, snapshot_key) do nothing`;
      const [snap] = await tx`select * from snapshots where workspace_id = ${ws} and source_id = ${source.id}
        and scope_key = ${snapIn.scopeKey} and snapshot_key = ${snapIn.snapshotKey}`;

      if (listingIdByKey.size)
        await tx`insert into listing_sightings ${tx([...listingIdByKey.values()].map((listingId) => ({ workspaceId: ws, snapshotId: snap.id, listingId })))}
          on conflict do nothing`;

      const rows = offers.map((o) => {
        const f = o.offer!;
        const key = sourceKeyFor(o);
        const [checkInUtc, checkOutUtc] = [isoOrNull(f.checkInUtc), isoOrNull(f.checkOutUtc)];
        return {
          workspaceId: ws, listingId: listingIdByKey.get(key)!, snapshotId: snap.id, runId: input.runId, serviceDate: f.serviceDate,
          checkInUtc, checkOutUtc, roomCategory: f.roomCategory, feeBasis: f.feeBasis, priceCents: f.priceCents, currency: f.currency,
          availability: f.availability, observedAt: iso(o.observedAt),
          // includes the snapshot key: a later collection with identical values is a new observation, a replay is not
          fingerprint: fingerprint('obs', source.id, key, snapIn.scopeKey, snapIn.snapshotKey, f.serviceDate, checkInUtc, checkOutUtc, f.roomCategory, f.feeBasis, f.priceCents, f.currency, f.availability),
        };
      });
      for (let i = 0; i < rows.length; i += 500) {
        const inserted = await tx`insert into rate_observations ${tx(rows.slice(i, i + 500))} on conflict (workspace_id, fingerprint) do nothing returning id`;
        result.observationsInserted += inserted.length;
      }
      result.observationsDuplicate = rows.length - result.observationsInserted;

      // New supplied inventory changes the "not found in supplied inventory" picture for every hotel.
      const toRecompute = source.role === 'supplied_inventory' ? (await tx`select id from hotels where workspace_id = ${ws}`).map((h) => h.id as string) : [...new Set([...affected, ...flagged])];
      for (const id of toRecompute) await recomputeHotel(tx, ws, id);
      if (input.snapshot) result.alertsCreated = await diffSnapshotAlerts(tx, ws, source, snap as never);
    } else {
      for (const id of new Set([...affected, ...flagged])) await recomputeHotel(tx, ws, id);
    }

    result.hotelIds = [...affected];
    if (affected.size) result.leadIds = (await tx`select id from leads where workspace_id = ${ws} and hotel_id in ${tx([...affected])}`).map((l) => l.id);
    return result;
  });

// ---------------------------------------------------------------- recompute

/** Limits `rate_observations ro` to each listing's newest snapshot that has offers. Exactly one, so pages and comparisons agree when two share a time. */
export const latestSnapshot = (sql: Sql) => sql`
  ro.snapshot_id = (select r2.snapshot_id from rate_observations r2 join snapshots s2 on s2.id = r2.snapshot_id
                    where r2.listing_id = ro.listing_id order by s2.observed_at desc, s2.created_at desc, s2.id desc limit 1)`;

/** Listings of a hotel with the offers of each listing's latest snapshot. */
export async function loadHotelListings(sql: Sql, workspaceId: string, hotelId: string): Promise<OppListing[]> {
  const listings = await sql`select l.id, l.platform, l.product_type, l.provenance, s.code as source_code, s.role as source_role
    from listings l join sources s on s.id = l.source_id where l.workspace_id = ${workspaceId} and l.hotel_id = ${hotelId} order by s.code`;
  // ponytail: "latest snapshot that has offers for the listing"; a partial latest snapshot hides older offers it did not re-observe.
  const obs = await sql`select ro.listing_id, ro.service_date, ro.check_in_utc, ro.check_out_utc, ro.room_category, ro.fee_basis,
      ro.price_cents, ro.currency, ro.availability, ro.observed_at
    from rate_observations ro join listings l on l.id = ro.listing_id
    where l.workspace_id = ${workspaceId} and l.hotel_id = ${hotelId} and ${latestSnapshot(sql)}`;
  return listings.map((l) => ({
    sourceCode: l.sourceCode, sourceRole: l.sourceRole, platform: l.platform, productType: l.productType, provenance: l.provenance,
    offers: obs.filter((o) => o.listingId === l.id).map((o): Offer => ({
      sourceCode: l.sourceCode, serviceDate: o.serviceDate, checkInUtc: isoOrNull(o.checkInUtc), checkOutUtc: isoOrNull(o.checkOutUtc),
      roomCategory: o.roomCategory, feeBasis: o.feeBasis, priceCents: o.priceCents, currency: o.currency, availability: o.availability, observedAt: iso(o.observedAt),
    })),
  }));
}

/** Supplied-inventory side vs each other platform for one hotel (rows for the hotel detail table). */
export async function loadComparisons(sql: Sql, workspaceId: string, hotelId: string): Promise<ComparisonRow[]> {
  const listings = await loadHotelListings(sql, workspaceId, hotelId);
  const supplied = listings.filter((l) => l.sourceRole === 'supplied_inventory').flatMap((l) => l.offers);
  return listings
    .filter((l) => l.sourceRole === 'competitor' || l.sourceRole === 'direct')
    .flatMap((l) => compareOffers(supplied, l.offers))
    .sort((a, b) => a.serviceDate.localeCompare(b.serviceDate));
}

/** Returns leadId '' when the hotel is quality-excluded and has no lead (excluded hotels never get one). */
export const recomputeHotel: RecomputeHotel = async (sql, workspaceId, hotelId) => {
  const [hotel] = await sql`select * from hotels where id = ${hotelId} and workspace_id = ${workspaceId}`;
  if (!hotel) throw new DomainError('hotel_not_found', 'Hotel not found in this workspace');
  const listings = await loadHotelListings(sql, workspaceId, hotelId);
  const contacts = await sql`select name, title, email, contact_route_url, verification_state, evidence_ids from contacts
    where workspace_id = ${workspaceId} and hotel_id = ${hotelId}`;
  const score = scoreLead({
    hotel: { market: hotel.market, address: hotel.address, latitude: hotel.latitude, longitude: hotel.longitude, research: hotel.research },
    listings,
    contacts: contacts as never,
  });

  let [lead] = await sql`select id from leads where workspace_id = ${workspaceId} and hotel_id = ${hotelId}`;
  if (!lead && hotel.qualityState === 'excluded') return { leadId: '' };
  // status is a human disposition: never touched here
  [lead] = await sql`insert into leads (workspace_id, hotel_id, score, coverage, components)
    values (${workspaceId}, ${hotelId}, ${score.score}, ${score.coverage}, ${sql.json(score.components as never)})
    on conflict (workspace_id, hotel_id) do update set score = excluded.score, coverage = excluded.coverage, components = excluded.components,
      updated_at = case when leads.score is distinct from excluded.score or leads.components <> excluded.components then now() else leads.updated_at end
    returning id`;

  const [{ n: pendingMatches }] = await sql`select count(*)::int as n from match_candidates
    where workspace_id = ${workspaceId} and resolution = 'pending' and candidates @> ${sql.json([{ hotelId }])}`;
  const [{ loaded }] = await sql`select exists (select 1 from listings l join sources s on s.id = l.source_id
    where l.workspace_id = ${workspaceId} and s.role = 'supplied_inventory') as loaded`;
  const evidenceIds = (await sql`select id from evidence where workspace_id = ${workspaceId} and hotel_id = ${hotelId} order by observed_at desc limit 10`).map((e) => e.id);

  const drafts = detectOpportunities({ hotelId, listings, pendingMatches, suppliedInventoryLoaded: loaded });
  for (const d of drafts) {
    const ev = d.type === 'new_inventory_candidate' || d.type === 'aggregator_to_direct_candidate' ? evidenceIds : [];
    await sql`insert into opportunities (workspace_id, hotel_id, lead_id, type, label, details, evidence_ids, provenance, fingerprint)
      values (${workspaceId}, ${hotelId}, ${lead.id}, ${d.type}, ${d.label}, ${sql.json(d.details as never)}, ${sql.json(ev)}, ${d.provenance}, ${d.fingerprint})
      on conflict (workspace_id, fingerprint) do update set label = excluded.label, details = excluded.details, evidence_ids = excluded.evidence_ids,
        provenance = excluded.provenance, last_observed_at = now(),
        status = case when opportunities.status = 'dismissed' then 'dismissed' else 'open' end`;
  }
  // No longer supported by current facts -> stale (history kept). Diff-born listings are not re-derived here.
  await sql`update opportunities set status = 'stale' where workspace_id = ${workspaceId} and hotel_id = ${hotelId} and status = 'open'
    and type <> 'new_competitor_listing' and fingerprint not in ${sql(['', ...drafts.map((d) => d.fingerprint)])}`;
  return { leadId: lead.id };
};

// ---------------------------------------------------------------- snapshot diff -> alerts

const ACTIONS = {
  new_listing: 'Review this hotel as a direct-partnership lead: research a decision-maker and prepare outreach.',
  new_listing_supplied: 'New hotel in supplied inventory: decide whether a direct partnership is worth pursuing.',
  price_change: 'Re-check comparable rates for this hotel and decide whether pricing belongs in the outreach conversation.',
  new_time_window: 'Compare time slots with the supplied feed; a gap can be a talking point for a direct deal.',
  availability_change: 'Check whether demand is shifting for this hotel and review the lead.',
  not_observed: 'Not proof of removal. Verify the listing manually before acting.',
};
const offerJson = (o: SnapOffer, sourceCode: string) => ({
  sourceCode, serviceDate: o.serviceDate, roomCategory: o.roomCategory, checkInUtc: o.checkInUtc, checkOutUtc: o.checkOutUtc,
  feeBasis: o.feeBasis, priceCents: o.priceCents, availability: o.availability, observedAt: o.observedAt,
});

/** Diff one stored snapshot against earlier snapshots of the same source+scope and upsert alerts. Returns alerts created. */
async function diffSnapshotAlerts(sql: Sql, ws: string, source: SourceRow, snap: { id: string; scopeKey: string; snapshotKey: string; observedAt: Date; provenance: Provenance; runId: string | null }): Promise<number> {
  if (snap.scopeKey === 'open') return 0;
  // ponytail: loads the whole observation history of this source+scope; window it (e.g. last 30 days) when history grows.
  const snaps = await sql`select id, observed_at, complete, partial from snapshots
    where workspace_id = ${ws} and source_id = ${source.id} and scope_key = ${snap.scopeKey} and observed_at <= ${snap.observedAt}
    order by observed_at, created_at`;
  const sightings = await sql`select ls.snapshot_id, ls.listing_id from listing_sightings ls join snapshots sn on sn.id = ls.snapshot_id
    where sn.workspace_id = ${ws} and sn.source_id = ${source.id} and sn.scope_key = ${snap.scopeKey} and sn.observed_at <= ${snap.observedAt}`;
  const offers = await sql`select ro.* from rate_observations ro join snapshots sn on sn.id = ro.snapshot_id
    where sn.workspace_id = ${ws} and sn.source_id = ${source.id} and sn.scope_key = ${snap.scopeKey} and sn.observed_at <= ${snap.observedAt}`;
  const view = (s: { id: string; complete: boolean; partial: boolean }): SnapshotView => ({
    complete: s.complete,
    partial: s.partial,
    listingKeys: sightings.filter((x) => x.snapshotId === s.id).map((x) => x.listingId),
    offers: offers.filter((o) => o.snapshotId === s.id).map((o) => ({
      listingKey: o.listingId, serviceDate: o.serviceDate, checkInUtc: isoOrNull(o.checkInUtc), checkOutUtc: isoOrNull(o.checkOutUtc),
      roomCategory: o.roomCategory, feeBasis: o.feeBasis, priceCents: o.priceCents, availability: o.availability, observedAt: iso(o.observedAt),
    })),
  });
  const current = snaps.find((s) => s.id === snap.id)!;
  const priors = snaps.filter((s) => s.id !== snap.id && s.observedAt < snap.observedAt);
  const changes = diffSnapshots(priors.map((s) => view(s as never)), view(current as never));
  if (!changes.length) return 0;

  const info = new Map(
    (await sql`select l.id, l.hotel_id, h.name, ld.id as lead_id from listings l
      left join hotels h on h.id = l.hotel_id left join leads ld on ld.workspace_id = l.workspace_id and ld.hotel_id = l.hotel_id
      where l.workspace_id = ${ws} and l.source_id = ${source.id}`).map((l) => [l.id as string, l]),
  );
  const competitor = source.role === 'competitor' || source.role === 'direct';
  let created = 0;
  for (const c of changes as Change[]) {
    const l = info.get(c.listingKey);
    if (!l?.hotelId || !l.leadId) continue; // match pending review, or hotel excluded by the quality screen
    const base = ['alert', source.id, snap.scopeKey, c.type, c.listingKey];
    let fp: string, summary: string, action: string, severity = 'medium', before: object | null = null, after: object | null = null, opportunityId: string | null = null;
    if (c.type === 'new_listing') {
      fp = fingerprint(...base);
      summary = `${l.name} newly observed on ${source.name}`;
      action = competitor ? ACTIONS.new_listing : ACTIONS.new_listing_supplied;
      after = { sourceCode: source.code, observedAt: iso(snap.observedAt) };
      if (competitor) {
        const [opp] = await sql`insert into opportunities (workspace_id, hotel_id, lead_id, type, label, details, provenance, fingerprint, first_observed_at, last_observed_at)
          values (${ws}, ${l.hotelId}, ${l.leadId}, 'new_competitor_listing', ${LABELS.new_competitor_listing}, ${sql.json({
            summary: `First observed on ${source.code} in the collection of ${iso(snap.observedAt).slice(0, 10)}.`,
            caveat: 'First observation within comparable successful collections, not proof the hotel was newly onboarded.',
            observedOn: source.code,
          })}, ${snap.provenance}, ${opportunityFingerprint(l.hotelId, 'new_competitor_listing', source.code)}, ${snap.observedAt}, ${snap.observedAt})
          on conflict (workspace_id, fingerprint) do update set last_observed_at = greatest(opportunities.last_observed_at, excluded.last_observed_at),
            status = case when opportunities.status = 'stale' then 'open' else opportunities.status end
          returning id`;
        opportunityId = opp.id;
      }
    } else if (c.type === 'price_change') {
      fp = fingerprint(...base, offerKey(c.after), c.before.priceCents, c.after.priceCents, snap.snapshotKey);
      const pct = Math.round(c.pct * 100);
      summary = `${source.name} price for ${l.name} on ${c.after.serviceDate} (${c.after.roomCategory ?? 'room n/a'}) changed ${usd(c.before.priceCents!)} → ${usd(c.after.priceCents!)} (${pct > 0 ? '+' : ''}${pct}%)`;
      action = ACTIONS.price_change;
      severity = Math.abs(c.pct) >= 0.3 ? 'high' : 'medium';
      before = offerJson(c.before, source.code);
      after = offerJson(c.after, source.code);
    } else if (c.type === 'new_time_window') {
      fp = fingerprint(...base, offerKey(c.after));
      summary = `${source.name} shows a new time window for ${l.name} on ${c.after.serviceDate}: ${nyTime(c.after.checkInUtc!)}–${nyTime(c.after.checkOutUtc!)} ET`;
      action = ACTIONS.new_time_window;
      severity = 'low';
      after = offerJson(c.after, source.code);
    } else if (c.type === 'availability_change') {
      fp = fingerprint(...base, offerKey(c.after), c.before.availability, c.after.availability, snap.snapshotKey);
      summary = `${l.name} on ${source.name} for ${c.after.serviceDate} (${c.after.roomCategory ?? 'room n/a'}) is now ${c.after.availability}`;
      action = ACTIONS.availability_change;
      severity = 'low';
      before = offerJson(c.before, source.code);
      after = offerJson(c.after, source.code);
    } else {
      fp = fingerprint(...base); // ponytail: raised once per listing; add the scan date to re-alert on a later disappearance
      summary = `${l.name} was not observed on ${source.name} in the last two complete scans`;
      action = ACTIONS.not_observed;
      severity = 'low';
    }
    const inserted = await sql`insert into alerts ${sql({
      workspaceId: ws, runId: snap.runId, hotelId: l.hotelId, leadId: l.leadId, opportunityId, eventType: c.type, fingerprint: fp, summary,
      proposedAction: action, before: before && sql.json(before as never), after: after && sql.json(after as never), severity, provenance: snap.provenance,
    })} on conflict (workspace_id, fingerprint) do nothing returning id`;
    created += inserted.length;
  }
  return created;
}

// ---------------------------------------------------------------- match review

export const resolveMatch: ResolveMatch = (sql, input) =>
  withTx(sql, async (tx) => {
    const ws = input.workspaceId;
    const [mc] = await tx`select mc.*, s.code as source_code from match_candidates mc join sources s on s.id = mc.source_id
      where mc.id = ${input.matchId} and mc.workspace_id = ${ws} for update of mc`;
    if (!mc) throw new DomainError('match_not_found', 'Match candidate not found');
    if (mc.resolution !== 'pending') throw new DomainError('match_already_resolved', 'This match was already resolved');
    let hotelId: string;
    if (input.action === 'match') {
      const [h] = input.hotelId ? await tx`select id from hotels where id = ${input.hotelId} and workspace_id = ${ws}` : [];
      if (!h) throw new DomainError('hotel_not_found', 'Choose a hotel in this workspace to match to');
      hotelId = h.id;
      await enrichHotel(tx, ws, hotelId, mc.incoming);
    } else hotelId = await createHotel(tx, ws, mc.incoming);

    await tx`update listings set hotel_id = ${hotelId} where id = ${mc.listingId} and workspace_id = ${ws}`;
    await tx`update match_candidates set resolution = ${input.action === 'match' ? 'matched' : 'kept_separate'}, resolved_hotel_id = ${hotelId},
      reviewer = ${input.reviewer}, reviewed_at = now() where id = ${mc.id}`;
    await tx`insert into audit_events (workspace_id, actor, target_type, target_id, action, metadata)
      values (${ws}, ${input.reviewer}, 'match_candidate', ${mc.id}, 'match.resolve', ${tx.json({ action: input.action, hotelId, sourceCode: mc.sourceCode })})`;

    // the resolved hotel gains a listing; former candidates lose a pending-review flag
    const candidateIds = (mc.candidates as { hotelId: string }[]).map((c) => c.hotelId);
    const existing = (await tx`select id from hotels where workspace_id = ${ws} and id in ${tx([hotelId, ...candidateIds])}`).map((h) => h.id as string);
    for (const id of new Set(existing)) await recomputeHotel(tx, ws, id);

    // Alerts were withheld while the match was pending: re-diff the latest snapshot that sighted this listing.
    // ponytail: only that snapshot is re-diffed; a listing left pending across several snapshots gets no "new listing" alert.
    const [snap] = await tx`select sn.* from snapshots sn join listing_sightings ls on ls.snapshot_id = sn.id
      where ls.listing_id = ${mc.listingId} and sn.scope_key <> 'open' order by sn.observed_at desc limit 1`;
    if (snap) await diffSnapshotAlerts(tx, ws, await getSource(tx, ws, mc.sourceCode), snap as never);
    return { hotelId };
  });

export const unmatchListing: UnmatchListing = (sql, input) =>
  withTx(sql, async (tx) => {
    const ws = input.workspaceId;
    const [l] = await tx`select * from listings where id = ${input.listingId} and workspace_id = ${ws} for update`;
    if (!l) throw new DomainError('listing_not_found', 'Listing not found');
    if (!l.hotelId) throw new DomainError('listing_not_matched', 'This listing is already awaiting match review');
    const [prev] = await tx`select incoming from match_candidates where workspace_id = ${ws} and source_id = ${l.sourceId} and source_key = ${l.sourceKey}`;
    const incoming: Incoming = prev?.incoming ?? {
      name: l.observedName, address: l.observedAddress, latitude: null, longitude: null, platform: l.platform, sourceUrl: l.sourceUrl,
      brand: null, hotelClass: null, guestRating: null, guestRatingScale: null, provenance: l.provenance, defaultMarket: null,
    };
    const hotels = (await tx`select id, name, address, latitude, longitude from hotels where workspace_id = ${ws}`) as unknown as (MatchRecord & { id: string })[];
    const old = hotels.find((h) => h.id === l.hotelId)!;
    const was = scoreCandidate(incoming, old);
    const candidates = [
      { ...was, reasons: [...was.reasons, 'Previously matched; un-matched by a reviewer'] },
      ...matchHotel(incoming, hotels.filter((h) => h.id !== old.id)).candidates,
    ];
    await tx`update listings set hotel_id = null where id = ${l.id}`;
    const [mc] = await tx`insert into match_candidates (workspace_id, source_id, source_key, listing_id, incoming, candidates)
      values (${ws}, ${l.sourceId}, ${l.sourceKey}, ${l.id}, ${tx.json({ ...incoming })}, ${tx.json(candidates)})
      on conflict (workspace_id, source_id, source_key) do update set listing_id = excluded.listing_id, candidates = excluded.candidates,
        resolution = 'pending', resolved_hotel_id = null, reviewer = null, reviewed_at = null
      returning id`;
    await tx`insert into audit_events (workspace_id, actor, target_type, target_id, action, metadata)
      values (${ws}, ${input.reviewer}, 'listing', ${l.id}, 'match.unmatch', ${tx.json({ previousHotelId: l.hotelId })})`;
    // recomputeHotel does not re-derive this type, so withdraw it here when the source has no other listing on the hotel.
    await tx`update opportunities set status = 'stale' where workspace_id = ${ws} and hotel_id = ${l.hotelId} and status = 'open'
      and type = 'new_competitor_listing' and details->>'observedOn' = (select code from sources where id = ${l.sourceId})
      and not exists (select 1 from listings o where o.workspace_id = ${ws} and o.hotel_id = ${l.hotelId} and o.source_id = ${l.sourceId})`;
    await recomputeHotel(tx, ws, l.hotelId);
    return { matchId: mc.id };
  });
