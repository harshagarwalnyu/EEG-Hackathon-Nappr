// HTTP API contract between the UI (W3) and route handlers (W4). Timestamps are ISO strings.
import { z } from 'zod';
import {
  LEAD_STATUSES,
  MARKETS,
  PIPELINE_STAGES,
  type ConversionEventType,
  type PipelineStage,
  type AlertEventType,
  type Availability,
  type ComparisonRow,
  type CoverageMeta,
  type FeeBasis,
  type HotelResearch,
  type JobType,
  type LeadComponents,
  type LeadStatus,
  type Market,
  type OpportunityType,
  type Provenance,
  type QualityState,
  type RunStatus,
  type SourceRole,
  type VerificationState,
} from './domain';
import type { ResearchCapability } from './contracts';

// Every non-2xx response has this body.
export interface ApiErrorBody {
  error: { code: string; message: string; correlationId: string; nextAction?: string };
}

// ---- request bodies (validated server-side with these schemas) ----
export const discoverBody = z.object({
  market: z.enum(MARKETS),
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(15).optional(),
});
export const researchBody = z.object({ hotelId: z.string().uuid() });
export const refreshBody = z.object({ sourceCode: z.string().min(1).max(40), market: z.enum(MARKETS).optional() });
export const importCompetitorBody = z.object({
  csv: z.string().min(1).max(1_000_000),
  sourceCode: z.string().min(1).max(40),
  provenance: z.enum(['public', 'synthetic']), // manual observations of public pages, or synthetic test data
  complete: z.boolean().default(false), // "this file is a complete scan of the source for its scope"
  commit: z.boolean().default(false), // false = preview only
});
export const resolveMatchBody = z.object({ action: z.enum(['match', 'keep_separate']), hotelId: z.string().uuid().optional() });
export const patchLeadBody = z.object({ status: z.enum(['new', 'ready', 'contacted', 'dismissed']) });
// expectedStage is the stage the user was looking at (null = not in the pipeline); a stale value is rejected.
export const stageBody = z.object({ stage: z.enum(PIPELINE_STAGES), expectedStage: z.enum(PIPELINE_STAGES).nullable() });
export const generateDraftBody = z.object({ leadId: z.string().uuid(), contactId: z.string().uuid().nullish() });
export const patchDraftBody = z.object({
  subject: z.string().trim().min(1).max(300),
  body: z.string().trim().min(1).max(10_000),
  expectedRevision: z.number().int().positive(),
});
export const revisionBody = z.object({ expectedRevision: z.number().int().positive() });
export const exportBody = z.object({ draftIds: z.array(z.string().uuid()).min(1).max(200) });
export const patchAlertBody = z.object({ state: z.enum(['read', 'dismissed']) });
export const loginBody = z.object({ email: z.string().email(), password: z.string().min(1).max(200) });
export const leadsQuery = z.object({
  market: z.enum(MARKETS).optional(),
  type: z.string().optional(), // OpportunityType
  status: z.enum(LEAD_STATUSES).optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  minCoverage: z.coerce.number().min(0).max(1).optional(),
  contact: z.enum(['named_contact', 'business_route', 'none']).optional(),
  sort: z.enum(['score', 'updated', 'name']).default('score'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

// ---- responses ----
export interface MeResponse {
  user: { id: string; email: string; role: 'owner' | 'member' | 'viewer' } | null;
  workspace: { id: string; name: string; mode: 'demo' | 'private' };
  canWrite: boolean;
  capabilities: {
    research: ResearchCapability;
    authMode: 'supabase' | 'local';
    scheduledRefresh: boolean;
    /** Source codes that have a permitted refresh adapter in this environment. */
    refreshSources: string[];
  };
}

export interface SourceSummary {
  code: string;
  name: string;
  role: SourceRole;
  provenance: Provenance;
  permissionState: 'permitted' | 'manual_only' | 'prohibited' | 'unknown';
  coverageNotes: string | null;
  listingCount: number;
  lastObservedAt: string | null;
}

export interface AlertItem {
  id: string;
  eventType: AlertEventType;
  summary: string;
  proposedAction: string;
  severity: 'low' | 'medium' | 'high';
  state: 'new' | 'read' | 'dismissed';
  provenance: Provenance;
  createdAt: string;
  hotelId: string;
  hotelName: string;
  leadId: string;
  runId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface OpportunityItem {
  id: string;
  type: OpportunityType;
  status: 'open' | 'stale' | 'dismissed';
  label: string;
  /** Free-form explanation fields; always includes `summary: string`, often `caveat: string`. */
  details: Record<string, unknown>;
  provenance: Provenance;
  firstObservedAt: string;
  lastObservedAt: string;
  hotelId: string;
  hotelName: string;
  leadId: string;
  market: Market;
}

export interface RunSummary {
  id: string;
  jobType: JobType;
  status: RunStatus;
  scope: Record<string, unknown>;
  providerMode: string | null;
  counts: Record<string, number>;
  error: string | null;
  attempt: number;
  retryOf: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface RunDetail extends RunSummary {
  events: { id: number; at: string; stage: string; status: 'info' | 'ok' | 'warn' | 'error'; message: string }[];
  coverage: CoverageMeta | null;
  result: { leadIds: string[]; hotelIds: string[] } | null;
  /** Hotels produced/updated by this run, for result links. */
  resultHotels: { hotelId: string; hotelName: string }[];
}
export interface RunsResponse {
  runs: RunSummary[];
}
export interface RunAccepted {
  runId: string;
  status: RunStatus;
}

export interface DashboardResponse {
  counts: {
    hotels: number;
    leads: number;
    leadsByStatus: Record<LeadStatus, number>;
    opportunitiesOpen: number;
    opportunitiesByType: Record<OpportunityType, number>;
    pendingMatches: number;
    draftsAwaitingApproval: number;
    draftsApproved: number;
    alertsNew: number;
    contactsNamed: number;
    contactRoutes: number;
  };
  sources: SourceSummary[];
  lastRun: RunSummary | null;
  lastSuccessfulCollectionAt: string | null;
  recentOpportunities: OpportunityItem[];
  alerts: AlertItem[]; // state != dismissed, newest first
}

export interface LeadRow {
  id: string;
  hotelId: string;
  hotelName: string;
  address: string | null;
  market: Market;
  status: LeadStatus;
  score: number | null;
  coverage: number;
  qualityState: QualityState;
  qualityReason: string | null;
  provenance: Provenance;
  opportunityTypes: OpportunityType[];
  sources: string[]; // source codes with a listing for this hotel
  contactState: 'named_contact' | 'business_route' | 'none';
  draftStatus: 'draft' | 'approved' | 'rejected' | null;
  pendingMatch: boolean;
  pipelineStage: PipelineStage | null;
  updatedAt: string;
}
export interface LeadsResponse {
  leads: LeadRow[];
  total: number;
  page: number;
  pageSize: number;
}

export interface EvidenceItem {
  id: string;
  url: string | null;
  title: string | null;
  excerpt: string;
  observedAt: string;
  verificationState: VerificationState;
  provenance: Provenance;
  sourceCode: string | null;
  runId: string | null;
}
export interface ContactItem {
  id: string;
  name: string | null;
  title: string | null;
  email: string | null;
  linkedinUrl: string | null;
  contactRouteUrl: string | null;
  verificationState: VerificationState;
  evidenceIds: string[];
  origin: 'research' | 'manual';
  provenance: Provenance;
  checkedAt: string;
}
export interface DraftItem {
  id: string;
  leadId: string;
  hotelId: string;
  hotelName: string;
  contactId: string | null;
  contactName: string | null;
  contactEmail: string | null;
  subject: string;
  body: string;
  revision: number;
  status: 'draft' | 'approved' | 'rejected';
  approvedAt: string | null;
  approvedRevision: number | null;
  lastExportedAt: string | null;
  evidenceIds: string[];
  generatedBy: 'llm' | 'fixture';
  provenance: Provenance; // of the lead's hotel
  updatedAt: string;
}
export interface DraftsResponse {
  drafts: DraftItem[];
}
export interface ListingItem {
  id: string;
  sourceCode: string;
  sourceName: string;
  sourceRole: SourceRole;
  platform: string;
  productType: 'day_room' | 'other' | 'unknown';
  sourceUrl: string | null;
  observedName: string;
  observedAddress: string | null;
  provenance: Provenance;
  firstObservedAt: string;
  lastObservedAt: string;
}
export interface ObservationItem {
  id: string;
  listingId: string;
  hotelId: string | null;
  hotelName: string;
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
  provenance: Provenance;
}

export interface HotelDetailResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    latitude: number | null;
    longitude: number | null;
    market: Market;
    brand: string | null;
    propertyClass: number | null;
    guestRating: number | null;
    guestRatingScale: number | null;
    qualityState: QualityState;
    qualityReason: string | null;
    provenance: Provenance;
    research: HotelResearch | null;
    updatedAt: string;
  };
  lead: {
    id: string; status: LeadStatus; score: number | null; coverage: number; components: LeadComponents; updatedAt: string;
    pipelineStage: PipelineStage | null; pipelineStageAt: string | null;
  } | null;
  /** Partnership lifecycle ledger for this hotel, newest first. */
  lifecycle: LifecycleEvent[];
  opportunities: OpportunityItem[];
  listings: ListingItem[];
  /** Latest-snapshot offers per listing. */
  observations: ObservationItem[];
  comparisons: ComparisonRow[];
  evidence: EvidenceItem[];
  contacts: ContactItem[];
  draft: DraftItem | null;
  alerts: AlertItem[];
  runs: RunSummary[]; // research runs for this hotel
  pendingMatches: number; // unresolved match candidates that name this hotel
  /** Always shown next to inventory-gap claims. */
  inventoryCaveat: string;
}

export interface MatchItem {
  id: string;
  sourceCode: string;
  sourceName: string;
  incoming: { name: string; address: string | null; latitude: number | null; longitude: number | null; platform: string; sourceUrl: string | null };
  candidates: { hotelId: string; hotelName: string; address: string | null; market: Market; score: number; reasons: string[] }[];
  createdAt: string;
}
export interface MatchesResponse {
  matches: MatchItem[];
}

export interface CompetitorsResponse {
  sources: SourceSummary[];
  listings: {
    listingId: string;
    hotelId: string | null;
    hotelName: string; // canonical name, or observed name while match pending
    leadId: string | null;
    sourceCode: string;
    platform: string;
    market: Market | null;
    pendingMatch: boolean;
    provenance: Provenance;
    firstObservedAt: string;
    lastObservedAt: string;
  }[];
  observations: ObservationItem[]; // filtered by ?source=&market=&date= ; newest snapshot per listing, max 500
  coverageWarning: string;
}

export interface ImportCompetitorResponse {
  report: {
    input: number;
    accepted: number;
    rejected: number;
    duplicatesInFile: number;
    errors: { row: number; reason: string }[]; // capped at 50; reasons only, never raw rows
  };
  committed: boolean;
  runId: string | null;
}

export interface AlertsResponse {
  alerts: AlertItem[];
}

// ---- partnership pipeline ----
export interface LifecycleEvent {
  id: string; // unique ledger event id (also the deduplication id sent to Whop)
  eventType: ConversionEventType;
  fromStage: PipelineStage | null;
  toStage: PipelineStage | null;
  isCorrection: boolean;
  occurredAt: string;
  actorEmail: string | null;
  hotelId: string;
  hotelName: string;
  /** null = not queued for Whop (disabled, not authorized for this record, or a correction). */
  whopStatus: 'pending' | 'delivered' | 'failed' | null;
}
export interface PipelineLead {
  leadId: string;
  hotelId: string;
  hotelName: string;
  market: Market;
  provenance: Provenance;
  score: number | null;
  status: LeadStatus;
  stage: PipelineStage;
  stageAt: string;
}
export interface FunnelRow {
  inPipeline: number;
  reached: Record<Exclude<PipelineStage, 'closed_lost'>, number>;
  won: number;
  lost: number;
  stepRates: { stage: Exclude<PipelineStage, 'closed_lost'>; rate: number | null }[];
  overallRate: number | null;
  winRate: number | null;
}
export interface PipelineResponse {
  leads: PipelineLead[];
  performance: {
    total: FunnelRow;
    byMarket: ({ market: Market } & FunnelRow)[];
    outreach: { approved: number; exported: number };
    recentEvents: LifecycleEvent[];
  };
  whop: {
    enabled: boolean;
    detail: string;
    deliveries: { pending: number; delivered: number; failed: number };
    recentFailures: { eventId: string; eventType: ConversionEventType; attempts: number; status: 'pending' | 'failed'; error: string; updatedAt: string }[];
  };
}
export interface StageChangeResponse {
  leadId: string;
  stage: PipelineStage;
  eventId: string;
}
