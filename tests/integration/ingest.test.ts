// Integration: CSV -> ingest -> hotels/listings/leads/opportunities/alerts on a real Postgres.
// All data is synthetic (fixtures/demo). Each test uses its own workspace.
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { runInventoryImport } from '../../scripts/import-inventory';
import { ingestObservations, loadComparisons, recomputeHotel, resolveMatch, unmatchListing } from '../../src/lib/db/ingest';
import { parseCompetitorCsv } from '../../src/lib/sources/csv-competitor';
import { parseInventoryCsvs } from '../../src/lib/sources/csv-inventory';
import type { SourceObservation } from '../../src/types/domain';
import { createTestWorkspace, testSql } from '../helpers/db';

const fx = (p: string) => readFileSync(`fixtures/demo/${p}`, 'utf8');
const sql = testSql();
afterAll(() => sql.end());

async function importInventory(workspaceId: string) {
  const { observations, report } = parseInventoryCsvs(fx('inventory/hotels.csv'), fx('inventory/rates.csv'), { sourceCode: 'partner_feed', provenance: 'synthetic', observedAt: '2026-12-11T12:00:00Z' });
  return ingestObservations(sql, { workspaceId, runId: null, sourceCode: 'partner_feed', observations, snapshot: { scopeKey: 'all', snapshotKey: report.snapshotKey, observedAt: report.observedAt, complete: false, partial: false } });
}
async function importSnapshot(workspaceId: string, file: string, sourceCode: string, flags: { partial?: boolean; complete?: boolean } = {}) {
  const p = parseCompetitorCsv(fx(`competitor/${file}`), { sourceCode, provenance: 'synthetic' });
  return ingestObservations(sql, { workspaceId, runId: null, sourceCode, observations: p.observations, snapshot: { scopeKey: p.scopeKey, snapshotKey: p.snapshotKey, observedAt: p.observedAt, complete: flags.complete ?? false, partial: flags.partial ?? false } });
}
async function seedBaseline(workspaceId: string) {
  await importInventory(workspaceId);
  for (const s of ['dayuse', 'hotelsbyday', 'direct_site']) await importSnapshot(workspaceId, 'snapshot-1.csv', s);
}
const count = async (table: string, ws: string) => (await sql`select count(*)::int as n from ${sql(table)} where workspace_id = ${ws}`)[0].n as number;
const hotel = async (ws: string, name: string) => (await sql`select * from hotels where workspace_id = ${ws} and name = ${name}`)[0];
const opps = async (ws: string, hotelId: string) => await sql`select type, label, status, details from opportunities where workspace_id = ${ws} and hotel_id = ${hotelId} order by type`;
const alerts = async (ws: string) => await sql`select a.event_type, a.summary, a.lead_id, a.hotel_id, h.name from alerts a join hotels h on h.id = a.hotel_id where a.workspace_id = ${ws} order by a.event_type`;

describe('ingest pipeline (synthetic fixtures)', () => {
  it('builds canonical hotels, review queue, leads and opportunities from inventory + competitor baseline', async () => {
    const { workspaceId: ws } = await createTestWorkspace();
    const inv = await importInventory(ws);
    expect(inv).toMatchObject({ hotelsCreated: 7, hotelsMatched: 0, matchesQueued: 0, observationsInserted: 49, observationsDuplicate: 0, alertsCreated: 0 });
    const dayuse = await importSnapshot(ws, 'snapshot-1.csv', 'dayuse');
    expect(dayuse).toMatchObject({ hotelsMatched: 3, hotelsCreated: 5, matchesQueued: 1, listingsUpserted: 9, observationsInserted: 17, alertsCreated: 0 });
    expect(await importSnapshot(ws, 'snapshot-1.csv', 'hotelsbyday')).toMatchObject({ hotelsMatched: 2, hotelsCreated: 1, matchesQueued: 0 });
    expect(await importSnapshot(ws, 'snapshot-1.csv', 'direct_site')).toMatchObject({ hotelsMatched: 0, hotelsCreated: 1, matchesQueued: 1 });

    expect(await count('hotels', ws)).toBe(14);
    expect(await count('leads', ws)).toBe(13); // the motel is excluded by the quality screen
    expect(await count('alerts', ws)).toBe(0); // first snapshot is a baseline
    const pending = await sql`select incoming->>'name' as name from match_candidates where workspace_id = ${ws} and resolution = 'pending' order by 1`;
    expect(pending.map((p) => p.name)).toEqual(['Calloway Hotel Midtown', 'Pennline Suites']);

    // same brand, different address: two canonical hotels, never merged
    const [east, west] = [await hotel(ws, 'Lumen House Hotel Midtown East'), await hotel(ws, 'Lumen House Hotel Midtown West')];
    expect(east.id).not.toBe(west.id);
    expect((await hotel(ws, 'Starlite Motor Motel')).qualityState).toBe('excluded');

    const harbor = await hotel(ws, 'Harborlight Hotel Times Square');
    expect((await opps(ws, harbor.id)).map((o) => [o.type, o.label, o.status])).toEqual([
      ['aggregator_to_direct_candidate', 'Potential direct partnership', 'open'],
      ['price_disadvantage', 'Observed platform price difference', 'open'],
      ['time_slot_gap', 'Observed coverage gap', 'open'],
    ]);
    const wall = await hotel(ws, 'Wallcrest Hotel'); // exactly $20 apart: not material
    expect((await opps(ws, wall.id)).map((o) => o.type)).toEqual(['aggregator_to_direct_candidate']);
    const calloway = await hotel(ws, 'The Calloway Midtown');
    expect(await opps(ws, calloway.id)).toMatchObject([{ type: 'new_inventory_candidate', label: 'Not found in supplied inventory', details: { reviewRequired: true } }]);

    const [lead] = await sql`select score, coverage, components, status from leads where hotel_id = ${harbor.id}`;
    expect(lead).toMatchObject({ status: 'new', coverage: 0.75, score: 92, components: { dayUse: { score: 85 }, location: { score: 100 }, access: { score: null } } });

    const rows = await loadComparisons(sql, ws, harbor.id);
    expect(rows.find((r) => r.comparable && r.serviceDate === '2026-12-14')).toMatchObject({ diffCents: 3000, a: { sourceCode: 'partner_feed' }, b: { sourceCode: 'dayuse' } });
    const reasons = rows.filter((r) => !r.comparable).map((r) => r.reason);
    for (const r of ['Different room category', 'Different time block', 'Different fee basis (all_in vs pre_tax)']) expect(reasons).toContain(r);
  });

  it('replaying the same import creates no duplicate hotels, listings, observations or alerts', async () => {
    const { workspaceId: ws } = await createTestWorkspace();
    await seedBaseline(ws);
    await importSnapshot(ws, 'snapshot-2.csv', 'dayuse');
    const before = await Promise.all(['hotels', 'listings', 'rate_observations', 'snapshots', 'leads', 'opportunities', 'alerts', 'match_candidates'].map((t) => count(t, ws)));
    expect(await importInventory(ws)).toMatchObject({ hotelsCreated: 0, matchesQueued: 0, observationsInserted: 0, observationsDuplicate: 49, alertsCreated: 0 });
    expect(await importSnapshot(ws, 'snapshot-1.csv', 'dayuse')).toMatchObject({ hotelsCreated: 0, hotelsMatched: 0, matchesQueued: 0, observationsInserted: 0, observationsDuplicate: 17, alertsCreated: 0 });
    expect(await importSnapshot(ws, 'snapshot-2.csv', 'dayuse')).toMatchObject({ observationsInserted: 0, alertsCreated: 0 });
    const after = await Promise.all(['hotels', 'listings', 'rate_observations', 'snapshots', 'leads', 'opportunities', 'alerts', 'match_candidates'].map((t) => count(t, ws)));
    expect(after).toEqual(before);
  });

  it('second snapshot raises new-listing, price-change and new-window alerts linked to leads; a partial third raises nothing', async () => {
    const { workspaceId: ws } = await createTestWorkspace();
    await seedBaseline(ws);
    const harbor = await hotel(ws, 'Harborlight Hotel Times Square');
    await sql`update leads set status = 'contacted' where hotel_id = ${harbor.id}`; // human disposition

    const second = await importSnapshot(ws, 'snapshot-2.csv', 'dayuse');
    expect(second).toMatchObject({ alertsCreated: 3, observationsInserted: 19, hotelsCreated: 0, hotelsMatched: 1 });
    const a = await alerts(ws);
    expect(a.map((x) => [x.eventType, x.name])).toEqual([
      ['new_listing', 'Flushing Bay Hotel LGA'],
      ['new_time_window', 'The Alder at Penn Plaza'],
      ['price_change', 'Harborlight Hotel Times Square'],
    ]);
    expect(a[2].summary).toContain('$109 → $89 (-18%)');
    for (const x of a) expect((await sql`select hotel_id from leads where id = ${x.leadId}`)[0].hotelId).toBe(x.hotelId);

    const flushing = await hotel(ws, 'Flushing Bay Hotel LGA');
    expect((await opps(ws, flushing.id)).map((o) => [o.type, o.status])).toEqual([
      ['aggregator_to_direct_candidate', 'open'],
      ['new_competitor_listing', 'open'],
      ['price_disadvantage', 'open'], // $89 supplied vs $65
    ]);
    // refresh never resets a human lead status
    expect((await sql`select status from leads where hotel_id = ${harbor.id}`)[0].status).toBe('contacted');

    // a later collection with unchanged values is a new snapshot but no alert
    expect(await importSnapshot(ws, 'snapshot-2.csv', 'hotelsbyday')).toMatchObject({ observationsInserted: 3, alertsCreated: 0 });

    // partial collection: most listings missing, nothing is treated as disappeared
    const third = await importSnapshot(ws, 'snapshot-3-partial.csv', 'dayuse', { partial: true });
    expect(third).toMatchObject({ alertsCreated: 0, observationsInserted: 5 });
    expect(await count('alerts', ws)).toBe(3);
    expect((await opps(ws, flushing.id)).find((o) => o.type === 'new_competitor_listing')?.status).toBe('open');
  });

  it('manual match decisions survive reimport and later snapshots', async () => {
    const { workspaceId: ws, userId } = await createTestWorkspace();
    await seedBaseline(ws);
    const pending = await sql`select id, incoming->>'name' as name from match_candidates where workspace_id = ${ws} and resolution = 'pending'`;
    const penn = await hotel(ws, 'Pennline Suites');
    const match = pending.find((p) => p.name === 'Pennline Suites')!;
    const sep = pending.find((p) => p.name === 'Calloway Hotel Midtown')!;

    await expect(resolveMatch(sql, { workspaceId: ws, matchId: match.id, action: 'match', reviewer: userId })).rejects.toMatchObject({ code: 'hotel_not_found' });
    expect(await resolveMatch(sql, { workspaceId: ws, matchId: match.id, action: 'match', hotelId: penn.id, reviewer: userId })).toEqual({ hotelId: penn.id });
    await expect(resolveMatch(sql, { workspaceId: ws, matchId: match.id, action: 'match', hotelId: penn.id, reviewer: userId })).rejects.toMatchObject({ code: 'match_already_resolved' });
    const kept = await resolveMatch(sql, { workspaceId: ws, matchId: sep.id, action: 'keep_separate', reviewer: userId });
    expect(kept.hotelId).not.toBe((await hotel(ws, 'The Calloway Midtown')).id);
    expect(await count('hotels', ws)).toBe(15);
    expect(await count('audit_events', ws)).toBe(2);
    // the matched hotel now has a competitor listing; the former candidate lost its review flag
    expect((await sql`select s.code from listings l join sources s on s.id = l.source_id where l.hotel_id = ${penn.id} order by 1`).map((r) => r.code)).toEqual(['dayuse', 'partner_feed']);
    expect((await opps(ws, (await hotel(ws, 'The Calloway Midtown')).id))[0].details.reviewRequired).toBeUndefined();
    expect(await count('alerts', ws)).toBe(0); // resolving against the baseline snapshot raises nothing

    for (const s of ['dayuse', 'direct_site']) await importSnapshot(ws, 'snapshot-1.csv', s); // replay
    await importSnapshot(ws, 'snapshot-2.csv', 'dayuse'); // later refresh
    await importSnapshot(ws, 'snapshot-2.csv', 'direct_site');
    expect((await sql`select resolution from match_candidates where workspace_id = ${ws} order by 1`).map((r) => r.resolution)).toEqual(['kept_separate', 'matched']);
    expect(await count('hotels', ws)).toBe(15);
    expect((await sql`select hotel_id from listings where id = (select listing_id from match_candidates where id = ${match.id})`)[0].hotelId).toBe(penn.id);

    // undo an automatic match: the listing returns to review and is not silently re-matched on reimport
    const harbor = await hotel(ws, 'Harborlight Hotel Times Square');
    const [listing] = await sql`select l.id from listings l join sources s on s.id = l.source_id where l.hotel_id = ${harbor.id} and s.code = 'dayuse'`;
    const { matchId } = await unmatchListing(sql, { workspaceId: ws, listingId: listing.id, reviewer: userId });
    expect((await opps(ws, harbor.id)).filter((o) => o.status === 'open').map((o) => o.type)).toEqual(['aggregator_to_direct_candidate']);
    await importSnapshot(ws, 'snapshot-2.csv', 'dayuse');
    expect((await sql`select hotel_id from listings where id = ${listing.id}`)[0].hotelId).toBeNull();
    expect((await sql`select resolution, candidates from match_candidates where id = ${matchId}`)[0]).toMatchObject({ resolution: 'pending', candidates: [{ hotelId: harbor.id }] });
    await expect(unmatchListing(sql, { workspaceId: ws, listingId: listing.id, reviewer: userId })).rejects.toMatchObject({ code: 'listing_not_matched' });
  });

  it('only two complete scans can flag "not observed"; failed and partial collections cannot', async () => {
    const { workspaceId: ws } = await createTestWorkspace();
    const obs = (name: string, at: string): SourceObservation => ({
      sourceCode: 'dayuse', provenance: 'synthetic', externalHotelId: name, hotelName: `${name} Test Hotel`, address: `${name.charCodeAt(0)} ${name} St, New York, NY 10001`,
      latitude: 40.758, longitude: -73.9855, brand: null, hotelClass: 4, guestRating: 8, guestRatingScale: 10, platform: 'dayuse', productType: 'day_room', sourceUrl: null, observedAt: at, offer: null,
    });
    const scan = (day: number, names: string[], flags: { complete: boolean; partial: boolean }, sourceCode = 'dayuse') => {
      const at = `2026-12-0${day}T14:00:00Z`;
      return ingestObservations(sql, { workspaceId: ws, runId: null, sourceCode, observations: names.map((n) => obs(n, at)), snapshot: { scopeKey: 'all', snapshotKey: `obs:${at}`, observedAt: at, ...flags } });
    };
    const full = { complete: true, partial: false };
    expect((await scan(1, ['Alpha', 'Bravo'], full)).alertsCreated).toBe(0);
    expect((await scan(2, ['Alpha'], full)).alertsCreated).toBe(0); // one complete scan without Bravo is not enough
    // a failed collection persists nothing (transaction rolls back) ...
    await expect(scan(3, ['Alpha'], full, 'no_such_source')).rejects.toMatchObject({ code: 'unknown_source' });
    // ... and a partial one that saw nothing is not evidence of absence
    expect((await scan(4, [], { complete: false, partial: true })).alertsCreated).toBe(0);
    expect(await count('alerts', ws)).toBe(0);
    expect((await scan(5, ['Alpha'], full)).alertsCreated).toBe(1);
    expect(await alerts(ws)).toMatchObject([{ eventType: 'not_observed', name: 'Bravo Test Hotel' }]);
    expect((await scan(5, ['Alpha'], full)).alertsCreated).toBe(0); // replay
    expect((await scan(6, ['Alpha'], full)).alertsCreated).toBe(0); // already alerted once
  });

  it('open-ended discovery creates a provisional lead without a snapshot or alerts', async () => {
    const { workspaceId: ws } = await createTestWorkspace();
    const o: SourceObservation = {
      sourceCode: 'string_research', provenance: 'public', externalHotelId: null, hotelName: 'Discovery Test Hotel', address: '77 Test Plaza, New York, NY', latitude: null, longitude: null,
      brand: null, hotelClass: null, guestRating: null, guestRatingScale: null, platform: 'web', productType: 'day_room', sourceUrl: 'https://hotel.example/day-use', observedAt: '2026-12-11T14:00:00Z', offer: null,
    };
    const input = { workspaceId: ws, runId: null, sourceCode: 'string_research', observations: [o], snapshot: null, defaultMarket: 'jfk' };
    const r = await ingestObservations(sql, input);
    expect(r).toMatchObject({ hotelsCreated: 1, alertsCreated: 0 });
    expect(r.leadIds).toHaveLength(1);
    expect(r.hotelIdBySourceKey[Object.keys(r.hotelIdBySourceKey)[0]]).toBe(r.hotelIds[0]);
    expect(await hotel(ws, 'Discovery Test Hotel')).toMatchObject({ market: 'jfk', qualityState: 'review', provenance: 'public' });
    expect(await opps(ws, r.hotelIds[0])).toMatchObject([{ type: 'new_inventory_candidate', details: { provisional: true, caveat: expect.stringMatching(/No supplied partner inventory/) } }]);
    expect(await count('snapshots', ws)).toBe(0);
    expect((await ingestObservations(sql, input)).hotelsCreated).toBe(0); // rediscovery updates, never duplicates
    expect(await count('hotels', ws)).toBe(1);

    // contacts written by research raise the score on recompute; excluded hotels get no lead
    await sql`insert into contacts (workspace_id, hotel_id, name, title, email, verification_state, provenance, dedupe_key)
      values (${ws}, ${r.hotelIds[0]}, 'Test Person', 'General Manager', 'gm@hotel.example', 'sourced', 'synthetic', 'k')`;
    const { leadId } = await recomputeHotel(sql, ws, r.hotelIds[0]);
    expect((await sql`select components->'access'->>'score' as s from leads where id = ${leadId}`)[0].s).toBe('100');
    const motel = await ingestObservations(sql, { ...input, observations: [{ ...o, hotelName: 'Roadside Motel', address: '78 Test Plaza, New York, NY' }] });
    expect(motel.leadIds).toEqual([]);
  });
});

describe('private inventory import script', () => {
  const files = { hotelsCsv: fx('inventory/hotels.csv'), ratesCsv: fx('inventory/rates.csv') };
  it('fails closed unless APP_MODE and the workspace are both private', async () => {
    const demo = await createTestWorkspace('demo');
    const priv = await createTestWorkspace('private');
    await expect(runInventoryImport(sql, { appMode: 'demo', workspaceId: priv.workspaceId, ...files })).rejects.toThrow(/APP_MODE must be "private"/);
    await expect(runInventoryImport(sql, { appMode: 'private', workspaceId: demo.workspaceId, ...files })).rejects.toThrow(/not a private workspace/);
    expect(await count('hotels', demo.workspaceId)).toBe(0);
    expect(await count('runs', demo.workspaceId)).toBe(0);
  });
  it('imports, records a run with counts and is idempotent on replay', async () => {
    const { workspaceId: ws } = await createTestWorkspace('private');
    const first = await runInventoryImport(sql, { appMode: 'private', workspaceId: ws, ...files });
    expect(first.counts).toMatchObject({ hotelsInput: 9, hotelsAccepted: 7, hotelsRejected: 2, ratesInput: 57, ratesAccepted: 49, ratesRejected: 4, ratesFilteredNonLeisure: 3, ratesUnmatchedHotelId: 1, ratesDuplicatesInFile: 1, hotelsCreated: 7, observationsInserted: 49 });
    const again = await runInventoryImport(sql, { appMode: 'private', workspaceId: ws, ...files });
    expect(again.counts).toMatchObject({ hotelsCreated: 0, observationsInserted: 0, observationsDuplicate: 49 });
    expect(await count('rate_observations', ws)).toBe(49);
    expect(await count('hotels', ws)).toBe(7);
    const runs = await sql`select status, job_type, counts from runs where workspace_id = ${ws}`;
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === 'succeeded' && r.jobType === 'import_inventory')).toBe(true);
    expect((await sql`select distinct provenance from hotels where workspace_id = ${ws}`).map((r) => r.provenance)).toEqual(['private_partner']);
    // time zone: stored UTC, service date local to New York
    const [o] = await sql`select service_date, check_in_utc from rate_observations where workspace_id = ${ws} order by check_in_utc limit 1`;
    expect([o.serviceDate, o.checkInUtc.toISOString()]).toEqual(['2026-12-12', '2026-12-12T14:00:00.000Z']);
  });
});
