"use client";
import Link from "next/link";
import { useEffect, useRef } from "react";
import type { RunsResponse } from "@/types/api";
import { countsText, duration, fmtDateTime, JOB_LABELS, scopeText, TERMINAL, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, Loading, PageHeader, RunStatusChip } from "@/components/ui";

export default function RunsPage() {
  const runs = useApi<RunsResponse>("/api/runs");
  const { data, reload } = runs;
  const polls = useRef(0);

  // While any run is active, refetch with backoff (2s → 10s). Stops when all runs are terminal.
  useEffect(() => {
    if (!data) return;
    if (!data.runs.some((r) => !TERMINAL.has(r.status))) {
      polls.current = 0;
      return;
    }
    const t = setTimeout(reload, Math.min(2000 * 1.4 ** polls.current++, 10_000));
    return () => clearTimeout(t);
  }, [data, reload]);

  return (
    <>
      <PageHeader title="Runs" sub="Every discovery, research, import and refresh job with its persisted status, source coverage and failures" />
      {runs.error ? <ErrorNote error={runs.error} onRetry={reload} /> : null}
      {!data && !runs.error ? <Loading /> : null}
      {data && data.runs.length === 0 ? (
        <Empty title="No runs yet">
          Start a discovery from the <Link href="/dashboard">Dashboard</Link> or import observations on <Link href="/competitors">Competitors</Link>
        </Empty>
      ) : null}
      {data && data.runs.length > 0 ? (
        <div className="card overflow-x-auto p-0">
          <table className="tbl" data-testid="runs-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Status</th>
                <th>Scope</th>
                <th>Provider</th>
                <th>Counts</th>
                <th>Started</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => (
                <tr key={r.id} data-testid="run-row" data-run-id={r.id}>
                  <td>
                    <Link href={`/runs/${r.id}`} className="font-medium">
                      {JOB_LABELS[r.jobType] ?? r.jobType}
                    </Link>
                    {r.attempt > 1 || r.retryOf ? <span className="meta ml-2">retry</span> : null}
                  </td>
                  <td>
                    <RunStatusChip status={r.status} />
                    {r.error ? <div className="mt-1 max-w-72 text-err">{r.error}</div> : null}
                  </td>
                  <td>{scopeText(r.scope)}</td>
                  <td className="meta">{r.providerMode ?? "—"}</td>
                  <td className="max-w-72">{countsText(r.counts)}</td>
                  <td className="whitespace-nowrap text-muted">{fmtDateTime(r.startedAt ?? r.createdAt)}</td>
                  <td className="whitespace-nowrap text-muted">{duration(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
