// Shared domain contract (W0). Changes here go through the coordinator.
import { z } from 'zod';

export const MARKETS = ['midtown', 'penn_station', 'financial_district', 'jfk', 'laguardia', 'other_nyc'] as const;
export type Market = (typeof MARKETS)[number];
export const PRIORITY_MARKETS = ['midtown', 'penn_station', 'financial_district', 'jfk', 'laguardia'] as const;
export const MARKET_LABELS: Record<Market, string> = {
  midtown: 'Midtown',
  penn_station: 'Penn Station',
  financial_district: 'Financial District',
  jfk: 'JFK',
  laguardia: 'LaGuardia',
  other_nyc: 'Other NYC',
};

export const PROVENANCES = ['public', 'private_partner', 'synthetic'] as const;
export type Provenance = (typeof PROVENANCES)[number];
export type Availability = 'available' | 'unavailable' | 'unknown';
export type FeeBasis = 'all_in' | 'pre_tax' | 'unknown';
export type VerificationState = 'sourced' | 'provisional' | 'unverified';
export type SourceRole = 'supplied_inventory' | 'competitor' | 'direct' | 'research';
export type QualityState = 'ok' | 'review' | 'excluded';

export const LEAD_STATUSES = ['new', 'researching', 'ready', 'contacted', 'dismissed'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
// Partnership pipeline (one per lead). null on a lead = not in the pipeline yet.
export const PIPELINE_STAGES = ['qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured', 'closed_lost'] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
  qualified: 'Qualified',
  contacted: 'Contacted',
  responded: 'Responded',
  meeting_scheduled: 'Meeting scheduled',
  partnership_secured: 'Partnership secured',
  closed_lost: 'Closed lost',
};
/** Ledger event types. Outreach approval and export are recorded events, not stages. */
export type ConversionEventType = 'stage_changed' | 'outreach_approved' | 'outreach_exported';

export const OPPORTUNITY_TYPES = [
  'new_inventory_candidate',
  'aggregator_to_direct_candidate',
  'price_disadvantage',
  'time_slot_gap',
  'new_competitor_listing',
] as const;
export type OpportunityType = (typeof OPPORTUNITY_TYPES)[number];
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed';
export type JobType = 'discover' | 'research' | 'refresh' | 'import_competitor' | 'import_inventory';
export type AlertEventType = 'new_listing' | 'price_change' | 'new_time_window' | 'availability_change' | 'not_observed';

// Source codes seeded per workspace (scripts/seed + src/lib/db/sources.ts).
export const SOURCE_CODES = {
  suppliedInventory: 'partner_feed', // HotelsByDay integration feed (incl. some BYHOURS)
  dayuse: 'dayuse',
  hotelsbyday: 'hotelsbyday',
  byhours: 'byhours',
  daybreak: 'daybreakhotels',
  resortpass: 'resortpass',
  direct: 'direct_site',
  research: 'string_research',
} as const;

const isoDateTime = z.string().refine((s) => /\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s)), 'invalid ISO timestamp');

// Normalized adapter record. Unknown fields stay null; never zero-fill.
export const sourceObservationSchema = z.object({
  sourceCode: z.string().min(1),
  provenance: z.enum(PROVENANCES),
  externalHotelId: z.string().min(1).nullable(),
  hotelName: z.string().trim().min(1),
  address: z.string().trim().min(1).nullable(),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  brand: z.string().nullable(),
  hotelClass: z.number().min(0).max(5).nullable(),
  guestRating: z.number().min(0).nullable(),
  guestRatingScale: z.number().positive().nullable(),
  platform: z.string().min(1),
  productType: z.enum(['day_room', 'other', 'unknown']),
  sourceUrl: z.string().url().regex(/^https?:\/\//i, 'must be an http(s) URL').nullable(),
  observedAt: isoDateTime,
  offer: z
    .object({
      serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      checkInUtc: isoDateTime.nullable(),
      checkOutUtc: isoDateTime.nullable(),
      roomCategory: z.string().nullable(),
      feeBasis: z.enum(['all_in', 'pre_tax', 'unknown']),
      priceCents: z.number().int().positive().nullable(),
      currency: z.string().length(3),
      availability: z.enum(['available', 'unavailable', 'unknown']),
    })
    .nullable(),
});
export type SourceObservation = z.infer<typeof sourceObservationSchema>;

export interface CoverageMeta {
  scope: string;
  sourcesAttempted: string[];
  sourcesSucceeded: string[];
  observedAt: string;
  complete: boolean; // true only for an explicit complete scan of the scope
  limitations: string[];
  partialFailures: string[];
}

// Lead score. score null = component unknown.
export interface ComponentScore {
  score: number | null;
  reason: string;
  evidenceIds: string[];
}
export interface LeadComponents {
  dayUse: ComponentScore;
  location: ComponentScore;
  access: ComponentScore;
}
export interface LeadScore {
  score: number | null; // null = unscored (no component known)
  coverage: number; // sum of known weights, 0..1
  components: LeadComponents;
}
export const SCORE_WEIGHTS = { dayUse: 0.4, location: 0.35, access: 0.25 } as const;

// Evidence-backed research indicators stored on hotels.research (written by research jobs).
export interface HotelResearch {
  dayUse: { level: 'direct' | 'listed' | 'indirect' | 'negative' | 'unknown'; evidenceIds: string[] };
  location: { level: 'near_demand_center' | 'in_market' | 'other_nyc' | 'less_relevant' | 'unknown'; evidenceIds: string[] };
  access: { level: 'local' | 'centralized' | 'unknown'; evidenceIds: string[] };
  facts: { text: string; evidenceIds: string[] }[];
  limitations: string[];
  researchedAt: string;
  runId: string;
}

// One row of the comparable rate/time table. a = supplied inventory side, b = other platform.
export interface ComparisonSide {
  sourceCode: string;
  priceCents: number | null;
  feeBasis: FeeBasis;
  availability: Availability;
  observedAt: string;
}
export interface ComparisonRow {
  serviceDate: string;
  roomCategory: string | null;
  checkInUtc: string | null;
  checkOutUtc: string | null;
  a: ComparisonSide | null;
  b: ComparisonSide | null;
  comparable: boolean;
  reason: string | null; // why non-comparable
  diffCents: number | null; // a - b when comparable
}
