import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMPETITOR_CSV_TEMPLATE, parseCompetitorCsv } from '../../src/lib/sources/csv-competitor';
import { CsvHeaderError, parseInventoryCsvs } from '../../src/lib/sources/csv-inventory';

const fx = (p: string) => readFileSync(`fixtures/demo/${p}`, 'utf8');
const opts = { sourceCode: 'partner_feed', provenance: 'synthetic' as const };
const inv = (hotels: string, rates: string) => parseInventoryCsvs(hotels, rates, opts);
const H = 'hotel_id,name,address\nA1,Alpha Hotel,"1 Main St, New York, NY"\n';

describe('parseInventoryCsvs', () => {
  it('reports input, accepted, rejected, filtered, unmatched and duplicate counts for the synthetic fixture', () => {
    const { observations, report } = inv(fx('inventory/hotels.csv'), fx('inventory/rates.csv'));
    expect(report.hotels).toEqual({ input: 9, accepted: 7, rejected: 2 });
    expect(report.rates).toEqual({ input: 57, accepted: 49, rejected: 4, filteredNonLeisure: 3, unmatchedHotelId: 1, duplicatesInFile: 1 });
    expect(observations).toHaveLength(49);
    expect(observations.every((o) => o.externalHotelId && o.offer?.currency === 'USD' && o.provenance === 'synthetic')).toBe(true);
    expect(new Set(observations.map((o) => o.platform))).toEqual(new Set(['hotelsbyday', 'byhours']));
    const reasons = report.errors.map((e) => `${e.file}:${e.reason}`).sort();
    expect(reasons).toEqual([
      'hotels:Invalid coordinates', 'hotels:Missing hotel name', 'rates:Invalid price', 'rates:Malformed check-in timestamp',
      'rates:Non-USD currency', 'rates:hotel_id not found among accepted hotels',
    ]);
    // reasons never echo row content
    expect(JSON.stringify(report.errors)).not.toMatch(/SYN-|25:99|EUR|north|Invalid Row St/);
  });
  it('keeps unknowns null instead of zero-filling and converts price to integer cents', () => {
    const { observations } = inv(H, 'hotel_id,product_category,check_in,check_out,price,room_type\nA1,leisure,2026-12-13T03:30:00Z,2026-12-13T09:30:00Z,129.99,King\nA1,leisure,2026-12-14T15:00:00Z,,,\n');
    expect(observations[0].offer).toMatchObject({ serviceDate: '2026-12-12', priceCents: 12999, feeBasis: 'unknown', availability: 'unknown', checkInUtc: '2026-12-13T03:30:00.000Z' });
    expect(observations[1].offer).toMatchObject({ serviceDate: '2026-12-14', priceCents: null, checkOutUtc: null, roomCategory: null });
  });
  it('rejects malformed or missing timestamps rather than guessing', () => {
    const { report } = inv(H, 'hotel_id,product_category,check_in,price\nA1,leisure,not-a-time,100\nA1,leisure,,100\nA1,leisure,2026-12-14 15:00,100\n');
    expect(report.rates).toMatchObject({ accepted: 1, rejected: 2 });
    expect(report.errors.map((e) => e.reason)).toEqual(['Malformed check-in timestamp', 'Missing service date and check-in time']);
  });
  it('accepts header aliases and keeps hotels without rates as listings', () => {
    const { observations, report } = inv('id,hotel_name,street_address,city,state,postal_code,lat,lon,stars,rating\nB7,Beta Inn,2 Side Ave,New York,NY,10002,40.71,-74.0,3,8.1\n', 'hotelid,category,rate,date\nB7,business,90,2026-12-14\n');
    expect(report.rates).toMatchObject({ input: 1, accepted: 0, filteredNonLeisure: 1 });
    expect(observations).toMatchObject([{ hotelName: 'Beta Inn', address: '2 Side Ave, New York, NY 10002', hotelClass: 3, guestRating: 8.1, guestRatingScale: null, offer: null }]);
  });
  it('fails closed on missing required columns', () => {
    expect(() => inv('name\nX\n', 'hotel_id,product_category,price,date\n')).toThrow(CsvHeaderError);
    expect(() => inv(H, 'hotel_id,price,date\nA1,10,2026-12-14\n')).toThrow(/product_category/);
  });
  it('identifies a collection by file content, or by observed_at when present', () => {
    const rates = 'hotel_id,product_category,price,date\nA1,leisure,100,2026-12-14\n';
    expect(inv(H, rates).report.snapshotKey).toBe(inv(H, rates).report.snapshotKey);
    expect(inv(H, rates.replace('100', '101')).report.snapshotKey).not.toBe(inv(H, rates).report.snapshotKey);
    const dated = (at: string) => inv(H, `hotel_id,product_category,price,date,observed_at\nA1,leisure,100,2026-12-14,${at}\n`).report;
    expect(dated('2026-12-11T10:00:00Z').snapshotKey).toBe('obs:2026-12-11T10:00:00.000Z');
    expect(dated('2026-12-12T10:00:00Z').snapshotKey).not.toBe(dated('2026-12-11T10:00:00Z').snapshotKey); // later identical values = new snapshot
  });
});

describe('parseCompetitorCsv', () => {
  const parse = (text: string, sourceCode = 'dayuse') => parseCompetitorCsv(text, { sourceCode, provenance: 'synthetic' });
  it('reads only the selected source from a multi-source file', () => {
    const r = parse(fx('competitor/snapshot-1.csv'));
    expect(r.report).toMatchObject({ input: 17, accepted: 17, rejected: 0, duplicatesInFile: 0, skippedOtherSource: 5 });
    expect(r).toMatchObject({ snapshotKey: 'obs:2026-12-11T14:00:00.000Z', observedAt: '2026-12-11T14:00:00.000Z', scopeKey: 'all' });
    expect(parse(fx('competitor/snapshot-1.csv'), 'hotelsbyday').report.accepted).toBe(3);
    expect(parse(fx('competitor/snapshot-2.csv')).snapshotKey).not.toBe(r.snapshotKey);
  });
  it('rejects template example rows so they never become data', () => {
    const r = parse(COMPETITOR_CSV_TEMPLATE);
    expect(r.report).toMatchObject({ input: 2, accepted: 0, rejected: 2 });
    expect(r.report.errors.every((e) => e.reason === 'Template example row')).toBe(true);
  });
  it('requires observed_at and reports reasons without row content', () => {
    expect(() => parse('hotel_name\nX\n')).toThrow(CsvHeaderError);
    const r = parse('observed_at,hotel_name,price_usd,service_date,latitude,longitude\nyesterday,=CMD(),10,2026-12-14,,\n2026-12-11T14:00:00Z,@Evil Hotel,0,2026-12-14,,\n2026-12-11T14:00:00Z,Fine Hotel,,,999,5\n2026-12-11T14:00:00Z,Listing Only Hotel,,,,\n');
    expect(r.report).toMatchObject({ input: 4, accepted: 1, rejected: 3 });
    expect(r.report.errors.map((e) => e.reason)).toEqual(['Missing or malformed observed_at timestamp', 'Invalid price', 'Invalid latitude']);
    expect(JSON.stringify(r.report.errors)).not.toMatch(/CMD|Evil|999/);
    expect(r.observations[0]).toMatchObject({ hotelName: 'Listing Only Hotel', offer: null, productType: 'day_room' });
  });
  it('scopes a collection to a market only when every row names the same one', () => {
    const row = (m: string) => `2026-12-11T14:00:00Z,Hotel ${m},${m}`;
    expect(parse(`observed_at,hotel_name,market\n${row('midtown')}\n`).scopeKey).toBe('market:midtown');
    expect(parse(`observed_at,hotel_name,market\n${row('midtown')}\n${row('jfk')}\n`).scopeKey).toBe('all');
  });
});

describe('rows shifted by an unquoted comma', () => {
  it('are rejected by both importers', () => {
    const c = parseCompetitorCsv('observed_at,hotel_name,address\n2026-12-12T15:00:00Z,A,1 Main St, Apt 2\n2026-12-12T15:00:00Z,B,"2 Main St, Apt 3"\n', { sourceCode: 'dayuse', provenance: 'synthetic' });
    expect(c.report).toMatchObject({ accepted: 1, rejected: 1, errors: [{ row: 1, reason: expect.stringContaining('More columns than the header') }] });
    const i = parseInventoryCsvs('hotel_id,name,address\n1,A,1 Main St, Apt 2\n2,B,2 Main St\n', 'hotel_id,product_category,price,date\n2,leisure,1,299,2026-12-14\n2,leisure,99,2026-12-14\n', { sourceCode: 'partner_feed', provenance: 'synthetic' });
    expect(i.report).toMatchObject({ hotels: { accepted: 1, rejected: 1 }, rates: { accepted: 1, rejected: 1 } });
  });
});
