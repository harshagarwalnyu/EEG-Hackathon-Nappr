// Quality screen: exclude documented motels / clearly unsuitable properties, flag unknowns.
import type { QualityState } from '../../types/domain';

export const MIN_CLASS = 2.5;
export const MIN_RATING_OUT_OF_10 = 6;

export interface QualityInput {
  name: string;
  propertyClass: number | null; // hotel class (stars) — not a guest rating
  guestRating: number | null;
  guestRatingScale: number | null;
}

/** Guest rating on a 0..10 scale, or null when the scale cannot be determined. */
export function ratingOutOf10(rating: number | null, scale: number | null): number | null {
  if (rating == null) return null;
  if (scale) return (rating / scale) * 10;
  return rating > 5 && rating <= 10 ? rating : null; // ≤5 without a scale could be /5 or /10: unknown
}

export function screenQuality(h: QualityInput): { state: QualityState; reason: string | null } {
  if (/\b(motel|hostel|motor (inn|lodge|court))\b/i.test(h.name)) return { state: 'excluded', reason: 'Name indicates a motel/hostel, outside the target profile' };
  if (h.propertyClass != null && h.propertyClass < MIN_CLASS) return { state: 'excluded', reason: `Hotel class ${h.propertyClass} is below the ${MIN_CLASS}-star target` };
  const rating = ratingOutOf10(h.guestRating, h.guestRatingScale);
  if (rating != null && rating < MIN_RATING_OUT_OF_10) return { state: 'excluded', reason: `Guest rating ${rating.toFixed(1)}/10 is below ${MIN_RATING_OUT_OF_10}/10` };
  const unknown = [h.propertyClass == null && 'hotel class', rating == null && (h.guestRating == null ? 'guest rating' : 'guest rating scale')].filter(Boolean);
  if (unknown.length) return { state: 'review', reason: `Unknown ${unknown.join(' and ')}: confirm the property fits the 2.5–5 star reputable profile` };
  return { state: 'ok', reason: null };
}
