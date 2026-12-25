// Entity matching. Scores are heuristics, not probabilities.
import { extractZip, haversineKm, nameSimilarity, normalizeAddress } from './normalize';

export const AUTO_NAME_THRESHOLD = 0.9;
export const REVIEW_NAME_THRESHOLD = 0.8;
const GEO_CONTRADICTION_KM = 1;

export interface MatchRecord {
  name: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
}
export interface MatchCandidate {
  hotelId: string;
  score: number;
  reasons: string[];
}
export type MatchDecision =
  | { decision: 'auto'; hotelId: string; candidates: MatchCandidate[] }
  | { decision: 'review'; candidates: MatchCandidate[] }
  | { decision: 'new'; candidates: [] };

interface Evaluated extends MatchCandidate {
  auto: boolean;
  review: boolean;
}

function evaluate(incoming: MatchRecord, hotel: MatchRecord & { id: string }): Evaluated {
  const name = nameSimilarity(incoming.name, hotel.name);
  const a = normalizeAddress(incoming.address);
  const b = normalizeAddress(hotel.address);
  const zipA = extractZip(incoming.address);
  const zipB = extractZip(hotel.address);
  const addr: 'same' | 'conflict' | 'missing' = !a || !b ? 'missing' : a === b && !(zipA && zipB && zipA !== zipB) ? 'same' : 'conflict';
  const km =
    incoming.latitude != null && incoming.longitude != null && hotel.latitude != null && hotel.longitude != null
      ? haversineKm(incoming.latitude, incoming.longitude, hotel.latitude, hotel.longitude)
      : null;
  const geoContradiction = km != null && km > GEO_CONTRADICTION_KM;

  const reasons = [`Name similarity ${name.toFixed(2)}`];
  reasons.push(addr === 'same' ? 'Same normalized street address' : addr === 'conflict' ? 'Street addresses differ' : 'Address missing on one side');
  if (km != null) reasons.push(`Coordinates ${km.toFixed(2)} km apart`);

  // Auto only on exact address + strong name with nothing contradicting. Brand or proximity alone never merges.
  const auto = addr === 'same' && name >= AUTO_NAME_THRESHOLD && !geoContradiction;
  // Review: strong-ish name without a confirming address, or the same address under a different name.
  const review = !auto && (name >= REVIEW_NAME_THRESHOLD || addr === 'same');
  const score = 0.6 * name + 0.3 * (addr === 'same' ? 1 : addr === 'missing' ? 0.5 : 0) + 0.1 * (km == null ? 0.5 : km <= 0.15 ? 1 : 0);
  return { hotelId: hotel.id, score: Math.round(score * 100) / 100, reasons, auto, review };
}

/** Decide whether an incoming record is an existing hotel (auto), needs a human (review) or is new. */
export function matchHotel(incoming: MatchRecord, hotels: (MatchRecord & { id: string })[]): MatchDecision {
  const evaluated = hotels.map((h) => evaluate(incoming, h));
  const strip = ({ hotelId, score, reasons }: Evaluated): MatchCandidate => ({ hotelId, score, reasons });
  const autos = evaluated.filter((e) => e.auto);
  const candidates = evaluated
    .filter((e) => e.auto || e.review)
    .sort((x, y) => y.score - x.score)
    .slice(0, 5)
    .map(strip);
  if (autos.length === 1) return { decision: 'auto', hotelId: autos[0].hotelId, candidates };
  if (candidates.length) return { decision: 'review', candidates }; // includes "two hotels both look like an exact match"
  return { decision: 'new', candidates: [] };
}

/** Score one specific pair (used when a reviewer un-matches a listing). */
export function scoreCandidate(incoming: MatchRecord, hotel: MatchRecord & { id: string }): MatchCandidate {
  const { hotelId, score, reasons } = evaluate(incoming, hotel);
  return { hotelId, score, reasons };
}
