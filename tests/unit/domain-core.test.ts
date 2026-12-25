import { describe, expect, it } from 'vitest';
import { compareOffers, type Offer } from '../../src/lib/domain/comparison';
import { diffSnapshots, type SnapOffer, type SnapshotView } from '../../src/lib/domain/diff';
import { assignMarket } from '../../src/lib/domain/markets';
import { matchHotel } from '../../src/lib/domain/matching';
import { nameSimilarity, normalizeAddress, normalizeName, nyServiceDate, parseUtc } from '../../src/lib/domain/normalize';
import { detectOpportunities, type OppListing } from '../../src/lib/domain/opportunities';
import { screenQuality } from '../../src/lib/domain/quality';
import { scoreLead, type ScoreInput } from '../../src/lib/domain/scoring';
import universe from '../../fixtures/demo/universe.json';

const U = Object.fromEntries(universe.hotels.map((h) => [h.key, { id: h.key, name: h.name, address: h.address, latitude: h.lat, longitude: h.lng }]));
const inventory = [U.harborlight, U.meridian, U.lumen_east, U.pennline, U.wallcrest, U.jetway, U.flushing_bay, U.calloway];
const rec = (name: string, address: string | null = null, latitude: number | null = null, longitude: number | null = null) => ({ name, address, latitude, longitude });

describe('normalize', () => {
  it('normalizes names and addresses', () => {
    expect(normalizeName('The  Hôtel Wallcrest & Spa!')).toBe('hotel wallcrest and spa');
    expect(normalizeAddress('9001 West 44th Street, New York, NY')).toBe('9001 w 44 st');
    expect(normalizeAddress('9001 W 44th St New York NY 10036')).toBe('9001 w 44 st');
    expect(normalizeAddress('9007 Seventh Avenue, Suite 4')).toBe('9007 7 ave');
    expect(normalizeAddress(null)).toBeNull();
    expect(nameSimilarity('Calloway Hotel Midtown', 'The Calloway Midtown')).toBe(1);
    expect(nameSimilarity('Lumen House Hotel Midtown East', 'Lumen House Hotel Midtown West')).toBeLessThan(0.8);
  });
  it('converts UTC instants to the America/New_York service date', () => {
    expect(nyServiceDate('2026-12-13T03:30:00Z')).toBe('2026-12-12'); // 10:30 PM ET the day before
    expect(nyServiceDate('2026-07-01T03:30:00Z')).toBe('2026-06-30'); // DST
    expect(nyServiceDate('2026-12-13T05:00:00Z')).toBe('2026-12-13');
  });
  it('parses UTC timestamps strictly', () => {
    expect(parseUtc('2026-12-14 15:00:00')).toBe('2026-12-14T15:00:00.000Z'); // zone-less = UTC
    expect(parseUtc('2026-12-14T10:00:00-05:00')).toBe('2026-12-14T15:00:00.000Z');
    for (const bad of ['', '2026-12-15 25:99:00', '12/14/2026 3pm', '2026-12-14', 'tomorrow', null]) expect(parseUtc(bad)).toBeNull();
  });
});

// A3: known match / non-match examples, incl. same-brand distinct addresses and ambiguous records.
describe('matchHotel', () => {
  const cases: [string, ReturnType<typeof rec>, 'auto' | 'review' | 'new', string?][] = [
    ['punctuation + spelled-out address', rec('Harborlight Hotel - Times Square', '9001 West 44th Street, New York, NY'), 'auto', 'harborlight'],
    ['abbreviated name and ordinal-less address', rec('Meridian Court', '9040 W 52 St, New York'), 'auto', 'meridian'],
    ['accents, case, "Street"', rec('HÔTEL WALLCREST', '9075 Wall Street, New York'), 'auto', 'wallcrest'],
    ['one-letter typo, same address', rec('Harbourlight Hotel Times Square', '9001 W 44th St, New York, NY 10036'), 'auto', 'harborlight'],
    ['fuzzy name, no address (ambiguous)', rec('Calloway Hotel Midtown'), 'review', 'calloway'],
    ['same name, conflicting address', rec('Pennline Suites', '9999 W 31st St, New York, NY 10001'), 'review', 'pennline'],
    ['same address, different name', rec('Skyline Tower Residences', '9001 W 44th St, New York, NY 10036'), 'review', 'harborlight'],
    ['same name + street but different zip', rec('Wallcrest Hotel', '9075 Wall St, Brooklyn, NY 11220'), 'review', 'wallcrest'],
    ['same name + address but coordinates 5 km apart', rec('Jetway Garden Inn JFK', '9144 Rockaway Blvd, Jamaica, NY 11434', 40.71, -73.78), 'review', 'jetway'],
    ['same brand, different address', rec('Lumen House Hotel Midtown West', '9455 W 47th St, New York, NY 10036', 40.7612, -73.9921), 'new'],
    ['same brand only, no address', rec('Lumen House Hotel'), 'new'],
    ['nearby but unrelated (proximity alone)', rec('Corner Bistro Lodge', null, 40.75795, -73.98625), 'new'],
    ['unrelated hotel', rec('Totally Different Suites', '1 Elsewhere Rd, New York, NY 10002'), 'new'],
  ];
  it.each(cases)('%s', (_label, incoming, expected, hotelId) => {
    const d = matchHotel(incoming, inventory);
    expect(d.decision).toBe(expected);
    if (d.decision === 'auto') expect(d.hotelId).toBe(hotelId);
    if (d.decision === 'review') expect(d.candidates[0].hotelId).toBe(hotelId);
  });
  it('never auto-merges same-brand hotels in the reviewed set', () => {
    for (const c of cases) {
      const d = matchHotel(c[1], inventory);
      if (d.decision === 'auto') expect(d.hotelId).toBe(c[3]);
    }
    expect(cases.length).toBeGreaterThanOrEqual(10);
  });
  it('queues review when two hotels both look like an exact match', () => {
    const twin = { ...U.jetway, id: 'twin', name: 'Jetway Garden Inn - JFK' };
    expect(matchHotel(rec('Jetway Garden Inn JFK', U.jetway.address), [U.jetway, twin]).decision).toBe('review');
  });
});

describe('quality + markets', () => {
  const q = (name: string, propertyClass: number | null, guestRating: number | null, guestRatingScale: number | null) => screenQuality({ name, propertyClass, guestRating, guestRatingScale }).state;
  it('screens quality without confusing class and guest rating', () => {
    expect(q('Starlite Motor Motel', 3, 8, 10)).toBe('excluded');
    expect(q('Fine Hotel', 2, 8, 10)).toBe('excluded'); // class below 2.5
    expect(q('Fine Hotel', 4, 4.9, 10)).toBe('excluded'); // poorly rated
    expect(q('Fine Hotel', 4, 4.5, 5)).toBe('ok'); // 4.5/5 is a good guest rating, not a low one
    expect(q('Fine Hotel', 4, 4.5, null)).toBe('review'); // scale unknown
    expect(q('Fine Hotel', null, 8.5, 10)).toBe('review'); // class unknown
    expect(q('Fine Hotel', 3.5, 8.5, null)).toBe('ok'); // >5 can only be out of 10
  });
  it('assigns markets from coordinates', () => {
    expect(assignMarket(40.7579, -73.9862)).toBe('midtown');
    expect(assignMarket(40.7511, -73.9948)).toBe('penn_station');
    expect(assignMarket(40.7066, -74.0092)).toBe('financial_district');
    expect(assignMarket(40.6655, -73.7802)).toBe('jfk');
    expect(assignMarket(40.7702, -73.8651)).toBe('laguardia');
    expect(assignMarket(40.85, -73.88)).toBe('other_nyc');
  });
});

describe('scoreLead', () => {
  const base: ScoreInput = { hotel: { market: 'midtown', address: '9001 W 44th St', latitude: 40.7579, longitude: -73.9862, research: null }, listings: [], contacts: [] };
  const contact = (o: Partial<ScoreInput['contacts'][0]>) => ({ name: null, title: null, email: null, contactRouteUrl: null, verificationState: 'sourced' as const, evidenceIds: ['e1'], ...o });
  it('is unscored when nothing is known', () => {
    const s = scoreLead({ ...base, hotel: { market: 'other_nyc', address: null, latitude: null, longitude: null, research: null } });
    expect(s).toMatchObject({ score: null, coverage: 0 });
    expect(s.components.dayUse.score).toBeNull();
  });
  it('weights only known components and reports coverage', () => {
    const s = scoreLead({ ...base, listings: [{ sourceCode: 'dayuse', sourceRole: 'competitor', productType: 'day_room' }] });
    expect(s.components).toMatchObject({ dayUse: { score: 85 }, location: { score: 100 }, access: { score: null } });
    expect(s.coverage).toBe(0.75);
    expect(s.score).toBe(92); // (0.4*85 + 0.35*100) / 0.75
  });
  it('applies the full rubric', () => {
    const full = scoreLead({
      ...base,
      listings: [{ sourceCode: 'direct_site', sourceRole: 'direct', productType: 'day_room' }],
      contacts: [contact({ name: 'A Person', title: 'General Manager', email: 'gm@hotel.example' })],
    });
    expect(full).toMatchObject({ score: 100, coverage: 1 });
    expect(scoreLead({ ...base, contacts: [contact({ name: 'A Person', title: 'Director of Sales' })] }).components.access.score).toBe(80);
    expect(scoreLead({ ...base, contacts: [contact({ contactRouteUrl: 'https://hotel.example/sales' })] }).components.access.score).toBe(80);
    expect(scoreLead({ ...base, contacts: [contact({ contactRouteUrl: 'https://hotel.example/sales', verificationState: 'provisional' })] }).components.access.score).toBe(50);
    expect(scoreLead({ ...base, contacts: [contact({ name: 'A Person', title: 'General Manager', verificationState: 'unverified' })] }).components.access.score).toBeNull();
    const noCoords = { ...base.hotel, latitude: null, longitude: null };
    expect(scoreLead({ ...base, hotel: noCoords }).components.location.score).toBe(80);
    expect(scoreLead({ ...base, hotel: { ...noCoords, market: 'other_nyc' } }).components.location.score).toBe(50);
    const research = { dayUse: { level: 'negative' as const, evidenceIds: ['e9'] }, location: { level: 'unknown' as const, evidenceIds: [] }, access: { level: 'centralized' as const, evidenceIds: ['e8'] }, facts: [], limitations: [], researchedAt: '2026-12-11T00:00:00Z', runId: 'r' };
    const neg = scoreLead({ ...base, hotel: { ...base.hotel, research } });
    expect(neg.components.dayUse.score).toBe(0); // documented negative is known, not unknown
    expect(neg.components.access.score).toBe(20);
    expect(neg.coverage).toBe(1);
  });
});

const offer = (o: Partial<Offer>): Offer => ({
  sourceCode: 'partner_feed', serviceDate: '2026-12-14', checkInUtc: '2026-12-14T15:00:00.000Z', checkOutUtc: '2026-12-14T21:00:00.000Z', roomCategory: 'Standard King',
  feeBasis: 'all_in', priceCents: 13900, currency: 'USD', availability: 'available', observedAt: '2026-12-11T14:00:00.000Z', ...o,
});
const theirs = (o: Partial<Offer>) => offer({ sourceCode: 'dayuse', priceCents: 10900, ...o });

describe('compareOffers', () => {
  it('compares identical property/date/room/time/fee offers', () => {
    expect(compareOffers([offer({})], [theirs({ roomCategory: 'standard  KING' })])).toMatchObject([{ comparable: true, reason: null, diffCents: 3000 }]);
  });
  it.each([
    ['Different room category', theirs({ roomCategory: 'Deluxe Queen' })],
    ['Different time block', theirs({ checkInUtc: '2026-12-14T13:00:00.000Z', checkOutUtc: '2026-12-14T19:00:00.000Z' })],
    ['Different fee basis (all_in vs pre_tax)', theirs({ feeBasis: 'pre_tax' })],
    ['Fee basis unknown', theirs({ feeBasis: 'unknown' })],
    ['Price unknown on one side', theirs({ priceCents: null })],
    ['Not observed as available on both sides', theirs({ availability: 'unknown' })],
    ['Non-USD currency', theirs({ currency: 'EUR' })],
    ['Room category unknown', theirs({ roomCategory: null })],
    ['Time block unknown', theirs({ checkInUtc: null })],
    ['No supplied-inventory observation for this date', theirs({ serviceDate: '2026-12-20' })],
  ])('labels non-comparable: %s', (reason, b) => {
    const rows = compareOffers([offer({})], [b]);
    expect(rows.every((r) => !r.comparable && r.diffCents === null)).toBe(true);
    expect(rows.map((r) => r.reason)).toContain(reason);
  });
});

describe('detectOpportunities', () => {
  const listing = (o: Partial<OppListing>): OppListing => ({ sourceCode: 'dayuse', sourceRole: 'competitor', platform: 'dayuse', productType: 'day_room', provenance: 'synthetic', offers: [], ...o });
  const supplied = (offers: Offer[]) => listing({ sourceCode: 'partner_feed', sourceRole: 'supplied_inventory', offers });
  const run = (listings: OppListing[], extra = {}) => detectOpportunities({ hotelId: 'h1', listings, pendingMatches: 0, suppliedInventoryLoaded: true, ...extra });
  it('labels inventory gaps exactly and with a coverage caveat', () => {
    const [o] = run([listing({})]);
    expect(o).toMatchObject({ type: 'new_inventory_candidate', label: 'Not found in supplied inventory', provenance: 'synthetic' });
    expect(o.details.summary).toBeTypeOf('string');
    expect(o.details.caveat).toMatch(/not confirmed to be complete/);
    expect(run([listing({})], { suppliedInventoryLoaded: false })[0].details.caveat).toMatch(/No supplied partner inventory/);
    expect(run([listing({})], { pendingMatches: 1 })[0].details.reviewRequired).toBe(true);
    expect(run([listing({ sourceCode: 'string_research', sourceRole: 'research' })])[0].details.provisional).toBe(true);
  });
  it('detects aggregator, price and time-slot opportunities with stable fingerprints', () => {
    const ls = [
      supplied([offer({}), offer({ serviceDate: '2026-12-16', checkInUtc: '2026-12-16T15:00:00.000Z', checkOutUtc: '2026-12-16T21:00:00.000Z' })]),
      listing({ offers: [theirs({}), theirs({ serviceDate: '2026-12-16', checkInUtc: '2026-12-16T13:00:00.000Z', checkOutUtc: '2026-12-16T19:00:00.000Z' })] }),
    ];
    const opps = run(ls);
    expect(opps.map((o) => [o.type, o.label])).toEqual([
      ['aggregator_to_direct_candidate', 'Potential direct partnership'],
      ['price_disadvantage', 'Observed platform price difference'],
      ['time_slot_gap', 'Observed coverage gap'],
    ]);
    expect(opps.every((o) => typeof o.details.summary === 'string')).toBe(true);
    expect(run(ls).map((o) => o.fingerprint)).toEqual(opps.map((o) => o.fingerprint));
    expect(new Set(opps.map((o) => o.fingerprint)).size).toBe(3);
  });
  it('requires MORE than $20 and the supplied side being higher', () => {
    expect(run([supplied([offer({})]), listing({ offers: [theirs({ priceCents: 11900 })] })]).map((o) => o.type)).toEqual(['aggregator_to_direct_candidate']);
    expect(run([supplied([offer({})]), listing({ offers: [theirs({ priceCents: 19900 })] })]).map((o) => o.type)).toEqual(['aggregator_to_direct_candidate']);
  });
});

describe('diffSnapshots', () => {
  const so = (o: Partial<SnapOffer>): SnapOffer => ({ listingKey: 'A', serviceDate: '2026-12-14', checkInUtc: '2026-12-14T15:00:00.000Z', checkOutUtc: '2026-12-14T21:00:00.000Z', roomCategory: 'Standard King', feeBasis: 'all_in', priceCents: 10000, availability: 'available', observedAt: 't', ...o });
  const snap = (listingKeys: string[], offers: SnapOffer[] = [], flags: Partial<SnapshotView> = {}): SnapshotView => ({ listingKeys, offers, complete: false, partial: false, ...flags });
  const types = (priors: SnapshotView[], cur: SnapshotView) => diffSnapshots(priors, cur).map((c) => `${c.type}:${c.listingKey}`);
  it('treats the first successful snapshot as a baseline', () => {
    expect(types([], snap(['A', 'B']))).toEqual([]);
    expect(types([snap(['A'], [], { partial: true })], snap(['A', 'B']))).toEqual([]); // partial collection is not a baseline
  });
  it('detects new listings, price changes, new windows and availability changes', () => {
    const prior = snap(['A'], [so({})]);
    expect(types([prior], snap(['A', 'B'], [so({}), so({ listingKey: 'B' })]))).toEqual(['new_listing:B']);
    expect(types([prior], snap(['A'], [so({ priceCents: 11500 })]))).toEqual([]); // exactly 15% is not > 15%
    expect(diffSnapshots([prior], snap(['A'], [so({ priceCents: 8300 })]))).toMatchObject([{ type: 'price_change', before: { priceCents: 10000 }, after: { priceCents: 8300 } }]);
    expect(types([prior], snap(['A'], [so({}), so({ checkInUtc: '2026-12-14T17:00:00.000Z', checkOutUtc: '2026-12-14T23:00:00.000Z' })]))).toEqual(['new_time_window:A']);
    expect(types([prior], snap(['A'], [so({}), so({ serviceDate: '2026-12-19' })]))).toEqual([]); // a new date is not a new window
    expect(types([prior], snap(['A'], [so({ availability: 'unavailable' })]))).toEqual(['availability_change:A']);
    expect(types([prior], snap(['A'], [so({ availability: 'unknown' })]))).toEqual([]);
    expect(types([snap(['A'], [so({ priceCents: null })])], snap(['A'], [so({ priceCents: 9000 })]))).toEqual([]); // unknown baseline price
  });
  it('compares price against the most recent prior observation', () => {
    expect(types([snap(['A'], [so({})]), snap(['A'], [so({ priceCents: 8000 })])], snap(['A'], [so({ priceCents: 8000 })]))).toEqual([]);
  });
  it('never infers disappearance from partial or single scans', () => {
    const full = (keys: string[]) => snap(keys, [], { complete: true });
    expect(types([full(['A', 'B'])], snap(['A'], [], { partial: true }))).toEqual([]); // partial current
    expect(types([full(['A', 'B'])], snap(['A']))).toEqual([]); // current not a complete scan
    expect(types([full(['A', 'B'])], full(['A']))).toEqual([]); // only one complete scan without B
    expect(types([full(['A', 'B']), full(['A'])], full(['A']))).toEqual(['not_observed:B']);
    expect(types([full(['A', 'B']), full(['A']), snap([], [], { partial: true })], full(['A']))).toEqual(['not_observed:B']); // failed/partial run in between changes nothing
    expect(types([full(['A', 'B']), full(['A']), snap(['B'], [], { partial: true })], full(['A']))).toEqual([]); // B was seen again since
  });
});
