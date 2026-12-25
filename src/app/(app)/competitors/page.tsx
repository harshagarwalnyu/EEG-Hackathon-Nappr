"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import type { CompetitorsResponse, ImportCompetitorResponse } from "@/types/api";
import { MARKET_LABELS, MARKETS } from "@/types/domain";
import { api, fmtDateTime, fmtMoney, fmtServiceDate, humanize, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, Loading, PageHeader, ProvenanceBadge, RunProgress, Section, startRun, TimeBlock, useAction, useMe, useWrite } from "@/components/ui";

export default function CompetitorsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const me = useMe();
  const { canWrite, why } = useWrite();

  const q = new URLSearchParams();
  for (const k of ["source", "market", "date"]) {
    const v = params.get(k);
    if (v) q.set(k, v);
  }
  const data = useApi<CompetitorsResponse>(`/api/competitors?${q.toString()}`);
  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace(`${pathname}?${next.toString()}`);
  };

  const [refreshRun, setRefreshRun] = useState<string | null>(null);
  const act = useAction();
  const refreshable = new Set(me?.capabilities.refreshSources ?? []);
  const refresh = (sourceCode: string) =>
    act.run("refresh" + sourceCode, async () => {
      const market = params.get("market");
      setRefreshRun(await startRun("/api/runs/refresh", { sourceCode, ...(market ? { market } : {}) }));
    });

  const d = data.data;
  const importable = d?.sources.filter((s) => s.role === "competitor" || s.role === "direct") ?? [];

  return (
    <>
      <PageHeader title="Competitors" sub="Listing coverage and observed day-use offers by platform. Observations come from permitted imports and refreshes only" />

      {d ? (
        <p className="note note-warn mb-4" data-testid="coverage-warning">
          {d.coverageWarning}
        </p>
      ) : null}

      <div className="card mb-4 flex flex-wrap items-end gap-2" role="search" aria-label="Observation filters">
        <div>
          <label className="field-label" htmlFor="f-source">
            Source
          </label>
          <select id="f-source" className="input" value={params.get("source") ?? ""} onChange={(e) => setFilter("source", e.target.value)} data-testid="filter-source">
            <option value="">All sources</option>
            {d?.sources.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-market">
            Market
          </label>
          <select id="f-market" className="input" value={params.get("market") ?? ""} onChange={(e) => setFilter("market", e.target.value)}>
            <option value="">All markets</option>
            {MARKETS.map((m) => (
              <option key={m} value={m}>
                {MARKET_LABELS[m]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-date">
            Service date
          </label>
          <input id="f-date" type="date" className="input" value={params.get("date") ?? ""} onChange={(e) => setFilter("date", e.target.value)} />
        </div>
        {q.toString() ? (
          <button type="button" className="btn" onClick={() => router.replace(pathname)}>
            Clear filters
          </button>
        ) : null}
      </div>

      {data.error ? <ErrorNote error={data.error} onRetry={data.reload} /> : null}
      {!d && !data.error ? <Loading /> : null}

      {d ? (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Refresh a source">
              <p className="mb-2 text-muted">A refresh records a new timestamped snapshot and compares it with the previous one. Repeating the same snapshot creates no duplicate alerts</p>
              <ul className="divide-y divide-hairline">
                {d.sources.map((s) => (
                  <li key={s.code} className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2">
                    <span>
                      <span className="font-medium text-ink">{s.name}</span> <ProvenanceBadge p={s.provenance} />
                      <span className="block text-muted">
                        {s.listingCount} listings · last observed {s.lastObservedAt ? fmtDateTime(s.lastObservedAt) : "never"}
                      </span>
                    </span>
                    {refreshable.has(s.code) ? (
                      <button type="button" className="btn" disabled={!canWrite || act.busy !== null} title={why} onClick={() => refresh(s.code)} data-testid="refresh-source" data-source={s.code}>
                        Refresh
                      </button>
                    ) : (
                      <span className="max-w-56 text-right text-muted">
                        {s.role === "supplied_inventory" ? "Imported privately from the command line" : `No automated refresh (${humanize(s.permissionState).toLowerCase()}). Import a CSV instead`}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <ErrorNote error={act.error} />
              {refreshRun ? <RunProgress runId={refreshRun} onDone={data.reload} /> : null}
            </Section>

            <ImportPanel sources={importable} demo={me?.workspace.mode === "demo"} onCommitted={data.reload} />
          </div>

          <Section title="Listing coverage" aside={<span className="meta">{d.listings.length} listings</span>}>
            {d.listings.length ? (
              <div className="overflow-x-auto">
                <table className="tbl" data-testid="listing-coverage">
                  <thead>
                    <tr>
                      <th>Hotel</th>
                      <th>Source</th>
                      <th>Market</th>
                      <th>Data</th>
                      <th>First observed</th>
                      <th>Last observed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.listings.map((l) => (
                      <tr key={l.listingId}>
                        <td>
                          {l.hotelId ? (
                            <Link href={`/hotels/${l.hotelId}`} className="font-medium">
                              {l.hotelName}
                            </Link>
                          ) : (
                            <span className="text-ink">{l.hotelName}</span>
                          )}
                          {l.pendingMatch ? (
                            <Link href="/matches" className="chip chip-warn ml-2">
                              Match pending
                            </Link>
                          ) : null}
                        </td>
                        <td className="meta">{l.sourceCode}</td>
                        <td>{l.market ? MARKET_LABELS[l.market] : "Unknown until matched"}</td>
                        <td>
                          <ProvenanceBadge p={l.provenance} />
                        </td>
                        <td className="whitespace-nowrap text-muted">{fmtDateTime(l.firstObservedAt)}</td>
                        <td className="whitespace-nowrap text-muted">{fmtDateTime(l.lastObservedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No listings observed for these filters">Import a competitor CSV or refresh a source above</Empty>
            )}
          </Section>

          <Section title="Observed offers" aside={<span className="meta">latest snapshot per listing · New York time · USD</span>}>
            {d.observations.length ? (
              <div className="overflow-x-auto">
                <table className="tbl" data-testid="observation-table">
                  <thead>
                    <tr>
                      <th>Hotel</th>
                      <th>Source</th>
                      <th>Date</th>
                      <th>Time block</th>
                      <th>Room</th>
                      <th className="num">Price</th>
                      <th>Availability</th>
                      <th>Observed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.observations.map((o) => (
                      <tr key={o.id}>
                        <td>{o.hotelId ? <Link href={`/hotels/${o.hotelId}`}>{o.hotelName}</Link> : o.hotelName}</td>
                        <td>
                          <span className="meta">{o.sourceCode}</span> <ProvenanceBadge p={o.provenance} />
                        </td>
                        <td className="whitespace-nowrap">{fmtServiceDate(o.serviceDate)}</td>
                        <td>
                          <TimeBlock checkInUtc={o.checkInUtc} checkOutUtc={o.checkOutUtc} />
                        </td>
                        <td>{o.roomCategory ?? "Unknown"}</td>
                        <td className="num">
                          <span className="text-ink">{fmtMoney(o.priceCents)}</span>
                          <div className="text-muted">{o.feeBasis === "unknown" ? "fee basis unknown" : humanize(o.feeBasis).toLowerCase()}</div>
                        </td>
                        <td>{humanize(o.availability)}</td>
                        <td className="whitespace-nowrap text-muted">{fmtDateTime(o.observedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No offers observed for these filters">An empty table means nothing was collected, not that nothing is available</Empty>
            )}
          </Section>
        </>
      ) : null}
    </>
  );
}

function ImportPanel({ sources, demo, onCommitted }: { sources: CompetitorsResponse["sources"]; demo: boolean; onCommitted: () => void }) {
  const { canWrite, why } = useWrite();
  const [csv, setCsv] = useState<{ name: string; text: string } | null>(null);
  const [sourceCode, setSourceCode] = useState("");
  const [provenance, setProvenance] = useState<"public" | "synthetic">(demo ? "synthetic" : "public");
  const [complete, setComplete] = useState(false);
  const [result, setResult] = useState<ImportCompetitorResponse | null>(null);
  const act = useAction();
  const source = sourceCode || sources[0]?.code || "";

  const send = (commit: boolean) =>
    act.run(commit ? "commit" : "preview", async () => {
      const res = await api<ImportCompetitorResponse>("/api/import/competitor", { method: "POST", body: { csv: csv!.text, sourceCode: source, provenance, complete, commit } });
      setResult(res);
      if (res.committed) onCommitted();
    });
  const pick = async (file: File | undefined) => {
    setResult(null);
    act.clearError();
    setCsv(file ? { name: file.name, text: await file.text() } : null);
  };
  const stale = () => setResult(null); // any input change invalidates the preview

  const ready = canWrite && csv !== null && source !== "";
  const previewed = result !== null && !result.committed;

  return (
    <Section title="Import competitor observations" aside={<a href="/api/import/competitor/template" data-testid="import-template">Download CSV template</a>}>
      <p className="mb-2 text-muted">For manual observations of public pages, or permitted exports. Preview first, then commit. Importing the same file again adds nothing</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="field-label" htmlFor="i-file">
            CSV file
          </label>
          <input id="i-file" type="file" accept=".csv,text/csv" className="block w-full text-[13px]" onChange={(e) => void pick(e.target.files?.[0])} data-testid="import-file" />
        </div>
        <div>
          <label className="field-label" htmlFor="i-source">
            Source
          </label>
          <select
            id="i-source"
            className="input w-full"
            value={source}
            onChange={(e) => {
              setSourceCode(e.target.value);
              stale();
            }}
            data-testid="import-source"
          >
            {sources.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="i-prov">
            These rows are
          </label>
          <select
            id="i-prov"
            className="input w-full"
            value={provenance}
            onChange={(e) => {
              setProvenance(e.target.value as "public" | "synthetic");
              stale();
            }}
            data-testid="import-provenance"
          >
            <option value="public">Manual observations of public pages</option>
            <option value="synthetic">Synthetic test data</option>
          </select>
        </div>
        <label className="flex items-start gap-2 sm:col-span-2">
          <input
            type="checkbox"
            className="mt-1"
            checked={complete}
            onChange={(e) => {
              setComplete(e.target.checked);
              stale();
            }}
            data-testid="import-complete"
          />
          <span>
            This file is a complete scan of the source for its scope
            <span className="block text-muted">Only complete scans can ever mark a listing as not observed. Leave unchecked when unsure</span>
          </span>
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className="btn" disabled={!ready || act.busy !== null} title={why ?? (!csv ? "Choose a CSV file first" : undefined)} onClick={() => send(false)} data-testid="import-preview">
          {act.busy === "preview" ? "Checking" : "Preview"}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!ready || !previewed || result.report.accepted === 0 || act.busy !== null}
          title={why ?? (!previewed ? "Preview the file before committing" : result.report.accepted === 0 ? "No valid rows to import" : undefined)}
          onClick={() => send(true)}
          data-testid="import-commit"
        >
          {act.busy === "commit" ? "Importing" : "Commit import"}
        </button>
        {csv ? <span className="meta">{csv.name}</span> : null}
      </div>
      <ErrorNote error={act.error} />

      {result ? (
        <div className="note mt-4" data-testid="import-report" aria-live="polite">
          <p className="font-medium text-ink">{result.committed ? "Import committed" : "Preview, nothing saved yet"}</p>
          <dl className="mt-2 grid grid-cols-4 gap-2">
            {(
              [
                ["Rows read", result.report.input],
                ["Accepted", result.report.accepted],
                ["Rejected", result.report.rejected],
                ["Duplicates in file", result.report.duplicatesInFile],
              ] as const
            ).map(([label, n]) => (
              <div key={label}>
                <dt className="text-muted">{label}</dt>
                <dd className="text-base text-ink" data-testid={`import-${label.split(" ")[0].toLowerCase()}`}>
                  {n}
                </dd>
              </div>
            ))}
          </dl>
          {result.report.errors.length ? (
            <ul className="mt-2 space-y-1">
              {result.report.errors.map((e, i) => (
                <li key={i}>
                  <span className="meta">row {e.row}</span> {e.reason}
                </li>
              ))}
              {result.report.rejected > result.report.errors.length ? <li className="text-muted">{result.report.rejected - result.report.errors.length} more rejected rows not shown</li> : null}
            </ul>
          ) : null}
          {result.runId ? <RunProgress runId={result.runId} onDone={onCommitted} /> : null}
        </div>
      ) : null}
    </Section>
  );
}
