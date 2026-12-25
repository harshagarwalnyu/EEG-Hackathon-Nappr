// Whop Conversion API operations.
//   npm run whop:drain              send due deliveries now (what the scheduled function does)
//   npm run whop:drain -- --requeue-failed   put terminally failed deliveries back in the queue first
//   npm run whop:verify             live check with ISOLATED SYNTHETIC data against the configured test company;
//                                   writes docs/evidence/whop-live-<timestamp>.json (no secrets, no hotel data)
// verify refuses to run unless APP_MODE=demo, and needs --production to talk to Whop's production API.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSql, type Sql } from '../src/lib/db/client';
import { transitionStage } from '../src/lib/db/pipeline';
import { whopConfig, type WhopConfig } from '../src/lib/env';
import { drainWhopDeliveries, requeueFailedWhopDeliveries, sdkSender, type WhopPayload } from '../src/lib/whop';
import type { PipelineStage } from '../src/types/domain';

async function verify(sql: Sql, cfg: WhopConfig) {
  if (process.env.APP_MODE !== 'demo') throw new Error('Refusing to run: APP_MODE must be "demo". The live check only ever uses synthetic data.');
  if (cfg.environment === 'production' && !process.argv.includes('--production')) {
    throw new Error('WHOP_ENVIRONMENT=production: pass --production to confirm sending synthetic test events to the production Whop API.');
  }
  // Isolated: a throwaway demo workspace with its own synthetic hotels, removed afterwards (--keep to leave it).
  const [{ id: workspaceId }] = await sql`insert into workspaces (name, mode) values (${'Whop integration check (synthetic) ' + new Date().toISOString()}, 'demo') returning id`;
  try {
    const userId = randomUUID();
    await sql`insert into workspace_members (workspace_id, user_id, email, role) values (${workspaceId}, ${userId}, 'whop-check@nappr.example', 'owner')`;
    const lead = async (name: string, stages: PipelineStage[]) => {
      const [h] = await sql`insert into hotels (workspace_id, name, normalized_name, market, provenance)
        values (${workspaceId}, ${name}, ${name.toLowerCase()}, 'other_nyc', 'synthetic') returning id`;
      const [l] = await sql`insert into leads (workspace_id, hotel_id) values (${workspaceId}, ${h.id}) returning id`;
      for (const s of stages) await transitionStage(sql, workspaceId, l.id, s, userId, { whop: cfg });
    };
    await lead('Synthetic Check Hotel A', ['qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured']);
    await lead('Synthetic Check Hotel B', ['qualified', 'closed_lost']);

    const sent: WhopPayload[] = [];
    const send = sdkSender(cfg);
    const first = await drainWhopDeliveries(sql, { config: cfg, workspaceId, send: (p) => (sent.push(p), send(p)) });
    const second = await drainWhopDeliveries(sql, { config: cfg, workspaceId }); // must claim nothing
    const rows = await sql`
      select d.event_id, d.status, d.attempts, d.whop_event_id, d.last_status_code, d.last_error, d.delivered_at, d.payload
      from whop_deliveries d join conversion_events e on e.id = d.event_id where d.workspace_id = ${workspaceId} order by e.seq`;
    // Re-send one already-delivered event with the same event_id to observe Whop's deduplication.
    let dedup: Record<string, unknown> = { checked: false };
    if (rows[0]?.status === 'delivered' && sent[0]) {
      dedup = await send(sent[0]).then(
        (r) => ({ checked: true, firstWhopEventId: rows[0].whopEventId, resendWhopEventId: r.id, sameId: r.id === rows[0].whopEventId }),
        (e) => ({ checked: true, resendRejected: true, statusCode: (e as { statusCode?: number }).statusCode ?? null }),
      );
    }
    const evidence = {
      checkedAt: new Date().toISOString(),
      environment: cfg.environment,
      sdk: `@whop/sdk ${JSON.parse(readFileSync(join(__dirname, '..', 'node_modules', '@whop', 'sdk', 'package.json'), 'utf8')).version}`,
      endpoint: 'POST /events (client.events.create)',
      company: `${cfg.companyId.slice(0, 4)}…${cfg.companyId.slice(-4)}`,
      data: 'isolated synthetic workspace created by this script',
      drain: { first, secondRunClaimed: second.claimed },
      deliveries: rows.map((r) => ({
        ledgerEventId: r.eventId, eventName: r.payload?.event_name ?? null, bodyFields: r.payload ? Object.keys(r.payload).sort() : [],
        status: r.status, httpStatus: r.lastStatusCode, whopEventId: r.whopEventId, attempts: r.attempts, deliveredAt: r.deliveredAt, error: r.lastError,
      })),
      deduplication: dedup,
    };
    const dir = join(__dirname, '..', 'docs', 'evidence');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `whop-live-${evidence.checkedAt.replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify(evidence, null, 2));
    console.log(`\nEvidence written to ${file}`);
    if (rows.length === 0 || rows.some((r) => r.status !== 'delivered')) throw new Error('Live check FAILED: not every event was delivered (see evidence above).');
    console.log(`Live check PASSED: ${rows.length} events delivered.`);
  } finally {
    if (!process.argv.includes('--keep')) await sql`delete from workspaces where id = ${workspaceId}`;
  }
}

(async () => {
  const command = process.argv[2];
  const { config, detail } = whopConfig();
  if (!config) throw new Error(`Whop is not configured: ${detail}`);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const sql = createSql(process.env.DATABASE_URL, 2);
  try {
    if (command === 'verify') await verify(sql, config);
    else if (command === 'drain') {
      if (process.argv.includes('--requeue-failed')) console.log(`requeued ${await requeueFailedWhopDeliveries(sql)} failed deliveries`);
      console.log(JSON.stringify(await drainWhopDeliveries(sql, { config })));
    } else throw new Error('Usage: whop.ts drain [--requeue-failed] | verify [--production] [--keep]');
  } finally {
    await sql.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
