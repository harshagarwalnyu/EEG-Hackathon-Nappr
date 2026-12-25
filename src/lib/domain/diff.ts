// Snapshot diff. Pure. Compares one collection against earlier collections of the SAME
// source and scope. Positive observations (new listing, price, window, availability) may come from
// partial snapshots; absence ("not observed") needs two complete, non-partial scans.
import type { Availability, FeeBasis } from '../../types/domain';
import { roomKey } from './comparison';

export const PRICE_CHANGE_THRESHOLD = 0.15; // relative, strictly greater

export interface SnapOffer {
  listingKey: string;
  serviceDate: string;
  checkInUtc: string | null;
  checkOutUtc: string | null;
  roomCategory: string | null;
  feeBasis: FeeBasis;
  priceCents: number | null;
  availability: Availability;
  observedAt: string;
}
export interface SnapshotView {
  listingKeys: string[];
  offers: SnapOffer[];
  complete: boolean;
  partial: boolean;
}
export type Change =
  | { type: 'new_listing'; listingKey: string }
  | { type: 'price_change'; listingKey: string; before: SnapOffer; after: SnapOffer; pct: number }
  | { type: 'new_time_window'; listingKey: string; after: SnapOffer }
  | { type: 'availability_change'; listingKey: string; before: SnapOffer; after: SnapOffer }
  | { type: 'not_observed'; listingKey: string };

export const offerKey = (o: SnapOffer) => [o.listingKey, o.serviceDate, roomKey(o.roomCategory), o.checkInUtc, o.checkOutUtc, o.feeBasis].join('|');
const dateRoom = (o: SnapOffer) => [o.listingKey, o.serviceDate, roomKey(o.roomCategory)].join('|');

/** @param priors earlier snapshots of the same source+scope, oldest first. */
export function diffSnapshots(priors: SnapshotView[], current: SnapshotView): Change[] {
  // A baseline must be a successful (non-partial) collection, otherwise everything would look "new".
  if (!priors.some((p) => !p.partial)) return [];
  const changes: Change[] = [];
  const seenBefore = new Set(priors.flatMap((p) => p.listingKeys));
  const newListings = new Set(current.listingKeys.filter((k) => !seenBefore.has(k)));
  for (const listingKey of newListings) changes.push({ type: 'new_listing', listingKey });

  const lastPrior = new Map<string, SnapOffer>(); // most recent prior observation per exact offer
  const priorWindows = new Set<string>(); // listing|date|room|in|out ever seen
  const priorDateRooms = new Set<string>();
  for (const p of priors)
    for (const o of p.offers) {
      lastPrior.set(offerKey(o), o);
      priorDateRooms.add(dateRoom(o));
      priorWindows.add(`${dateRoom(o)}|${o.checkInUtc}|${o.checkOutUtc}`);
    }

  for (const after of current.offers) {
    if (newListings.has(after.listingKey)) continue; // already reported as a new listing
    const before = lastPrior.get(offerKey(after));
    if (before) {
      if (before.priceCents != null && before.priceCents > 0 && after.priceCents != null) {
        const pct = (after.priceCents - before.priceCents) / before.priceCents;
        if (Math.abs(pct) > PRICE_CHANGE_THRESHOLD) changes.push({ type: 'price_change', listingKey: after.listingKey, before, after, pct });
      }
      if (before.availability !== 'unknown' && after.availability !== 'unknown' && before.availability !== after.availability)
        changes.push({ type: 'availability_change', listingKey: after.listingKey, before, after });
    } else if (
      after.checkInUtc && after.checkOutUtc && after.availability !== 'unavailable' &&
      priorDateRooms.has(dateRoom(after)) && // same date+room was covered before, so this window is new
      !priorWindows.has(`${dateRoom(after)}|${after.checkInUtc}|${after.checkOutUtc}`)
    ) changes.push({ type: 'new_time_window', listingKey: after.listingKey, after });
  }

  // Absence: current scan complete, and the most recent earlier complete scan also lacks the listing,
  // with no sighting in any (partial) snapshot in between.
  if (current.complete && !current.partial) {
    const i = priors.findLastIndex((p) => p.complete && !p.partial);
    if (i >= 0) {
      const recent = new Set([...current.listingKeys, ...priors.slice(i).flatMap((p) => p.listingKeys)]);
      for (const k of seenBefore) if (!recent.has(k)) changes.push({ type: 'not_observed', listingKey: k });
    }
  }
  return changes;
}
