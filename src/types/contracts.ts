// Cross-package function contracts (W0). Implementations must satisfy these types:
//   W1 data      -> src/lib/db/ingest.ts          (IngestObservations, RecomputeHotel, ResolveMatch, UnmatchListing)
//   W2 research  -> src/lib/jobs/discover.ts      (runDiscovery: JobHandler)
//                   src/lib/jobs/research.ts      (runResearch: JobHandler)
//                   src/lib/ai/outreach.ts        (generateOutreachDraft: GenerateOutreachDraft)
//                   src/lib/sources/capability.ts (researchCapability: () => ResearchCapability)
//   W4 workflow  -> src/lib/jobs/queue.ts builds JobContext and persists JobResult.
import type { Sql } from '../lib/db/client';
import type { CoverageMeta, JobType, Provenance, RunStatus, SourceObservation } from './domain';

export interface RunRow {
  id: string;
  workspaceId: string;
  jobType: JobType;
  requestedBy: string | null;
  scope: Record<string, unknown>; // discover: {market, query?, limit?}; research: {hotelId}; refresh: {sourceCode, market?}
  status: RunStatus;
  attempt: number;
}

export interface JobContext {
  sql: Sql;
  run: RunRow;
  /** Persist an append-only run event AFTER the stage actually happened. Messages must be safe (no secrets/private rows). */
  event(stage: string, status: 'info' | 'ok' | 'warn' | 'error', message: string): Promise<void>;
  /** Epoch ms. Stop starting new external work after this; return status 'partial'. */
  deadlineAt: number;
}

export interface JobResult {
  status: 'succeeded' | 'partial' | 'failed';
  counts: Record<string, number>;
  coverage: CoverageMeta | null;
  providerMode: 'live' | 'fixture' | 'n/a';
  result: { leadIds: string[]; hotelIds: string[] };
  error?: string; // sanitized, user-safe
}
export type JobHandler = (ctx: JobContext) => Promise<JobResult>;

export interface IngestInput {
  workspaceId: string;
  runId: string | null;
  sourceCode: string; // must exist in sources for the workspace
  observations: SourceObservation[]; // already schema-validated
  /** null for open-ended collections (web discovery): no snapshot diff, no alerts. */
  snapshot: null | {
    scopeKey: string; // 'all' or 'market:<market>'
    snapshotKey: string; // stable identity of this collection; replay of same key is a no-op
    observedAt: string;
    complete: boolean;
    partial: boolean;
  };
  /** Market to assign to NEW hotels that have no coordinates (e.g. discovery scope). */
  defaultMarket?: string;
}
export interface IngestResult {
  hotelsCreated: number;
  hotelsMatched: number;
  matchesQueued: number;
  listingsUpserted: number;
  observationsInserted: number;
  observationsDuplicate: number;
  alertsCreated: number;
  hotelIds: string[];
  leadIds: string[];
  /** sourceKey -> canonical hotel id (null while match review is pending). */
  hotelIdBySourceKey: Record<string, string | null>;
}
/** Resolve identity, upsert listings/sightings/observations, recompute leads + opportunities, diff snapshot -> alerts. Idempotent. */
export type IngestObservations = (sql: Sql, input: IngestInput) => Promise<IngestResult>;
/** Stable per-source key for an observation: externalHotelId or a hash of normalized name+address. */
export type SourceKeyFor = (o: Pick<SourceObservation, 'externalHotelId' | 'hotelName' | 'address'>) => string;
/** Recompute lead score + opportunities for one hotel from stored facts. Never changes lead.status. */
export type RecomputeHotel = (sql: Sql, workspaceId: string, hotelId: string) => Promise<{ leadId: string }>;
export type ResolveMatch = (
  sql: Sql,
  input: { workspaceId: string; matchId: string; action: 'match' | 'keep_separate'; hotelId?: string; reviewer: string },
) => Promise<{ hotelId: string }>;
/** Undo a (possibly automatic) match: listing goes back to the review queue; original hotel keeps its history. */
export type UnmatchListing = (
  sql: Sql,
  input: { workspaceId: string; listingId: string; reviewer: string },
) => Promise<{ matchId: string }>;

export interface ResearchCapability {
  status: 'live configured' | 'fixture' | 'not configured';
  detail: string; // why, and what to configure
}
export type GenerateOutreachDraft = (
  sql: Sql,
  input: { workspaceId: string; leadId: string; contactId?: string | null },
) => Promise<{ subject: string; body: string; evidenceIds: string[]; contactId: string | null; generatedBy: 'llm' | 'fixture'; provenance: Provenance }>;
