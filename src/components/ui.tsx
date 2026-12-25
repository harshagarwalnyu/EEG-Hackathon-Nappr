"use client";
// Shared presentation pieces for the operational UI. Plain elements + Tailwind; no component library.
import Link from "next/link";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { AlertItem, LifecycleEvent, MeResponse, RunAccepted, RunDetail } from "@/types/api";
import { PIPELINE_STAGE_LABELS, PIPELINE_STAGES, type LeadStatus, type PipelineStage, type Provenance, type RunStatus, type VerificationState } from "@/types/domain";
import { api, ApiError, fmtDateTime, fmtPct, fmtScore, fmtWindow, humanize, JOB_LABELS, lifecycleText, TERMINAL, useRunPoll } from "@/lib/client/api";

// ---- session / permissions ----
export const MeContext = createContext<MeResponse | null>(null);
export const useMe = () => useContext(MeContext);
/** Whether the current visitor may mutate, and the reason shown on disabled controls when not. */
export function useWrite(): { canWrite: boolean; why: string | undefined } {
  const me = useMe();
  if (!me) return { canWrite: false, why: "Loading session" };
  if (me.canWrite) return { canWrite: true, why: undefined };
  return { canWrite: false, why: me.user ? "Viewer role: read-only" : "Sign in to make changes" };
}

/** Run a mutation with busy + error state. `busy` holds the key of the action in flight. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, "client_error", "Something went wrong.", "Retry."));
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run, clearError: () => setError(null) };
}

// ---- states ----
export function ErrorNote({ error, onRetry }: { error: ApiError | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div role="alert" className="note note-err flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="error-note">
      <span>
        <strong>{error.message}</strong>
        {error.nextAction ? ` ${error.nextAction}` : ""}
        {error.correlationId ? <span className="meta ml-2">ref {error.correlationId}</span> : null}
      </span>
      {onRetry ? (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}
export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <p role="status" className="py-6 text-muted">
      {label}
    </p>
  );
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-hairline px-4 py-6 text-center">
      <p className="font-medium text-ink">{title}</p>
      {children ? <div className="mt-1 text-muted">{children}</div> : null}
    </div>
  );
}
export function PageHeader({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="page-title">{title}</h1>
        {sub ? <p className="mt-1 max-w-3xl text-muted">{sub}</p> : null}
      </div>
      {children ? <div className="flex flex-wrap items-end gap-2">{children}</div> : null}
    </header>
  );
}
export function Section({ title, aside, children, id }: { title: string; aside?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="card mb-4 scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-title">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

// ---- badges ----
export function ProvenanceBadge({ p }: { p: Provenance }) {
  if (p === "synthetic")
    return (
      <span className="chip chip-synthetic" title="Synthetic fixture data — not a real observation">
        Synthetic
      </span>
    );
  return (
    <span className="chip chip-plain" title={p === "public" ? "Collected from public sources" : "Partner-sourced observation (private)"}>
      {p === "public" ? "Public source" : "Partner data"}
    </span>
  );
}
const RUN_TONE: Record<RunStatus, string> = { queued: "", running: "chip-warn", succeeded: "chip-ok", partial: "chip-warn", failed: "chip-err" };
export function RunStatusChip({ status }: { status: RunStatus }) {
  return (
    <span className={`chip ${RUN_TONE[status]}`} data-testid="run-status" data-status={status}>
      {humanize(status)}
    </span>
  );
}
const LEAD_TONE: Record<LeadStatus, string> = { new: "", researching: "chip-warn", ready: "chip-ok", contacted: "chip-ok", dismissed: "chip-plain" };
export function LeadStatusChip({ status }: { status: LeadStatus }) {
  return <span className={`chip ${LEAD_TONE[status]}`}>{humanize(status)}</span>;
}
export function VerificationChip({ v }: { v: VerificationState }) {
  const tone = v === "sourced" ? "chip-ok" : v === "provisional" ? "chip-warn" : "chip-plain";
  const tip =
    v === "sourced" ? "Stated on a retrieved source (not a deliverability check)" : v === "provisional" ? "Search snippet or indirect source only" : "Not verified against a source";
  return (
    <span className={`chip ${tone}`} title={tip}>
      {humanize(v)}
    </span>
  );
}
/** Score with coverage. Unscored is never rendered as 0; partial coverage is visibly marked. */
export function ScoreCell({ score, coverage }: { score: number | null; coverage: number }) {
  if (score === null) return <span className="text-muted">Unscored</span>;
  const partial = coverage < 0.999;
  return (
    <span className="whitespace-nowrap">
      <span className="font-medium text-ink">{fmtScore(score)}</span>
      <span className={`ml-2 chip ${partial ? "chip-warn" : "chip-plain"}`} title="Share of score weight backed by evidence">
        {partial ? `partial · ${fmtPct(coverage)} evidence` : "full evidence"}
      </span>
    </span>
  );
}

// ---- run progress (real persisted state; no fake percentages) ----
export function RunProgress({ runId, onDone }: { runId: string; onDone?: (run: RunDetail) => void }) {
  const { run, error } = useRunPoll(runId, onDone);
  const last = run?.events.at(-1);
  return (
    <div className="note mt-2" aria-live="polite" data-testid="run-progress">
      <div className="flex flex-wrap items-center gap-2">
        {run ? <RunStatusChip status={run.status} /> : <span className="chip">Starting</span>}
        <span className="font-medium text-ink">{run ? (JOB_LABELS[run.jobType] ?? run.jobType) : "Run"}</span>
        {run?.providerMode ? <span className="meta">provider {run.providerMode}</span> : null}
        <Link href={`/runs/${runId}`}>Open run</Link>
      </div>
      {last ? (
        <p className="mt-1 text-muted">
          {last.stage}: {last.message}
        </p>
      ) : null}
      {run && TERMINAL.has(run.status) ? (
        <div className="mt-1">
          {run.error ? <p className="text-err">{run.error}</p> : null}
          {run.resultHotels.length ? (
            <p>
              Result:{" "}
              {run.resultHotels.map((h, i) => (
                <span key={h.hotelId}>
                  {i ? ", " : ""}
                  <Link href={`/hotels/${h.hotelId}`} data-testid="run-result-hotel">
                    {h.hotelName}
                  </Link>
                </span>
              ))}
            </p>
          ) : (
            <p className="text-muted">No hotels were created or updated by this run</p>
          )}
        </div>
      ) : null}
      <ErrorNote error={error} />
    </div>
  );
}

/** Start a run via POST and return its id. */
export async function startRun(path: string, body: unknown): Promise<string> {
  return (await api<RunAccepted>(path, { method: "POST", body })).runId;
}

// ---- alerts ----
export function AlertList({ alerts, onChange, showHotel = true }: { alerts: AlertItem[]; onChange: () => void; showHotel?: boolean }) {
  const { canWrite, why } = useWrite();
  const act = useAction();
  const setState = (id: string, state: "read" | "dismissed") =>
    act.run(id + state, async () => {
      await api(`/api/alerts/${id}`, { method: "PATCH", body: { state } });
      onChange();
    });
  return (
    <>
      <ErrorNote error={act.error} />
      <ul className="divide-y divide-hairline">
        {alerts.map((a) => (
          <li key={a.id} className="flex flex-wrap items-start justify-between gap-2 py-2" data-testid="alert-item" data-state={a.state}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`chip ${a.severity === "high" ? "chip-err" : a.severity === "medium" ? "chip-warn" : ""}`}>{humanize(a.eventType)}</span>
                {a.state === "new" ? <span className="chip chip-ok">New</span> : null}
                <ProvenanceBadge p={a.provenance} />
                {showHotel ? (
                  <Link href={`/hotels/${a.hotelId}`} className="font-medium">
                    {a.hotelName}
                  </Link>
                ) : null}
              </div>
              <p className="mt-1 text-ink">{a.summary}</p>
              <p className="text-muted">
                Proposed action: {a.proposedAction} · {fmtDateTime(a.createdAt)}
                {a.runId ? (
                  <>
                    {" · "}
                    <Link href={`/runs/${a.runId}`}>run</Link>
                  </>
                ) : null}
              </p>
            </div>
            <div className="flex gap-2">
              {a.state === "new" ? (
                <button type="button" className="btn" disabled={!canWrite || act.busy !== null} title={why} onClick={() => setState(a.id, "read")} data-testid="alert-read">
                  Mark read
                </button>
              ) : null}
              <button type="button" className="btn" disabled={!canWrite || act.busy !== null} title={why} onClick={() => setState(a.id, "dismissed")} data-testid="alert-dismiss">
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---- lead disposition (manual assertions; research never resets these) ----
export function LeadStatusActions({ leadId, status, onChange }: { leadId: string; status: LeadStatus; onChange: () => void }) {
  const { canWrite, why } = useWrite();
  const act = useAction();
  const set = (next: "new" | "ready" | "contacted" | "dismissed") =>
    act.run(next, async () => {
      await api(`/api/leads/${leadId}`, { method: "PATCH", body: { status: next } });
      onChange();
    });
  const off = !canWrite || act.busy !== null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {status === "dismissed" ? (
        <button type="button" className="btn" disabled={off} title={why} onClick={() => set("new")} data-testid="lead-reopen">
          Reopen
        </button>
      ) : (
        <>
          {status === "contacted" ? (
            <button type="button" className="btn" disabled={off} title={why} onClick={() => set("ready")} data-testid="lead-uncontact">
              Undo contacted
            </button>
          ) : (
            <button type="button" className="btn" disabled={off} title={why ?? "Manual assertion: you contacted this hotel outside this tool"} onClick={() => set("contacted")} data-testid="lead-contacted">
              Mark contacted
            </button>
          )}
          <button type="button" className="btn" disabled={off} title={why} onClick={() => set("dismissed")} data-testid="lead-dismiss">
            Dismiss
          </button>
        </>
      )}
      {act.error ? <span className="text-err">{act.error.message}</span> : null}
    </span>
  );
}

// ---- partnership pipeline ----
const STAGE_TONE: Record<PipelineStage, string> = { qualified: "", contacted: "", responded: "chip-warn", meeting_scheduled: "chip-warn", partnership_secured: "chip-ok", closed_lost: "chip-plain" };
export function StageChip({ stage }: { stage: PipelineStage }) {
  return <span className={`chip ${STAGE_TONE[stage]}`}>{PIPELINE_STAGE_LABELS[stage]}</span>;
}
/** Move a lead to a stage. Sends the stage the user is looking at, so a stale or repeated click is rejected, not recorded twice. */
export function StageSelect({ leadId, stage, leadStatus, onChange }: { leadId: string; stage: PipelineStage | null; leadStatus: LeadStatus; onChange: () => void }) {
  const { canWrite, why } = useWrite();
  const act = useAction();
  const dismissed = leadStatus === "dismissed";
  const move = (to: PipelineStage) =>
    act.run(to, async () => {
      await api(`/api/leads/${leadId}/stage`, { method: "POST", body: { stage: to, expectedStage: stage } });
      onChange();
    });
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <select
        className="input"
        aria-label="Partnership stage"
        value={stage ?? ""}
        disabled={!canWrite || dismissed || act.busy !== null}
        title={why ?? (dismissed ? "Reopen the lead before moving it in the pipeline" : "Recorded as a partnership lifecycle event")}
        onChange={(e) => (e.target.value ? void move(e.target.value as PipelineStage) : undefined)}
        data-testid="stage-select"
      >
        {stage === null ? <option value="">Not in pipeline</option> : null}
        {PIPELINE_STAGES.map((s) => (
          <option key={s} value={s} disabled={stage === null && s === "closed_lost"}>
            {PIPELINE_STAGE_LABELS[s]}
          </option>
        ))}
      </select>
      {act.error ? <span className="text-err">{act.error.message}</span> : null}
    </span>
  );
}
const WHOP_TONE = { delivered: "chip-ok", pending: "chip-plain", failed: "chip-err" } as const;
/** Ledger events, newest first. */
export function LifecycleList({ events, showHotel = false }: { events: LifecycleEvent[]; showHotel?: boolean }) {
  return (
    <ul className="divide-y divide-hairline" data-testid="lifecycle-list">
      {events.map((e) => (
        <li key={e.id} className="py-2" data-testid="lifecycle-event">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ink">
              {showHotel ? (
                <>
                  <Link href={`/hotels/${e.hotelId}`}>{e.hotelName}</Link>{" · "}
                </>
              ) : null}
              {lifecycleText(e)}
            </span>
            {e.whopStatus ? (
              <span className={`chip ${WHOP_TONE[e.whopStatus]}`} title="Delivery of this event to Whop">
                Whop {e.whopStatus}
              </span>
            ) : null}
          </div>
          <div className="meta">
            {fmtDateTime(e.occurredAt)}
            {e.actorEmail ? ` · ${e.actorEmail}` : ""}
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---- signature detail: a day-use time block on a 6am–midnight strip, New York time ----
const hmFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function nyHour(iso: string): number {
  const [h, m] = hmFmt.format(new Date(iso)).split(":").map(Number);
  return h + m / 60;
}
const STRIP_START = 6;
const STRIP_HOURS = 18;
export function TimeBlock({ checkInUtc, checkOutUtc, accent }: { checkInUtc: string | null; checkOutUtc: string | null; accent?: boolean }) {
  const label = fmtWindow(checkInUtc, checkOutUtc);
  let bar: { left: number; width: number } | null = null;
  if (checkInUtc && checkOutUtc) {
    const a = Math.max(nyHour(checkInUtc), STRIP_START);
    const b = Math.min(nyHour(checkOutUtc) || 24, STRIP_START + STRIP_HOURS);
    if (b > a) bar = { left: ((a - STRIP_START) / STRIP_HOURS) * 100, width: ((b - a) / STRIP_HOURS) * 100 };
  }
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      {bar ? (
        <span className={`daystrip ${accent ? "daystrip-accent" : ""}`} aria-hidden="true" title="6am to midnight, New York time">
          <i style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />
        </span>
      ) : null}
      <span>{label}</span>
    </span>
  );
}
