// Generic competitor observation CSV: manual observations of permitted sources, or
// labeled synthetic test data. One row = one listing sighting, optionally with one offer.
//
// Columns (header names are case-insensitive):
//   observed_at*   UTC timestamp of the collection (required: makes a later identical collection a new snapshot)
//   hotel_name*    name as shown on the platform
//   source_code    optional; when present, only rows for the source selected at import are read
//   address, latitude, longitude, external_hotel_id, platform, product_type (day_room|other|unknown),
//   source_url, brand, hotel_class (stars), guest_rating, guest_rating_scale, market
//   service_date (YYYY-MM-DD, America/New_York), check_in_utc, check_out_utc, room_category,
//   fee_basis (all_in|pre_tax|unknown), price_usd, currency (USD only), availability
// Leave all offer columns empty to record listing presence only. Unknown values stay empty; never enter 0.
import { parseCsvObjects } from '../csv';
import { fingerprint } from '../domain/fingerprint';
import { parseUtc } from '../domain/normalize';
import { MARKETS, sourceObservationSchema, type Market, type Provenance, type SourceObservation } from '../../types/domain';
import { TOO_WIDE, aliasReader, parseNumber, parseOffer } from './csv-inventory';

const COLS = {
  observedAt: ['observed_at'], hotelName: ['hotel_name', 'name'], sourceCode: ['source_code'], address: ['address'],
  lat: ['latitude', 'lat'], lng: ['longitude', 'lng', 'lon'], externalId: ['external_hotel_id', 'external_id'],
  platform: ['platform'], productType: ['product_type'], sourceUrl: ['source_url', 'url'], brand: ['brand'],
  hotelClass: ['hotel_class', 'star_rating'], guestRating: ['guest_rating'], ratingScale: ['guest_rating_scale'], market: ['market'],
  date: ['service_date'], checkIn: ['check_in_utc', 'check_in'], checkOut: ['check_out_utc', 'check_out'], room: ['room_category', 'room_type'],
  feeBasis: ['fee_basis'], price: ['price_usd', 'price'], currency: ['currency'], availability: ['availability'],
} as const;
type Col = keyof typeof COLS;
const HEADER = 'source_code,observed_at,hotel_name,address,latitude,longitude,external_hotel_id,platform,product_type,source_url,brand,hotel_class,guest_rating,guest_rating_scale,market,service_date,check_in_utc,check_out_utc,room_category,fee_basis,price_usd,currency,availability';

/** Downloadable template. EXAMPLE rows are rejected on import so they can never become data. */
export const COMPETITOR_CSV_TEMPLATE = [
  HEADER,
  'dayuse,2026-12-12T15:00:00Z,EXAMPLE Hotel One (delete this row),"100 Example St, New York, NY 10001",,,,dayuse,day_room,https://example.com/listing,,4,8.5,10,midtown,2026-12-14,2026-12-14T15:00:00Z,2026-12-14T21:00:00Z,Standard King,all_in,129.00,USD,available',
  'dayuse,2026-12-12T15:00:00Z,EXAMPLE Hotel Two listing only (delete this row),"200 Example Ave, New York, NY 10001",,,,dayuse,day_room,,,,,,,,,,,,,,',
  '',
].join('\r\n');

export interface CompetitorReport {
  input: number; // rows for the selected source
  accepted: number;
  rejected: number;
  duplicatesInFile: number;
  skippedOtherSource: number; // rows whose source_code names a different source
  errors: { row: number; reason: string }[]; // capped at 50, reasons only
}

export function parseCompetitorCsv(
  text: string,
  opts: { sourceCode: string; provenance: Provenance },
): { observations: SourceObservation[]; report: CompetitorReport; snapshotKey: string; observedAt: string; scopeKey: string } {
  const { headers, records } = parseCsvObjects(text);
  const c = aliasReader<Col>(headers, COLS, ['observedAt', 'hotelName'], 'Competitor');
  const report: CompetitorReport = { input: 0, accepted: 0, rejected: 0, duplicatesInFile: 0, skippedOtherSource: 0, errors: [] };
  const observations: SourceObservation[] = [];
  const seen = new Set<string>();
  const markets = new Set<string>();
  let maxObserved = '';

  for (const { row, tooWide, values: v } of records) {
    const rowSource = c.get(v, 'sourceCode').toLowerCase();
    if (!tooWide && rowSource && rowSource !== opts.sourceCode) { report.skippedOtherSource++; continue; }
    report.input++;
    const fail = (reason: string) => { report.rejected++; if (report.errors.length < 50) report.errors.push({ row, reason }); };
    if (tooWide) { fail(TOO_WIDE); continue; }
    const hotelName = c.get(v, 'hotelName');
    if (!hotelName) { fail('Missing hotel_name'); continue; }
    if (/^example\b/i.test(hotelName)) { fail('Template example row'); continue; }
    const observedAt = parseUtc(c.get(v, 'observedAt'));
    if (!observedAt) { fail('Missing or malformed observed_at timestamp'); continue; }

    const offerFields = { date: c.get(v, 'date'), checkIn: c.get(v, 'checkIn'), checkOut: c.get(v, 'checkOut'), price: c.get(v, 'price'), currency: c.get(v, 'currency'), room: c.get(v, 'room'), availability: c.get(v, 'availability'), feeBasis: c.get(v, 'feeBasis') };
    let offer: SourceObservation['offer'] = null;
    if (offerFields.date || offerFields.checkIn || offerFields.checkOut || offerFields.price) {
      const parsed = parseOffer(offerFields);
      if ('reason' in parsed) { fail(parsed.reason); continue; }
      offer = parsed.offer;
    }
    const num = (f: Col) => (c.get(v, f) ? parseNumber(c.get(v, f)) ?? NaN : null);
    const lat = num('lat');
    const lng = num('lng');
    const productType = c.get(v, 'productType').toLowerCase() || 'day_room';
    const candidate = {
      sourceCode: opts.sourceCode,
      provenance: opts.provenance,
      externalHotelId: c.get(v, 'externalId') || null,
      hotelName,
      address: c.get(v, 'address') || null,
      latitude: lat != null && lng != null ? lat : null,
      longitude: lat != null && lng != null ? lng : null,
      brand: c.get(v, 'brand') || null,
      hotelClass: num('hotelClass'),
      guestRating: num('guestRating'),
      guestRatingScale: num('ratingScale'),
      platform: c.get(v, 'platform') || opts.sourceCode,
      productType,
      sourceUrl: c.get(v, 'sourceUrl') || null,
      observedAt,
      offer,
    };
    const result = sourceObservationSchema.safeParse(candidate);
    if (!result.success) { fail(`Invalid ${result.error.issues[0].path.join('.') || 'row'}`); continue; } // field name only, never the value
    const key = fingerprint(JSON.stringify(result.data));
    if (seen.has(key)) { report.duplicatesInFile++; continue; }
    seen.add(key);
    report.accepted++;
    observations.push(result.data);
    markets.add(c.get(v, 'market').toLowerCase());
    if (observedAt > maxObserved) maxObserved = observedAt;
  }

  const only = markets.size === 1 ? [...markets][0] : '';
  return {
    observations,
    report,
    snapshotKey: `obs:${maxObserved}`,
    observedAt: maxObserved,
    // one market on every row = a market-scoped collection; anything else is treated as the whole source
    scopeKey: (MARKETS as readonly string[]).includes(only) ? `market:${only as Market}` : 'all',
  };
}
