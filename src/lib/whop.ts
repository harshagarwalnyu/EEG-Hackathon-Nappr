// Optional, server-only publishing of lifecycle events to Whop's Conversion API
// (POST /events, `client.events.create` in the official @whop/sdk).
//
// Supabase stays authoritative: an event is first committed to conversion_events, and a row in
// whop_deliveries (the outbox) is written in that same transaction. Sending happens afterwards
// and separately, so a Whop outage, timeout or misconfiguration can never fail a stage change.
//
// Privacy: the request body is built only by buildWhopPayload below, from a fixed allowlist.
// It never contains hotel names, addresses, contacts, draft text, scores, prices or markets.
import { createHash } from 'node:crypto';
import { WhopClient, WhopEnvironment, WhopError, type Whop } from '@whop/sdk';
import type { ConversionEventType, PipelineStage, Provenance } from '../types/domain';
import { getSql, type Sql } from './db/client';
import { whopConfig, type WhopConfig } from './env';

export type WhopPayload = Whop.CreateEventsRequest;
export type WhopSend = (payload: WhopPayload) => Promise<{ id: string }>;

/** Total attempts per event (first try + 5 retries). After that the delivery is `failed` until requeued. */
export const WHOP_MAX_ATTEMPTS = 6;
/** Delay before retry n+1 after n failed attempts: 1 min, 4 min, 16 min, 64 min, 4.3 h. */
export const backoffMs = (attempts: number) => Math.min(60_000 * 4 ** (attempts - 1), 6 * 3_600_000);

// Whop's standard event names where one honestly applies, otherwise a custom lifecycle name
// (custom names are passed directly as event_name; kept ≤ 35 chars).
const STAGE_EVENT: Record<PipelineStage, string> = {
  qualified: 'lead',
  contacted: 'contact',
  responded: 'partnership_responded',
  meeting_scheduled: 'schedule',
  partnership_secured: 'partnership_secured',
  closed_lost: 'partnership_closed_lost',
};
export function whopEventName(e: { eventType: ConversionEventType; toStage: PipelineStage | null }): string {
  return e.eventType === 'stage_changed' ? STAGE_EVENT[e.toStage!] : e.eventType;
}

/** Only synthetic records in a demo workspace leave the system, unless real data was explicitly authorized. */
export function whopEligible(cfg: WhopConfig | null, workspaceMode: 'demo' | 'private', hotelProvenance: Provenance): cfg is WhopConfig {
  return cfg !== null && (cfg.allowRealData || (workspaceMode === 'demo' && hotelProvenance === 'synthetic'));
}

export interface LedgerEvent {
  id: string;
  leadId: string;
  eventType: ConversionEventType;
  toStage: PipelineStage | null;
  occurredAt: Date;
}
/** The complete request body. Nothing outside this function decides what Whop receives. */
export function buildWhopPayload(cfg: WhopConfig, e: LedgerEvent, now = Date.now()): WhopPayload {
  // Whop's current docs accept a sender timestamp only within the last 5 minutes. A late retry
  // therefore omits it and Whop stamps receipt time; the true time stays in conversion_events.
  // (Unverified for the API version this SDK pins until the first live run.)
  const fresh = now - e.occurredAt.getTime() < 4 * 60_000;
  return {
    account_id: cfg.companyId,
    event_name: whopEventName(e),
    event_id: e.id, // Whop's deduplication id: a re-sent event is not counted twice
    action_source: 'system_generated',
    // Opaque and stable per lead so Whop can relate one partnership's events; not reversible to a hotel.
    user: { external_id: `lead_${createHash('sha256').update(e.leadId).digest('hex').slice(0, 24)}` },
    ...(fresh ? { event_time: e.occurredAt.toISOString() } : {}),
  };
}

export function sdkSender(cfg: WhopConfig, baseUrl?: string): WhopSend {
  const client = new WhopClient({
    token: cfg.apiKey,
    environment: cfg.environment === 'production' ? WhopEnvironment.Production : WhopEnvironment.Sandbox,
    ...(baseUrl ? { baseUrl } : {}),
    maxRetries: 0, // retries are ours: durable, bounded and visible in whop_deliveries
    timeoutInSeconds: 10,
  });
  return (payload) => client.events.create(payload);
}

/** Retry what can change: network/timeouts, rate limits, server errors, and auth errors an operator can fix. */
export function isRetryable(status: number | undefined): boolean {
  return status === undefined || [401, 403, 408, 409, 429].includes(status) || status >= 500;
}

function describeError(e: unknown): { status: number | undefined; message: string } {
  if (e instanceof WhopError) {
    const err = (e.body as { error?: { type?: unknown; message?: unknown } } | undefined)?.error;
    const detail = [err?.type, err?.message].filter((v) => typeof v === 'string').join(': ');
    return { status: e.statusCode, message: (e.statusCode ? `HTTP ${e.statusCode}` : e.name) + (detail ? ` ${detail}` : '') };
  }
  return { status: undefined, message: e instanceof Error ? e.name : 'unknown error' };
}

/** Outbox write. Call inside the transaction that inserted the ledger event. */
export async function enqueueWhopDelivery(
  tx: Sql,
  cfg: WhopConfig | null,
  e: { id: string; workspaceId: string; hotelId: string; isCorrection: boolean },
): Promise<boolean> {
  if (!cfg || e.isCorrection) return false;
  const [ctx] = await tx`
    select w.mode, h.provenance from hotels h join workspaces w on w.id = h.workspace_id
    where h.workspace_id = ${e.workspaceId} and h.id = ${e.hotelId}`;
  if (!ctx || !whopEligible(cfg, ctx.mode, ctx.provenance)) return false;
  const rows = await tx`
    insert into whop_deliveries (workspace_id, event_id, environment) values (${e.workspaceId}, ${e.id}, ${cfg.environment})
    on conflict (event_id) do nothing returning id`;
  return rows.length > 0;
}

export interface DrainResult {
  claimed: number;
  delivered: number;
  retrying: number;
  failed: number;
}
/**
 * Send due deliveries. Safe to run concurrently and repeatedly: each row is leased before sending,
 * a delivered row is never sent again, and Whop deduplicates on event_id if a response was lost.
 */
export async function drainWhopDeliveries(
  sql: Sql,
  opts: { config?: WhopConfig | null; send?: WhopSend; limit?: number; workspaceId?: string; now?: () => number } = {},
): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, delivered: 0, retrying: 0, failed: 0 };
  const cfg = opts.config === undefined ? whopConfig().config : opts.config;
  if (!cfg) return result;
  const send = opts.send ?? sdkSender(cfg);
  const claimed = await sql`
    update whop_deliveries d set attempts = d.attempts + 1, locked_until = now() + interval '2 minutes', updated_at = now()
    where d.id in (
      select id from whop_deliveries
      where status = 'pending' and next_attempt_at <= now() and (locked_until is null or locked_until < now())
        and environment = ${cfg.environment} ${opts.workspaceId ? sql`and workspace_id = ${opts.workspaceId}` : sql``}
      order by next_attempt_at limit ${opts.limit ?? 25} for update skip locked)
    returning d.id, d.attempts, d.event_id`;
  result.claimed = claimed.length;
  // ponytail: sequential sends, ≤25 per drain. Batch (Whop accepts up to 100 per request) if volume ever needs it.
  for (const d of claimed) {
    const [e] = await sql`
      select e.id, e.lead_id, e.event_type, e.to_stage, e.occurred_at, w.mode, h.provenance
      from conversion_events e join hotels h on h.id = e.hotel_id join workspaces w on w.id = e.workspace_id
      where e.id = ${d.eventId}`;
    const fail = async (message: string, status: number | null, payload: WhopPayload | null, terminal: boolean) => {
      const giveUp = terminal || d.attempts >= WHOP_MAX_ATTEMPTS;
      await sql`
        update whop_deliveries set status = ${giveUp ? 'failed' : 'pending'}, locked_until = null, updated_at = now(),
          next_attempt_at = now() + ${backoffMs(d.attempts) / 1000} * interval '1 second',
          last_error = ${message.slice(0, 300)}, last_status_code = ${status}, payload = ${payload ? sql.json(payload as never) : null}
        where id = ${d.id}`;
      result[giveUp ? 'failed' : 'retrying']++;
      console.error(`[whop] delivery ${d.id} attempt ${d.attempts}/${WHOP_MAX_ATTEMPTS} ${giveUp ? 'failed' : 'will retry'}: ${message.slice(0, 300)}`);
    };
    // Authorization is re-checked at send time: revoking it stops queued events too.
    if (!e || !whopEligible(cfg, e.mode, e.provenance)) {
      await fail('Not sent: publishing this record is not authorized.', null, null, true);
      continue;
    }
    const payload = buildWhopPayload(cfg, e as unknown as LedgerEvent, opts.now?.());
    try {
      const res = await send(payload);
      await sql`
        update whop_deliveries set status = 'delivered', delivered_at = now(), whop_event_id = ${res.id}, locked_until = null,
          last_error = null, last_status_code = 200, payload = ${sql.json(payload as never)}, updated_at = now()
        where id = ${d.id}`;
      result.delivered++;
    } catch (err) {
      const { status, message } = describeError(err);
      await fail(message, status ?? null, payload, !isRetryable(status));
    }
  }
  return result;
}

/** Put terminally failed deliveries back in the queue (after fixing credentials, for example). */
export async function requeueFailedWhopDeliveries(sql: Sql, workspaceId?: string): Promise<number> {
  const rows = await sql`
    update whop_deliveries set status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = null, updated_at = now()
    where status = 'failed' ${workspaceId ? sql`and workspace_id = ${workspaceId}` : sql``} returning id`;
  return rows.length;
}

/** For `after()` in route handlers: best-effort immediate send; never throws, never blocks the response. */
export async function drainWhopQuietly(): Promise<void> {
  try {
    if (whopConfig().config) await drainWhopDeliveries(getSql());
  } catch (e) {
    console.error(`[whop] drain failed: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
}
