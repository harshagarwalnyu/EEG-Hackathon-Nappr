// Founder inventory CSVs (hotels + rates) -> normalized observations.
// Real headers are unknown until an authorized import, so each logical field accepts aliases.
// Error reasons never contain raw row content.
import { CsvError, parseCsvObjects } from '../csv';
import { fingerprint } from '../domain/fingerprint';
import { nyServiceDate, parseUtc } from '../domain/normalize';
import type { Availability, FeeBasis, Provenance, SourceObservation } from '../../types/domain';

export const INVENTORY_ALIASES = {
  hotelId: ['hotel_id', 'hotelid', 'id', 'property_id'],
  name: ['name', 'hotel_name', 'property_name', 'title'],
  address: ['address', 'street_address', 'address_line_1', 'address1', 'street'],
  city: ['city'],
  state: ['state', 'state_code', 'region'],
  zip: ['zip', 'zipcode', 'zip_code', 'postal_code', 'postcode'],
  lat: ['latitude', 'lat'],
  lng: ['longitude', 'lng', 'lon', 'long'],
  hotelClass: ['star_rating', 'stars', 'hotel_class', 'star_class', 'class'],
  guestRating: ['guest_rating', 'review_score', 'review_rating', 'user_rating', 'rating'],
  ratingScale: ['rating_scale', 'guest_rating_scale', 'review_scale'],
  brand: ['brand', 'chain'],
  platform: ['platform', 'provider', 'supplier', 'integration', 'source'],
  category: ['product_category', 'category'],
  price: ['price', 'rate', 'amount', 'total_price', 'price_usd', 'total'],
  currency: ['currency', 'currency_code'],
  checkIn: ['check_in', 'checkin', 'check_in_utc', 'checkin_utc', 'check_in_time', 'start_time', 'start_utc', 'start'],
  checkOut: ['check_out', 'checkout', 'check_out_utc', 'checkout_utc', 'check_out_time', 'end_time', 'end_utc', 'end'],
  date: ['service_date', 'date', 'stay_date', 'check_in_date'],
  room: ['room_type', 'room_category', 'room_name', 'room'],
  availability: ['availability', 'available', 'is_available', 'status'],
  feeBasis: ['fee_basis', 'price_basis'],
  observedAt: ['observed_at', 'collected_at', 'fetched_at', 'snapshot_at'],
} as const;
type Field = keyof typeof INVENTORY_ALIASES;

export class CsvHeaderError extends CsvError {}
export const TOO_WIDE = 'More columns than the header (put quotes around values that contain a comma)';
export interface CsvRowError {
  file: 'hotels' | 'rates';
  row: number;
  reason: string;
}
export interface InventoryReport {
  hotels: { input: number; accepted: number; rejected: number };
  rates: { input: number; accepted: number; rejected: number; filteredNonLeisure: number; unmatchedHotelId: number; duplicatesInFile: number };
  errors: CsvRowError[]; // capped
  errorsTruncated: boolean;
  snapshotKey: string;
  observedAt: string;
}
const MAX_ERRORS = 50;

/** Reader bound to a file's headers: get(values, field) returns the first aliased column's value or ''. */
export function aliasReader<F extends string>(headers: string[], aliases: Record<F, readonly string[]>, required: F[], file: string) {
  const col = {} as Record<F, string | undefined>;
  for (const f of Object.keys(aliases) as F[]) col[f] = aliases[f].find((a) => headers.includes(a));
  const missing = required.filter((f) => !col[f]);
  if (missing.length) throw new CsvHeaderError(`${file} CSV is missing required column(s): ${missing.map((f) => aliases[f][0]).join(', ')}`);
  return { has: (f: F) => Boolean(col[f]), get: (v: Record<string, string>, f: F) => (col[f] ? (v[col[f]!] ?? '') : '') };
}

export function parseNumber(s: string): number | null {
  const n = Number(s.replace(/[$,\s]/g, ''));
  return s.trim() === '' || !Number.isFinite(n) ? null : n;
}
export function parseAvailability(s: string): Availability {
  const v = s.trim().toLowerCase();
  if (['available', 'true', '1', 'yes', 'y', 'open', 'bookable'].includes(v)) return 'available';
  if (['unavailable', 'false', '0', 'no', 'n', 'sold_out', 'sold out', 'closed'].includes(v)) return 'unavailable';
  return 'unknown';
}
export function parseFeeBasis(s: string): FeeBasis {
  const v = s.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['all_in', 'total', 'inclusive', 'tax_inclusive'].includes(v)) return 'all_in';
  if (['pre_tax', 'base', 'exclusive', 'tax_exclusive'].includes(v)) return 'pre_tax';
  return 'unknown';
}

/** Shared offer-field validation for inventory and competitor rows. Returns an offer or a rejection reason. */
export function parseOffer(f: { date: string; checkIn: string; checkOut: string; price: string; currency: string; room: string; availability: string; feeBasis: string }):
  | { offer: NonNullable<SourceObservation['offer']> }
  | { reason: string } {
  if (f.currency && f.currency.toUpperCase() !== 'USD') return { reason: 'Non-USD currency' };
  const checkInUtc = f.checkIn ? parseUtc(f.checkIn) : null;
  const checkOutUtc = f.checkOut ? parseUtc(f.checkOut) : null;
  if (f.checkIn && !checkInUtc) return { reason: 'Malformed check-in timestamp' };
  if (f.checkOut && !checkOutUtc) return { reason: 'Malformed check-out timestamp' };
  if (checkInUtc && checkOutUtc && checkOutUtc <= checkInUtc) return { reason: 'Check-out is not after check-in' };
  if (f.date && !/^\d{4}-\d{2}-\d{2}$/.test(f.date)) return { reason: 'Malformed service date (expected YYYY-MM-DD)' };
  const serviceDate = f.date || (checkInUtc ? nyServiceDate(checkInUtc) : '');
  if (!serviceDate) return { reason: 'Missing service date and check-in time' };
  let priceCents: number | null = null;
  if (f.price) {
    const p = parseNumber(f.price);
    if (p == null || p <= 0) return { reason: 'Invalid price' };
    priceCents = Math.round(p * 100);
  }
  return {
    offer: { serviceDate, checkInUtc, checkOutUtc, roomCategory: f.room || null, feeBasis: parseFeeBasis(f.feeBasis), priceCents, currency: 'USD', availability: parseAvailability(f.availability) },
  };
}

export function parseInventoryCsvs(
  hotelsCsv: string,
  ratesCsv: string,
  opts: { sourceCode: string; provenance: Provenance; observedAt?: string; defaultPlatform?: string },
): { observations: SourceObservation[]; report: InventoryReport } {
  const errors: CsvRowError[] = [];
  let errorCount = 0;
  const reject = (file: CsvRowError['file'], row: number, reason: string) => {
    errorCount++;
    if (errors.length < MAX_ERRORS) errors.push({ file, row, reason });
  };

  // ---- hotels ----
  const h = parseCsvObjects(hotelsCsv);
  const hr = aliasReader<Field>(h.headers, INVENTORY_ALIASES, ['hotelId', 'name'], 'Hotels');
  type HotelBase = Omit<SourceObservation, 'offer' | 'observedAt' | 'platform'> & { platform: string | null };
  const hotels = new Map<string, HotelBase>();
  let hotelsRejected = 0;
  for (const { row, tooWide, values: v } of h.records) {
    const fail = (reason: string) => (hotelsRejected++, reject('hotels', row, reason));
    if (tooWide) { fail(TOO_WIDE); continue; }
    const id = hr.get(v, 'hotelId');
    const name = hr.get(v, 'name');
    if (!id) { fail('Missing hotel_id'); continue; }
    if (!name) { fail('Missing hotel name'); continue; }
    if (hotels.has(id)) { fail('Duplicate hotel_id'); continue; }
    const num = (f: Field, min: number, max: number): number | null | 'bad' => {
      const raw = hr.get(v, f);
      if (!raw) return null;
      const n = parseNumber(raw);
      return n == null || n < min || n > max ? 'bad' : n;
    };
    const lat = num('lat', -90, 90);
    const lng = num('lng', -180, 180);
    const cls = num('hotelClass', 0, 5);
    const rating = num('guestRating', 0, 100);
    const scale = num('ratingScale', 1, 100);
    if (lat === 'bad' || lng === 'bad') { fail('Invalid coordinates'); continue; }
    if (cls === 'bad' || rating === 'bad' || scale === 'bad') { fail('Invalid class or rating value'); continue; }
    const cityLine = [hr.get(v, 'city'), [hr.get(v, 'state'), hr.get(v, 'zip')].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    hotels.set(id, {
      sourceCode: opts.sourceCode,
      provenance: opts.provenance,
      externalHotelId: id,
      hotelName: name,
      address: [hr.get(v, 'address'), cityLine].filter(Boolean).join(', ') || null,
      latitude: lat != null && lng != null ? lat : null,
      longitude: lat != null && lng != null ? lng : null,
      brand: hr.get(v, 'brand') || null,
      hotelClass: cls,
      guestRating: rating,
      guestRatingScale: scale,
      platform: hr.get(v, 'platform') || null,
      productType: 'day_room',
      sourceUrl: null,
    });
  }

  // ---- rates ----
  const r = parseCsvObjects(ratesCsv);
  const rr = aliasReader<Field>(r.headers, INVENTORY_ALIASES, ['hotelId', 'category', 'price'], 'Rates');
  if (!rr.has('checkIn') && !rr.has('date')) throw new CsvHeaderError('Rates CSV needs a check-in timestamp or a service date column');
  const stats = { input: r.records.length, accepted: 0, rejected: 0, filteredNonLeisure: 0, unmatchedHotelId: 0, duplicatesInFile: 0 };
  const seen = new Set<string>();
  const offers: { hotelId: string; platform: string | null; observedAt: string | null; offer: NonNullable<SourceObservation['offer']> }[] = [];
  let maxObserved: string | null = null;
  for (const { row, tooWide, values: v } of r.records) {
    const fail = (reason: string) => (stats.rejected++, reject('rates', row, reason));
    if (tooWide) { fail(TOO_WIDE); continue; }
    if (rr.get(v, 'category').toLowerCase() !== 'leisure') { stats.filteredNonLeisure++; continue; }
    const hotelId = rr.get(v, 'hotelId');
    if (!hotels.has(hotelId)) { stats.unmatchedHotelId++; fail('hotel_id not found among accepted hotels'); continue; }
    const rawObserved = rr.get(v, 'observedAt');
    const observedAt = rawObserved ? parseUtc(rawObserved) : null;
    if (rawObserved && !observedAt) { fail('Malformed observed_at timestamp'); continue; }
    const parsed = parseOffer({
      date: rr.get(v, 'date'), checkIn: rr.get(v, 'checkIn'), checkOut: rr.get(v, 'checkOut'), price: rr.get(v, 'price'),
      currency: rr.get(v, 'currency'), room: rr.get(v, 'room'), availability: rr.get(v, 'availability'), feeBasis: rr.get(v, 'feeBasis'),
    });
    if ('reason' in parsed) { fail(parsed.reason); continue; }
    const key = fingerprint(hotelId, JSON.stringify(parsed.offer));
    if (seen.has(key)) { stats.duplicatesInFile++; continue; }
    seen.add(key);
    stats.accepted++;
    if (observedAt && (!maxObserved || observedAt > maxObserved)) maxObserved = observedAt;
    offers.push({ hotelId, platform: rr.get(v, 'platform') || null, observedAt, offer: parsed.offer });
  }

  // A collection is identified by its explicit observed_at when the file has one, else by file content,
  // so replaying the same file is a no-op. ponytail: an identical later file WITHOUT observed_at is
  // indistinguishable from a replay; ask the feed owner for a collection timestamp column.
  const snapshotKey = maxObserved ? `obs:${maxObserved}` : `sha:${fingerprint(hotelsCsv.trim(), ratesCsv.trim())}`;
  const snapshotAt = maxObserved ?? opts.observedAt ?? new Date().toISOString();
  const platform = (b: HotelBase, p: string | null) => p ?? b.platform ?? opts.defaultPlatform ?? 'hotelsbyday';
  const withOffers = new Set(offers.map((o) => o.hotelId));
  const observations: SourceObservation[] = [
    ...offers.map((o) => ({ ...hotels.get(o.hotelId)!, platform: platform(hotels.get(o.hotelId)!, o.platform), observedAt: o.observedAt ?? snapshotAt, offer: o.offer })),
    // hotels without any accepted rate still exist as listings
    ...[...hotels.values()].filter((b) => !withOffers.has(b.externalHotelId!)).map((b) => ({ ...b, platform: platform(b, null), observedAt: snapshotAt, offer: null })),
  ];
  return {
    observations,
    report: {
      hotels: { input: h.records.length, accepted: hotels.size, rejected: hotelsRejected },
      rates: stats,
      errors,
      errorsTruncated: errorCount > errors.length,
      snapshotKey,
      observedAt: snapshotAt,
    },
  };
}
