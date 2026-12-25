// Comparable rate/time checks. Two offers compare only when property, local service date,
// room category, time block and fee basis all match, both prices are known USD and both are available.
import type { Availability, ComparisonRow, ComparisonSide, FeeBasis } from '../../types/domain';
import { normalizeName } from './normalize';

export const MATERIAL_PRICE_DIFF_CENTS = 2000; // proposed threshold: more than $20

export interface Offer {
  sourceCode: string;
  serviceDate: string;
  checkInUtc: string | null;
  checkOutUtc: string | null;
  roomCategory: string | null;
  feeBasis: FeeBasis;
  priceCents: number | null;
  currency: string;
  availability: Availability;
  observedAt: string;
}

export const roomKey = (room: string | null) => (room ? normalizeName(room) : null);
const slotKey = (o: Offer) => `${o.serviceDate}|${roomKey(o.roomCategory)}|${o.checkInUtc}|${o.checkOutUtc}`;
const side = (o: Offer): ComparisonSide => ({ sourceCode: o.sourceCode, priceCents: o.priceCents, feeBasis: o.feeBasis, availability: o.availability, observedAt: o.observedAt });

// ponytail: one offer per slot per side (latest observation wins); extend if a platform lists several fee bases per slot.
function bySlot(offers: Offer[]): Map<string, Offer> {
  const m = new Map<string, Offer>();
  for (const o of offers) {
    const prev = m.get(slotKey(o));
    if (!prev || o.observedAt > prev.observedAt) m.set(slotKey(o), o);
  }
  return m;
}

function pairReason(a: Offer, b: Offer): string | null {
  if (a.currency !== 'USD' || b.currency !== 'USD') return 'Non-USD currency';
  if (a.priceCents == null || b.priceCents == null) return 'Price unknown on one side';
  if (a.feeBasis === 'unknown' || b.feeBasis === 'unknown') return 'Fee basis unknown';
  if (a.feeBasis !== b.feeBasis) return `Different fee basis (${a.feeBasis} vs ${b.feeBasis})`;
  if (a.availability !== 'available' || b.availability !== 'available') return 'Not observed as available on both sides';
  return null;
}

function soloReason(o: Offer, others: Offer[], otherLabel: string): string {
  if (!o.roomCategory) return 'Room category unknown';
  if (!o.checkInUtc || !o.checkOutUtc) return 'Time block unknown';
  const sameDate = others.filter((x) => x.serviceDate === o.serviceDate);
  if (!sameDate.length) return `No ${otherLabel} observation for this date`;
  return sameDate.some((x) => roomKey(x.roomCategory) === roomKey(o.roomCategory)) ? 'Different time block' : 'Different room category';
}

/** a = supplied-inventory side, b = one other platform, both for the SAME matched hotel. diffCents = a − b. */
export function compareOffers(a: Offer[], b: Offer[]): ComparisonRow[] {
  const ma = bySlot(a);
  const mb = bySlot(b);
  const rows: ComparisonRow[] = [];
  const base = (o: Offer) => ({ serviceDate: o.serviceDate, roomCategory: o.roomCategory, checkInUtc: o.checkInUtc, checkOutUtc: o.checkOutUtc });
  for (const [k, oa] of ma) {
    const ob = mb.get(k);
    const known = oa.roomCategory && oa.checkInUtc && oa.checkOutUtc;
    if (ob && known) {
      const reason = pairReason(oa, ob);
      rows.push({ ...base(oa), a: side(oa), b: side(ob), comparable: !reason, reason, diffCents: reason ? null : oa.priceCents! - ob.priceCents! });
    } else rows.push({ ...base(oa), a: side(oa), b: null, comparable: false, reason: soloReason(oa, b, 'other-platform'), diffCents: null });
  }
  for (const [k, ob] of mb) {
    if (ma.has(k) && ob.roomCategory && ob.checkInUtc && ob.checkOutUtc) continue;
    rows.push({ ...base(ob), a: null, b: side(ob), comparable: false, reason: soloReason(ob, a, 'supplied-inventory'), diffCents: null });
  }
  return rows.sort((x, y) => `${x.serviceDate}${x.checkInUtc}${x.roomCategory}`.localeCompare(`${y.serviceDate}${y.checkInUtc}${y.roomCategory}`));
}
