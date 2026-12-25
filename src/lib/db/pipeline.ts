// Partnership lifecycle: stage transitions, the conversion event ledger, and the read models
// built from it. Every write here is one transaction: the stage, its ledger event, the audit
// row and the (optional) Whop outbox row commit together or not at all.
import type { FunnelRow, LifecycleEvent, PipelineLead, PipelineResponse, StageChangeResponse } from '../../types/api';
import { MARKETS, type ConversionEventType, type Market, type PipelineStage } from '../../types/domain';
import { classifyTransition, FUNNEL_STAGES, funnelRates, impliesContacted, type FunnelCounts } from '../domain/pipeline';
import { whopConfig, type WhopConfig } from '../env';
import { ApiError } from '../http';
import { enqueueWhopDelivery } from '../whop';
import { withTx, type Sql } from './client';

interface NewEvent {
  leadId: string;
  hotelId: string;
  eventType: ConversionEventType;
  fromStage?: PipelineStage | null;
  toStage?: PipelineStage | null;
  isCorrection?: boolean;
  actor: string | null;
  /** Makes the event idempotent (e.g. one approval per draft revision). */
  dedupeKey?: string;
  metadata?: Record<string, string | number>;
}

/** Append one ledger event (and queue it for Whop when eligible). Returns null if dedupeKey was already recorded. */
export async function recordEvent(tx: Sql, workspaceId: string, e: NewEvent, whop: WhopConfig | null = whopConfig().config): Promise<string | null> {
  const [row] = await tx`
    insert into conversion_events (workspace_id, lead_id, hotel_id, event_type, from_stage, to_stage, is_correction, actor, dedupe_key, metadata)
    values (${workspaceId}, ${e.leadId}, ${e.hotelId}, ${e.eventType}, ${e.fromStage ?? null}, ${e.toStage ?? null},
      ${e.isCorrection ?? false}, ${e.actor}, ${e.dedupeKey ?? null}, ${tx.json(e.metadata ?? {})})
    on conflict (workspace_id, dedupe_key) where dedupe_key is not null do nothing
    returning id`;
  if (!row) return null;
  await enqueueWhopDelivery(tx, whop, { id: row.id, workspaceId, hotelId: e.hotelId, isCorrection: e.isCorrection ?? false });
  return row.id;
}

interface LockedLead {
  id: string;
  hotelId: string;
  status: string;
  pipelineStage: PipelineStage | null;
}
async function lockLead(tx: Sql, workspaceId: string, leadId: string): Promise<LockedLead> {
  const [lead] = await tx`select id, hotel_id, status, pipeline_stage from leads where workspace_id = ${workspaceId} and id = ${leadId} for update`;
  if (!lead) throw new ApiError(404, 'not_found', 'Lead not found.');
  return lead as unknown as LockedLead;
}

async function moveStage(tx: Sql, workspaceId: string, lead: LockedLead, to: PipelineStage, actor: string, whop: WhopConfig | null): Promise<string> {
  const kind = classifyTransition(lead.pipelineStage, to);
  if (!kind) {
    throw new ApiError(409, 'invalid_transition',
      lead.pipelineStage === to ? 'The lead is already at this stage.' : 'A lead that is not in the pipeline cannot be closed as lost.',
      'Reload to see the current stage.');
  }
  // Reaching "contacted" or later also sets the lead status, so the two never disagree.
  await tx`
    update leads set pipeline_stage = ${to}, pipeline_stage_at = now(), updated_at = now(),
      status = case when ${impliesContacted(to)} and status in ('new', 'ready') then 'contacted' else status end
    where workspace_id = ${workspaceId} and id = ${lead.id}`;
  const eventId = (await recordEvent(tx, workspaceId, {
    leadId: lead.id, hotelId: lead.hotelId, eventType: 'stage_changed', fromStage: lead.pipelineStage, toStage: to,
    isCorrection: kind === 'correction', actor,
  }, whop))!;
  await tx`insert into audit_events (workspace_id, actor, action, target_type, target_id, metadata)
    values (${workspaceId}, ${actor}, 'pipeline.stage', 'leads', ${lead.id},
      ${tx.json({ from: lead.pipelineStage, to, kind, eventId })})`;
  return eventId;
}

/**
 * Move a lead to a stage. `expectedStage` is what the user was looking at: if someone else moved
 * the lead meanwhile (or the click was sent twice) the call is rejected instead of recording twice.
 */
export async function transitionStage(
  sql: Sql, workspaceId: string, leadId: string, to: PipelineStage, actor: string,
  opts: { expectedStage?: PipelineStage | null; whop?: WhopConfig | null } = {},
): Promise<StageChangeResponse> {
  const whop = opts.whop === undefined ? whopConfig().config : opts.whop;
  return withTx(sql, async (tx) => {
    const lead = await lockLead(tx, workspaceId, leadId);
    if (opts.expectedStage !== undefined && opts.expectedStage !== lead.pipelineStage) {
      throw new ApiError(409, 'stale_stage', 'This lead’s stage changed since you loaded it.', 'Reload to see the current stage.');
    }
    if (lead.status === 'dismissed') {
      throw new ApiError(409, 'invalid_transition', 'A dismissed lead must be reopened before it moves in the pipeline.', 'Reopen the lead first.');
    }
    return { leadId, stage: to, eventId: await moveStage(tx, workspaceId, lead, to, actor, whop) };
  });
}

const TERMINAL: readonly (PipelineStage | null)[] = ['partnership_secured', 'closed_lost'];

/**
 * Manual lead disposition (the existing Mark contacted / Dismiss / Reopen buttons). Where a status
 * change means something for the partnership, the same transaction records the stage transition.
 */
export async function setLeadStatus(
  sql: Sql, workspaceId: string, leadId: string, status: 'new' | 'ready' | 'contacted' | 'dismissed', actor: string,
  whop: WhopConfig | null = whopConfig().config,
): Promise<void> {
  await withTx(sql, async (tx) => {
    const lead = await lockLead(tx, workspaceId, leadId);
    if (lead.status === 'dismissed' && status !== 'new') {
      throw new ApiError(409, 'invalid_transition', 'A dismissed lead must be reopened before changing its status.', 'Reopen the lead first.');
    }
    const stage = lead.pipelineStage;
    const implied: PipelineStage | null =
      status === 'contacted' ? (stage === null || stage === 'qualified' ? 'contacted' : null)
      : status === 'dismissed' ? (stage !== null && !TERMINAL.includes(stage) ? 'closed_lost' : null)
      : lead.status === 'dismissed' ? (stage === 'closed_lost' ? 'qualified' : null) // reopen
      : lead.status === 'contacted' && stage === 'contacted' ? 'qualified' // undo contacted
      : null;
    if (implied) await moveStage(tx, workspaceId, lead, implied, actor, whop);
    await tx`update leads set status = ${status}, updated_at = now() where workspace_id = ${workspaceId} and id = ${leadId}`;
    await tx`insert into audit_events (workspace_id, actor, action, target_type, target_id, metadata)
      values (${workspaceId}, ${actor}, 'lead.status', 'leads', ${leadId}, ${tx.json({ from: lead.status, to: status })})`;
  });
}

// Staff emails are for signed-in members only.
const lifecycleSelect = (sql: Sql, guest: boolean) => sql`
  select e.id, e.event_type, e.from_stage, e.to_stage, e.is_correction, e.occurred_at, ${guest ? sql`null` : sql`m.email`} as actor_email,
    e.hotel_id, h.name as hotel_name, d.status as whop_status
  from conversion_events e
  join hotels h on h.id = e.hotel_id
  left join workspace_members m on m.workspace_id = e.workspace_id and m.user_id = e.actor
  left join whop_deliveries d on d.event_id = e.id`;

export async function hotelLifecycle(sql: Sql, workspaceId: string, hotelId: string, guest = false): Promise<LifecycleEvent[]> {
  return (await sql`${lifecycleSelect(sql, guest)} where e.workspace_id = ${workspaceId} and e.hotel_id = ${hotelId}
    order by e.seq desc limit 100`) as unknown as LifecycleEvent[];
}

const emptyCounts = (): FunnelCounts => ({
  inPipeline: 0, won: 0, lost: 0,
  reached: Object.fromEntries(FUNNEL_STAGES.map((s) => [s, 0])) as FunnelCounts['reached'],
});
const withRates = (c: FunnelCounts): FunnelRow => ({ ...c, ...funnelRates(c) });

/** Pipeline board, performance and Whop delivery status. Everything is computed from Supabase. */
export async function pipelineOverview(sql: Sql, workspaceId: string, guest = false): Promise<PipelineResponse> {
  const [leads, perMarket, outreach, recentEvents, deliveries, failures] = await Promise.all([
    sql`select l.id as lead_id, l.hotel_id, h.name as hotel_name, h.market, h.provenance, l.score, l.status,
          l.pipeline_stage as stage, l.pipeline_stage_at as stage_at
        from leads l join hotels h on h.id = l.hotel_id
        where l.workspace_id = ${workspaceId} and l.pipeline_stage is not null
        order by l.pipeline_stage_at desc, l.id limit 500`,
    // "Reached" comes from the ledger: the furthest funnel stage recorded since the lead's last
    // correction (a correction or reopen deliberately resets how far the lead is considered to have got).
    sql`with ranks as (
          select stage, rank from jsonb_array_elements_text(${sql.json([...FUNNEL_STAGES])}) with ordinality as r(stage, rank)),
        last_corr as (
          select lead_id, max(seq) as seq from conversion_events
          where workspace_id = ${workspaceId} and event_type = 'stage_changed' and is_correction group by lead_id),
        peak as (
          select e.lead_id, max(r.rank) as peak
          from conversion_events e join ranks r on r.stage = e.to_stage
          left join last_corr c on c.lead_id = e.lead_id
          where e.workspace_id = ${workspaceId} and e.event_type = 'stage_changed' and (c.seq is null or e.seq >= c.seq)
          group by e.lead_id)
        select h.market, count(*)::int as in_pipeline,
          ${FUNNEL_STAGES.map((s, i) => sql`count(*) filter (where coalesce(p.peak, 0) >= ${i + 1})::int as ${sql(s)}`).reduce((a, b) => sql`${a}, ${b}`)},
          count(*) filter (where l.pipeline_stage = 'partnership_secured')::int as won,
          count(*) filter (where l.pipeline_stage = 'closed_lost')::int as lost
        from leads l join hotels h on h.id = l.hotel_id left join peak p on p.lead_id = l.id
        where l.workspace_id = ${workspaceId} and l.pipeline_stage is not null
        group by h.market`,
    sql`select event_type, count(*)::int as n from conversion_events
        where workspace_id = ${workspaceId} and event_type <> 'stage_changed' group by event_type`,
    sql`${lifecycleSelect(sql, guest)} where e.workspace_id = ${workspaceId} order by e.seq desc limit 25`,
    sql`select status, count(*)::int as n from whop_deliveries where workspace_id = ${workspaceId} group by status`,
    sql`select d.event_id, e.event_type, d.attempts, d.status, d.last_error as error, d.updated_at
        from whop_deliveries d join conversion_events e on e.id = d.event_id
        where d.workspace_id = ${workspaceId} and d.last_error is not null and d.status <> 'delivered'
        order by d.updated_at desc limit 10`,
  ]);

  const total = emptyCounts();
  const byMarket = perMarket
    .map((r) => {
      const c = emptyCounts();
      c.inPipeline = r.inPipeline;
      c.won = r.won;
      c.lost = r.lost;
      // column names are the stage names, camelCased by the driver (meeting_scheduled -> meetingScheduled)
      for (const s of FUNNEL_STAGES) c.reached[s] = r[s.replace(/_(\w)/g, (_, ch: string) => ch.toUpperCase())];
      total.inPipeline += c.inPipeline;
      total.won += c.won;
      total.lost += c.lost;
      for (const s of FUNNEL_STAGES) total.reached[s] += c.reached[s];
      return { market: r.market as Market, ...withRates(c) };
    })
    .sort((a, b) => MARKETS.indexOf(a.market) - MARKETS.indexOf(b.market));

  const counts = (rows: readonly Record<string, unknown>[], key: string) => Object.fromEntries(rows.map((r) => [r[key], r.n])) as Record<string, number | undefined>;
  const outreachN = counts(outreach, 'eventType');
  const deliveryN = counts(deliveries, 'status');
  const cfg = whopConfig();
  return {
    leads: leads as unknown as PipelineLead[],
    performance: {
      total: withRates(total),
      byMarket,
      outreach: { approved: outreachN.outreach_approved ?? 0, exported: outreachN.outreach_exported ?? 0 },
      recentEvents: recentEvents as unknown as LifecycleEvent[],
    },
    whop: {
      enabled: cfg.config !== null,
      detail: cfg.detail,
      deliveries: { pending: deliveryN.pending ?? 0, delivered: deliveryN.delivered ?? 0, failed: deliveryN.failed ?? 0 },
      recentFailures: failures as unknown as PipelineResponse['whop']['recentFailures'],
    },
  };
}
