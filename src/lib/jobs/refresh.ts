// Refresh = re-collect one source. Only permitted adapters exist:
//  - string_research: re-runs public discovery for a market (via String).
//  - demo workspaces: a LABELED SYNTHETIC snapshot sequence from fixtures/demo/competitor,
//    so change detection can be demonstrated without any unauthorized collection.
// Private workspaces have no automated competitor adapter: use the CSV import.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobHandler } from '../../types/contracts';
import { SOURCE_CODES, type SourceObservation } from '../../types/domain';
import type { Sql } from '../db/client';
import { ingestObservations } from '../db/ingest';
import { parseCompetitorCsv } from '../sources/csv-competitor';
import { researchCapability } from '../sources/capability';
import { runDiscovery } from './discover';

// Kept as one literal join so the Next.js build traces these files into its function.
const SNAPSHOT_DIR = join(process.cwd(), 'fixtures', 'demo', 'competitor');
// DEMO_FIXTURES_DIR is set by the Netlify Server entry, whose working directory is not the repo root.
const snapshotDir = () => (process.env.DEMO_FIXTURES_DIR ? join(process.env.DEMO_FIXTURES_DIR, 'competitor') : SNAPSHOT_DIR);

interface FixtureSnapshot { file: string; partial: boolean; snapshotKey: string; observedAt: string; scopeKey: string; observations: SourceObservation[] }
/** Synthetic snapshots for one source, oldest first. */
function fixtureSnapshots(sourceCode: string): FixtureSnapshot[] {
  let files: string[];
  try {
    files = readdirSync(snapshotDir()).filter((f) => /^snapshot-.*\.csv$/.test(f)).sort();
  } catch {
    return [];
  }
  return files
    .map((file) => {
      const p = parseCompetitorCsv(readFileSync(join(snapshotDir(), file), 'utf8'), { sourceCode, provenance: 'synthetic' });
      return { file, partial: file.includes('partial'), snapshotKey: p.snapshotKey, observedAt: p.observedAt, scopeKey: p.scopeKey,
        observations: p.observations.filter((o) => o.sourceCode === sourceCode) };
    })
    .filter((s) => s.observations.length > 0);
}

/** Source codes this environment may refresh automatically. */
export async function refreshableSources(sql: Sql, workspaceId: string): Promise<string[]> {
  const out: string[] = researchCapability().status === 'not configured' ? [] : [SOURCE_CODES.research];
  const rows = await sql`
    select s.code from sources s join workspaces w on w.id = s.workspace_id
    where s.workspace_id = ${workspaceId} and w.mode = 'demo' and s.provenance = 'synthetic' and s.role <> 'supplied_inventory'`;
  for (const r of rows) if (fixtureSnapshots(r.code).length) out.push(r.code);
  return out;
}

export const runRefresh: JobHandler = async (ctx) => {
  const { sourceCode, market } = ctx.run.scope as { sourceCode: string; market?: string };
  if (sourceCode === SOURCE_CODES.research) return runDiscovery({ ...ctx, run: { ...ctx.run, scope: { market } } });

  const { sql, run } = ctx;
  const done = (status: 'succeeded' | 'partial' | 'failed', counts: Record<string, number>, extra: { error?: string; hotelIds?: string[]; leadIds?: string[]; coverage?: ReturnType<typeof cov> } = {}) => ({
    status, counts, coverage: extra.coverage ?? null, providerMode: 'fixture' as const,
    result: { hotelIds: extra.hotelIds ?? [], leadIds: extra.leadIds ?? [] }, error: extra.error,
  });
  const cov = (s: FixtureSnapshot) => ({
    scope: `${sourceCode} / ${s.scopeKey}`, sourcesAttempted: [sourceCode], sourcesSucceeded: [sourceCode], observedAt: s.observedAt,
    complete: false,
    limitations: ['Synthetic demo snapshot: fictional hotels and prices, not a live collection.', ...(s.partial ? ['Partial collection: missing listings are NOT treated as removed.'] : [])],
    partialFailures: s.partial ? ['Simulated partial collection'] : [],
  });

  if (!(await refreshableSources(sql, run.workspaceId)).includes(sourceCode)) {
    return done('failed', {}, { error: `No authorized automated adapter exists for "${sourceCode}". Import a CSV of permitted observations instead.` });
  }
  const snaps = fixtureSnapshots(sourceCode);
  const seen = new Set((await sql`
    select sn.snapshot_key from snapshots sn join sources s on s.id = sn.source_id
    where sn.workspace_id = ${run.workspaceId} and s.code = ${sourceCode}`).map((r) => r.snapshotKey));
  // Next unseen snapshot; once all are ingested, replay the latest one (must be a no-op).
  const next = snaps.find((s) => !seen.has(s.snapshotKey)) ?? snaps[snaps.length - 1];
  const replay = seen.has(next.snapshotKey);
  await ctx.event('collect', 'ok', `Loaded labeled synthetic snapshot ${next.file} (${next.observations.length} observations, observed ${next.observedAt})${replay ? ' — replay of an already ingested snapshot' : ''}.`);

  const r = await ingestObservations(sql, {
    workspaceId: run.workspaceId, runId: run.id, sourceCode, observations: next.observations,
    snapshot: { scopeKey: next.scopeKey, snapshotKey: next.snapshotKey, observedAt: next.observedAt, complete: false, partial: next.partial },
  });
  await ctx.event('ingest', 'ok', `Stored ${r.observationsInserted} new observations (${r.observationsDuplicate} already stored), ${r.matchesQueued} match(es) queued for review, ${r.alertsCreated} new alert(s).`);
  return done(next.partial ? 'partial' : 'succeeded',
    { observations: next.observations.length, observationsInserted: r.observationsInserted, observationsDuplicate: r.observationsDuplicate,
      listings: r.listingsUpserted, hotelsCreated: r.hotelsCreated, matchesQueued: r.matchesQueued, alertsCreated: r.alertsCreated },
    { hotelIds: r.hotelIds, leadIds: r.leadIds, coverage: cov(next) });
};
