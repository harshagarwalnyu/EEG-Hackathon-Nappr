// Seed (or reset) the SYNTHETIC demo workspace from fixtures/demo. Safe and repeatable:
//   npm run seed:demo            create if missing, top up fixtures (idempotent)
//   npm run demo:reset           wipe the demo workspace's data, then seed again
// Refuses to run unless APP_MODE=demo, and only ever touches a workspace of mode 'demo'.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSql, type Sql } from '../src/lib/db/client';
import { ingestObservations } from '../src/lib/db/ingest';
import { ensureDefaultSources } from '../src/lib/db/sources';
import { parseCompetitorCsv } from '../src/lib/sources/csv-competitor';
import { parseInventoryCsvs } from '../src/lib/sources/csv-inventory';
import { SOURCE_CODES } from '../src/types/domain';

const FIX = join(__dirname, '..', 'fixtures', 'demo');
export const DEMO_WORKSPACE_NAME = 'Nappr demo (synthetic data)';

export interface SeedOptions {
  reset?: boolean;
  email?: string;
  workspaceName?: string;
}

export async function seedDemo(sql: Sql, opts: SeedOptions = {}) {
  const name = opts.workspaceName ?? DEMO_WORKSPACE_NAME;
  const email = (opts.email ?? process.env.DEMO_USER_EMAIL ?? 'demo@nappr.example').toLowerCase();
  let [ws] = await sql`select id from workspaces where mode = 'demo' and name = ${name}`;
  if (!ws) [ws] = await sql`insert into workspaces (name, mode) values (${name}, 'demo') returning id`;
  const workspaceId: string = ws.id;

  if (opts.reset) {
    // Members are kept; everything else cascades from these parents.
    await sql`delete from hotels where workspace_id = ${workspaceId}`;
    await sql`delete from sources where workspace_id = ${workspaceId}`;
    await sql`delete from runs where workspace_id = ${workspaceId}`;
    await sql`delete from evidence where workspace_id = ${workspaceId}`;
    await sql`delete from audit_events where workspace_id = ${workspaceId}`;
  }
  await sql`insert into workspace_members (workspace_id, user_id, email, role)
    select ${workspaceId}, ${randomUUID()}, ${email}, 'owner'
    where not exists (select 1 from workspace_members where workspace_id = ${workspaceId} and lower(email) = ${email})`;
  await ensureDefaultSources(sql, workspaceId, 'demo');

  // 1) synthetic stand-in for the supplied partner inventory (same importer as the private founder CSVs)
  const inv = parseInventoryCsvs(
    readFileSync(join(FIX, 'inventory', 'hotels.csv'), 'utf8'),
    readFileSync(join(FIX, 'inventory', 'rates.csv'), 'utf8'),
    { sourceCode: SOURCE_CODES.suppliedInventory, provenance: 'synthetic' },
  );
  const invResult = await ingestObservations(sql, {
    workspaceId, runId: null, sourceCode: SOURCE_CODES.suppliedInventory, observations: inv.observations,
    snapshot: { scopeKey: 'all', snapshotKey: inv.report.snapshotKey, observedAt: inv.report.observedAt, complete: true, partial: false },
  });

  // 2) baseline synthetic competitor snapshot (snapshot-2/3 arrive later through Refresh)
  const csv = readFileSync(join(FIX, 'competitor', 'snapshot-1.csv'), 'utf8');
  const competitor: Record<string, number> = {};
  for (const code of [SOURCE_CODES.dayuse, SOURCE_CODES.hotelsbyday, SOURCE_CODES.byhours, SOURCE_CODES.daybreak, SOURCE_CODES.resortpass, SOURCE_CODES.direct]) {
    const p = parseCompetitorCsv(csv, { sourceCode: code, provenance: 'synthetic' });
    if (!p.observations.length) continue;
    const r = await ingestObservations(sql, {
      workspaceId, runId: null, sourceCode: code, observations: p.observations,
      snapshot: { scopeKey: p.scopeKey, snapshotKey: p.snapshotKey, observedAt: p.observedAt, complete: false, partial: false },
    });
    competitor[code] = r.observationsInserted;
  }
  const [counts] = await sql`select
    (select count(*)::int from hotels where workspace_id = ${workspaceId}) as hotels,
    (select count(*)::int from leads where workspace_id = ${workspaceId}) as leads,
    (select count(*)::int from opportunities where workspace_id = ${workspaceId} and status = 'open') as opportunities,
    (select count(*)::int from match_candidates where workspace_id = ${workspaceId} and resolution = 'pending') as pending_matches`;
  return { workspaceId, email, inventory: { ...inv.report.rates, hotels: inv.report.hotels.accepted, inserted: invResult.observationsInserted }, competitor, counts };
}

if (require.main === module) {
  (async () => {
    if (process.env.APP_MODE !== 'demo') throw new Error('Refusing to seed: APP_MODE must be "demo". This command never touches a private environment.');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    const sql = createSql(process.env.DATABASE_URL, 1);
    try {
      const r = await seedDemo(sql, { reset: process.argv.includes('--reset') });
      console.log(JSON.stringify(r, null, 2));
    } finally {
      await sql.end();
    }
  })().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
