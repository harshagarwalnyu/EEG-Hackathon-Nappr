// Private founder inventory import. Local only; fails closed outside a private workspace.
//   APP_MODE=private npm run import:inventory -- --hotels <path> --rates <path> --workspace <uuid>
// Prints counts and rejection reasons only — never row content.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createSql, type Sql } from '../src/lib/db/client';
import { ingestObservations } from '../src/lib/db/ingest';
import { ensureDefaultSources } from '../src/lib/db/sources';
import { env } from '../src/lib/env';
import { parseInventoryCsvs } from '../src/lib/sources/csv-inventory';
import { SOURCE_CODES } from '../src/types/domain';

export async function runInventoryImport(sql: Sql, input: { appMode: string; workspaceId: string; hotelsCsv: string; ratesCsv: string }) {
  if (input.appMode !== 'private') throw new Error('Refusing to import: APP_MODE must be "private". Founder data never goes into a demo environment.');
  const [ws] = await sql`select mode from workspaces where id = ${input.workspaceId}`;
  if (!ws) throw new Error('Refusing to import: workspace not found.');
  if (ws.mode !== 'private') throw new Error('Refusing to import: the target workspace is not a private workspace.');

  const { observations, report } = parseInventoryCsvs(input.hotelsCsv, input.ratesCsv, { sourceCode: SOURCE_CODES.suppliedInventory, provenance: 'private_partner' });
  await ensureDefaultSources(sql, input.workspaceId, 'private');
  const [run] = await sql`insert into runs (workspace_id, job_type, status, scope, provider_mode, started_at)
    values (${input.workspaceId}, 'import_inventory', 'running', ${sql.json({ sourceCode: SOURCE_CODES.suppliedInventory, snapshotKey: report.snapshotKey.slice(0, 16) })}, 'n/a', now())
    returning id`;
  try {
    const result = await ingestObservations(sql, {
      workspaceId: input.workspaceId,
      runId: run.id,
      sourceCode: SOURCE_CODES.suppliedInventory,
      observations,
      // not flagged complete: the extract is not confirmed to be the full feed
      snapshot: { scopeKey: 'all', snapshotKey: report.snapshotKey, observedAt: report.observedAt, complete: false, partial: false },
    });
    const counts = {
      hotelsInput: report.hotels.input, hotelsAccepted: report.hotels.accepted, hotelsRejected: report.hotels.rejected,
      ratesInput: report.rates.input, ratesAccepted: report.rates.accepted, ratesRejected: report.rates.rejected,
      ratesFilteredNonLeisure: report.rates.filteredNonLeisure, ratesUnmatchedHotelId: report.rates.unmatchedHotelId,
      ratesDuplicatesInFile: report.rates.duplicatesInFile,
      hotelsCreated: result.hotelsCreated, hotelsMatched: result.hotelsMatched, matchesQueued: result.matchesQueued,
      observationsInserted: result.observationsInserted, observationsDuplicate: result.observationsDuplicate, alertsCreated: result.alertsCreated,
    };
    const coverage = {
      scope: 'supplied partner inventory extract', sourcesAttempted: [SOURCE_CODES.suppliedInventory], sourcesSucceeded: [SOURCE_CODES.suppliedInventory],
      observedAt: report.observedAt, complete: false, partialFailures: [],
      limitations: ['Partner-sourced observations; not confirmed complete Nappr coverage, direct status or Nappr retail prices.'],
    };
    await sql`update runs set status = 'succeeded', counts = ${sql.json(counts)}, coverage = ${sql.json(coverage)},
      result = ${sql.json({ leadIds: result.leadIds, hotelIds: result.hotelIds })}, finished_at = now() where id = ${run.id}`;
    return { runId: run.id as string, counts, errors: report.errors, errorsTruncated: report.errorsTruncated };
  } catch (e) {
    // database error details can echo row values: store and show a generic message only
    await sql`update runs set status = 'failed', error = 'Inventory import failed while writing to the database', finished_at = now() where id = ${run.id}`;
    throw new Error(`Inventory import failed while writing to the database (${(e as { code?: string }).code ?? 'error'}). Nothing was imported.`);
  }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { hotels: { type: 'string' }, rates: { type: 'string' }, workspace: { type: 'string' } } });
  if (!values.hotels || !values.rates || !values.workspace) {
    console.error('usage: npm run import:inventory -- --hotels <path> --rates <path> --workspace <private-workspace-uuid>');
    process.exit(1);
  }
  const sql = createSql(env.databaseUrl(), 1);
  runInventoryImport(sql, { appMode: env.appMode(), workspaceId: values.workspace, hotelsCsv: readFileSync(values.hotels, 'utf8'), ratesCsv: readFileSync(values.rates, 'utf8') })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    })
    .finally(() => sql.end());
}
