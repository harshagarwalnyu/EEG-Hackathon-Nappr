// Opportunity detection. Pure: stored facts in, opportunity drafts with stable fingerprints out.
// `new_competitor_listing` is produced by the snapshot diff (src/lib/db/ingest.ts), not here.
import type { OpportunityType, Provenance, SourceRole } from '../../types/domain';
import { compareOffers, MATERIAL_PRICE_DIFF_CENTS, roomKey, type Offer } from './comparison';
import { fingerprint } from './fingerprint';
import { usd } from './normalize';

export const LABELS = {
  new_inventory_candidate: 'Not found in supplied inventory',
  aggregator_to_direct_candidate: 'Potential direct partnership',
  price_disadvantage: 'Observed platform price difference',
  time_slot_gap: 'Observed coverage gap',
  new_competitor_listing: 'Newly observed competitor listing',
} as const satisfies Record<OpportunityType, string>;

export interface OppListing {
  sourceCode: string;
  sourceRole: SourceRole;
  platform: string;
  productType: 'day_room' | 'other' | 'unknown';
  provenance: Provenance;
  offers: Offer[]; // latest snapshot for this listing
}
export interface OppInput {
  hotelId: string;
  listings: OppListing[];
  pendingMatches: number; // unresolved match candidates naming this hotel
  suppliedInventoryLoaded: boolean; // workspace has any supplied-inventory listing at all
}
export interface OpportunityDraft {
  type: OpportunityType;
  label: string;
  details: Record<string, unknown>; // always has `summary`
  provenance: Provenance;
  fingerprint: string;
}

export const opportunityFingerprint = (hotelId: string, type: OpportunityType, scope = '') => fingerprint('opp', hotelId, type, scope);
export const mixProvenance = (ps: Provenance[]): Provenance => (ps.includes('synthetic') ? 'synthetic' : ps.includes('private_partner') ? 'private_partner' : 'public');

export function detectOpportunities({ hotelId, listings, pendingMatches, suppliedInventoryLoaded }: OppInput): OpportunityDraft[] {
  const out: OpportunityDraft[] = [];
  const supplied = listings.filter((l) => l.sourceRole === 'supplied_inventory');
  const platforms = listings.filter((l) => (l.sourceRole === 'competitor' || l.sourceRole === 'direct') && l.productType !== 'other');
  const researchOnly = listings.filter((l) => l.sourceRole === 'research' && l.productType === 'day_room');
  const review = pendingMatches > 0 ? { reviewRequired: true, reviewNote: `${pendingMatches} unresolved match candidate(s) may be this hotel; resolve them before relying on this.` } : {};
  const names = (ls: OppListing[]) => [...new Set(ls.map((l) => l.sourceCode))].join(', ');
  const add = (type: OpportunityType, scope: string, details: Record<string, unknown>, from: OppListing[]) =>
    out.push({ type, label: LABELS[type], details: { ...details, ...review }, provenance: mixProvenance(from.map((l) => l.provenance)), fingerprint: opportunityFingerprint(hotelId, type, scope) });

  const presence = platforms.length ? platforms : researchOnly;
  if (!supplied.length && presence.length) {
    add('new_inventory_candidate', '', {
      summary: `Day-use presence observed on ${names(presence)}; no confident match in supplied partner inventory.`,
      caveat: suppliedInventoryLoaded
        ? 'Supplied inventory is not confirmed to be complete Nappr coverage, so this is not proof the hotel is missing from Nappr.'
        : 'No supplied partner inventory has been imported into this workspace yet, so every hotel appears as not found.',
      observedOn: [...new Set(presence.map((l) => l.sourceCode))],
      provisional: !platforms.length, // based only on open-ended web research
    }, presence);
  }
  if (supplied.length) {
    add('aggregator_to_direct_candidate', '', {
      summary: 'Listed in supplied partner (aggregator) inventory; whether Nappr already has a direct relationship is unconfirmed.',
      caveat: 'Direct status is unknown unless verified by Nappr. This is a candidate, not a confirmed conversion.',
    }, supplied);
  }

  const suppliedOffers = supplied.flatMap((l) => l.offers);
  for (const other of platforms) {
    if (!suppliedOffers.length || !other.offers.length) continue;
    const material = compareOffers(suppliedOffers, other.offers).filter((r) => r.comparable && r.diffCents! > MATERIAL_PRICE_DIFF_CENTS);
    if (material.length) {
      const worst = material.reduce((m, r) => (r.diffCents! > m.diffCents! ? r : m));
      add('price_disadvantage', other.sourceCode, {
        summary: `Supplied partner feed is priced above ${other.sourceCode} on ${material.length} comparable offer(s); largest gap ${usd(worst.diffCents!)} on ${worst.serviceDate} (${worst.roomCategory}).`,
        caveat: 'Supplied rates are partner-sourced observations, not verified Nappr retail prices.',
        comparedWith: other.sourceCode,
        thresholdCents: MATERIAL_PRICE_DIFF_CENTS,
        rows: material.slice(0, 10),
      }, [...supplied, other]);
    }

    // Windows seen on the other platform but not in the supplied feed, only where the supplied feed
    // has observations for the same date and room category (comparable coverage).
    const gaps = other.offers.filter((o) => {
      if (!o.checkInUtc || !o.checkOutUtc || !o.roomCategory || o.availability === 'unavailable') return false;
      const same = suppliedOffers.filter((s) => s.serviceDate === o.serviceDate && roomKey(s.roomCategory) === roomKey(o.roomCategory) && s.checkInUtc && s.checkOutUtc);
      return same.length > 0 && !same.some((s) => s.checkInUtc === o.checkInUtc && s.checkOutUtc === o.checkOutUtc);
    });
    if (gaps.length) {
      add('time_slot_gap', other.sourceCode, {
        summary: `${other.sourceCode} shows ${gaps.length} time window(s) not observed in the supplied feed for the same date and room.`,
        caveat: 'A window missing from the supplied feed is an observed coverage gap, not confirmed unavailability.',
        comparedWith: other.sourceCode,
        windows: gaps.slice(0, 10).map((o) => ({
          serviceDate: o.serviceDate,
          roomCategory: o.roomCategory,
          checkInUtc: o.checkInUtc,
          checkOutUtc: o.checkOutUtc,
          suppliedWindows: suppliedOffers
            .filter((s) => s.serviceDate === o.serviceDate && roomKey(s.roomCategory) === roomKey(o.roomCategory))
            .map((s) => ({ checkInUtc: s.checkInUtc, checkOutUtc: s.checkOutUtc })),
        })),
      }, [...supplied, other]);
    }
  }
  return out;
}
