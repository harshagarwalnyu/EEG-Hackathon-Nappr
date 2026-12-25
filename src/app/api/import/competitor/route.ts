import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { ingestObservations } from '@/lib/db/ingest';
import { ApiError, parseBody, route } from '@/lib/http';
import { addEvent, createRun, finishRun } from '@/lib/jobs/queue';
import { parseCompetitorCsv } from '@/lib/sources/csv-competitor';
import { importCompetitorBody, type ImportCompetitorResponse } from '@/types/api';

const MAX_ROWS = 5000;

// Bounded CSV import of permitted/manual competitor observations. Preview first (commit=false),
// then an explicit commit. Deterministic and fast, so it runs inside the request and is
// recorded as a run. Replaying the same file inserts nothing and raises no new alerts.
export const POST = route(async (req) => {
  const access = await requireWrite(req);
  const b = await parseBody(req, importCompetitorBody);
  const sql = getSql();
  const ws = access.workspace.id;
  const [source] = await sql`select code, role from sources where workspace_id = ${ws} and code = ${b.sourceCode}`;
  if (!source || source.role === 'supplied_inventory' || source.role === 'research') {
    throw new ApiError(400, 'invalid_source', 'Choose a competitor or direct-site source for this import.');
  }
  // A demo workspace only ever holds synthetic or public data.
  const provenance = b.provenance;
  const parsed = parseCompetitorCsv(b.csv, { sourceCode: b.sourceCode, provenance });
  const report: ImportCompetitorResponse['report'] = { ...parsed.report, errors: parsed.report.errors.slice(0, 50) };
  if (report.input > MAX_ROWS) throw new ApiError(413, 'too_many_rows', `This file has ${report.input} rows for the selected source; the limit is ${MAX_ROWS} per import.`, 'Split the file and import it in parts.');
  if (!b.commit) return Response.json({ report, committed: false, runId: null } satisfies ImportCompetitorResponse);
  if (parsed.observations.length === 0) {
    throw new ApiError(400, 'nothing_to_import', 'No valid rows to import.', 'Fix the rejected rows (see the preview) and upload again.');
  }
  // A rejected row is a hotel we did not record, so its absence must not read as a removal.
  const complete = b.complete && report.rejected === 0;

  const run = await createRun(sql, { workspaceId: ws, jobType: 'import_competitor', requestedBy: access.user.id, status: 'running',
    scope: { sourceCode: b.sourceCode, provenance, complete, snapshotKey: parsed.snapshotKey } });
  await audit(ws, access.user.id, 'import.competitor', 'runs', run.id, { rows: report.input });
  const base = { coverage: null, providerMode: 'n/a' as const };
  try {
    await addEvent(sql, ws, run.id, 'validate', report.rejected ? 'warn' : 'ok', `Validated ${report.input} rows: ${report.accepted} accepted, ${report.rejected} rejected, ${report.duplicatesInFile} duplicate(s) in file.`);
    const r = await ingestObservations(sql, {
      workspaceId: ws, runId: run.id, sourceCode: b.sourceCode, observations: parsed.observations,
      snapshot: { scopeKey: parsed.scopeKey, snapshotKey: parsed.snapshotKey, observedAt: parsed.observedAt, complete, partial: false },
    });
    await addEvent(sql, ws, run.id, 'ingest', 'ok', `Stored ${r.observationsInserted} new observations (${r.observationsDuplicate} already stored), ${r.matchesQueued} match(es) queued for review, ${r.alertsCreated} new alert(s).`);
    await finishRun(sql, ws, run.id, {
      ...base, status: 'succeeded',
      counts: { input: report.input, accepted: report.accepted, rejected: report.rejected, duplicatesInFile: report.duplicatesInFile,
        observationsInserted: r.observationsInserted, observationsDuplicate: r.observationsDuplicate, listings: r.listingsUpserted,
        hotelsCreated: r.hotelsCreated, hotelsMatched: r.hotelsMatched, matchesQueued: r.matchesQueued, alertsCreated: r.alertsCreated },
      coverage: { scope: `${b.sourceCode} / ${parsed.scopeKey}`, sourcesAttempted: [b.sourceCode], sourcesSucceeded: [b.sourceCode], observedAt: parsed.observedAt,
        complete, limitations: complete ? [] : [`${b.complete ? `Not treated as a complete scan because ${report.rejected} row(s) were rejected` : 'Not declared a complete scan'}: missing listings are not evidence of removal.`], partialFailures: [] },
      result: { hotelIds: r.hotelIds, leadIds: r.leadIds },
    });
  } catch (e) {
    console.error(`[run ${run.id}] import failed: ${e instanceof Error ? e.message : 'unknown'}`);
    await finishRun(sql, ws, run.id, { ...base, status: 'failed', counts: {}, result: { hotelIds: [], leadIds: [] }, error: 'The import could not be stored. Nothing was changed.' });
  }
  return Response.json({ report, committed: true, runId: run.id } satisfies ImportCompetitorResponse);
});
