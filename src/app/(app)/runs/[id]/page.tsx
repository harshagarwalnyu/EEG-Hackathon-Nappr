"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { countsText, duration, fmtDateTime, humanize, JOB_LABELS, scopeText, TERMINAL, useRunPoll } from "@/lib/client/api";
import { ErrorNote, Loading, RunStatusChip, Section, startRun, useAction, useWrite } from "@/components/ui";

const EVENT_TONE = { info: "", ok: "chip-ok", warn: "chip-warn", error: "chip-err" } as const;

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { canWrite, why } = useWrite();
  const { run, error } = useRunPoll(id);
  const act = useAction();

  if (!run)
    return (
      <>
        {error ? <ErrorNote error={error} /> : <Loading />}
        <p className="mt-4">
          <Link href="/runs">Back to runs</Link>
        </p>
      </>
    );

  const done = TERMINAL.has(run.status);
  const retry = () => act.run("retry", async () => router.push(`/runs/${await startRun(`/api/runs/${run.id}/retry`, {})}`));

  return (
    <>
      <header className="mb-4">
        <p className="mb-2 text-[13px]">
          <Link href="/runs">Runs</Link>
        </p>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="page-title">{JOB_LABELS[run.jobType] ?? run.jobType}</h1>
            <RunStatusChip status={run.status} />
            {!done ? <span className="text-muted" aria-live="polite">Checking for updates</span> : null}
          </div>
          {run.status === "failed" || run.status === "partial" ? (
            <button type="button" className="btn btn-primary" disabled={!canWrite || act.busy !== null} title={why ?? "Starts a new attempt. This run is kept"} onClick={retry} data-testid="retry-run">
              Retry run
            </button>
          ) : null}
        </div>
        <p className="mt-2 text-muted">
          {scopeText(run.scope)} · provider {run.providerMode ?? "not recorded"} · created {fmtDateTime(run.createdAt)} · {duration(run)}
          {run.retryOf ? (
            <>
              {" · retry of "}
              <Link href={`/runs/${run.retryOf}`}>earlier run</Link>
            </>
          ) : null}
        </p>
        {run.error ? (
          <p className="note note-err mt-2" role="alert" data-testid="run-error">
            {run.error}
            {run.status === "failed" ? " — nothing from this run is treated as a market change" : ""}
          </p>
        ) : null}
        <ErrorNote error={act.error} />
        <ErrorNote error={error} />
      </header>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <Section title="Events" aside={<span className="meta">{run.events.length} recorded</span>}>
            {run.events.length ? (
              <ol className="divide-y divide-hairline" data-testid="run-events">
                {run.events.map((e) => (
                  <li key={e.id} className="grid grid-cols-[10rem_8rem_1fr] gap-2 py-2" data-testid="run-event">
                    <span className="meta">{fmtDateTime(e.at)}</span>
                    <span>
                      <span className={`chip ${EVENT_TONE[e.status]}`}>{e.stage}</span>
                    </span>
                    <span className={e.status === "error" ? "text-err" : ""}>{e.message}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-muted">{done ? "This run recorded no events" : "Waiting for the worker to pick up this run"}</p>
            )}
          </Section>
        </div>

        <div className="min-w-0">
          <Section title="Results">
            <p data-testid="run-counts">{countsText(run.counts)}</p>
            {run.resultHotels.length ? (
              <ul className="mt-2 space-y-1" data-testid="run-results">
                {run.resultHotels.map((h) => (
                  <li key={h.hotelId}>
                    <Link href={`/hotels/${h.hotelId}`} data-testid="run-result-hotel">
                      {h.hotelName}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-muted">{done ? "No hotels were created or updated" : "Results appear when the run finishes"}</p>
            )}
          </Section>

          <Section title="Source coverage">
            {run.coverage ? (
              <dl className="space-y-2" data-testid="run-coverage">
                <div>
                  <dt className="text-muted">Scope</dt>
                  <dd>{run.coverage.scope}</dd>
                </div>
                <div>
                  <dt className="text-muted">Sources attempted</dt>
                  <dd>{run.coverage.sourcesAttempted.join(", ") || "None"}</dd>
                </div>
                <div>
                  <dt className="text-muted">Sources succeeded</dt>
                  <dd>{run.coverage.sourcesSucceeded.join(", ") || "None"}</dd>
                </div>
                <div>
                  <dt className="text-muted">Completeness</dt>
                  <dd>{run.coverage.complete ? "Complete scan of the scope" : "Not a complete scan. Absence from this run proves nothing"}</dd>
                </div>
                {run.coverage.limitations.length ? (
                  <div>
                    <dt className="text-muted">Limitations</dt>
                    <dd>
                      <ul className="list-disc pl-5">
                        {run.coverage.limitations.map((l, i) => (
                          <li key={i}>{l}</li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                ) : null}
                {run.coverage.partialFailures.length ? (
                  <div>
                    <dt className="text-muted">Partial failures</dt>
                    <dd>
                      <ul className="list-disc pl-5 text-err">
                        {run.coverage.partialFailures.map((l, i) => (
                          <li key={i}>{l}</li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt className="text-muted">Observed</dt>
                  <dd>{fmtDateTime(run.coverage.observedAt)}</dd>
                </div>
              </dl>
            ) : (
              <p className="text-muted">{done ? "No coverage metadata was recorded" : "Coverage is recorded when the run finishes"}</p>
            )}
          </Section>

          <p className="meta">
            run {run.id} · attempt {run.attempt} · {humanize(run.status)}
          </p>
        </div>
      </div>
    </>
  );
}
