"use client";
// Browser-side API helper, hooks and formatters for the operational UI.
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import type { ApiErrorBody, LifecycleEvent, RunDetail, RunSummary } from "@/types/api";
import { PIPELINE_STAGE_LABELS, type OpportunityType, type RunStatus } from "@/types/domain";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public nextAction?: string,
    public correlationId?: string,
  ) {
    super(message);
  }
}

async function request(path: string, init?: { method?: string; body?: unknown }): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init?.method ?? "GET",
      credentials: "same-origin",
      headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError(0, "network_error", "Could not reach the server.", "Check your connection and retry.");
  }
  if (res.ok) return res;
  let body: ApiErrorBody | null = null;
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    /* non-JSON error body */
  }
  if (res.status === 401 && !window.location.pathname.startsWith("/login")) {
    const next = window.location.pathname + window.location.search;
    // Full page load on purpose: this runs outside React and must drop all client state.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign(`/login?next=${encodeURIComponent(next)}`);
  }
  throw new ApiError(
    res.status,
    body?.error?.code ?? `http_${res.status}`,
    body?.error?.message ?? `Request failed (${res.status}).`,
    body?.error?.nextAction,
    body?.error?.correlationId,
  );
}

/** JSON API call. Throws ApiError on non-2xx. 204 resolves to undefined. */
export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await request(path, init);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** POST that returns a file; triggers a browser download. */
export async function apiDownload(path: string, body: unknown, fallbackName: string): Promise<void> {
  const res = await request(path, { method: "POST", body });
  const name = /filename="?([^";]+)"?/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** GET a JSON resource. `refreshKey` forces a refetch when it changes; reload() refetches on demand. */
export function useApi<T>(path: string | null, refreshKey?: string) {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: ApiError | null }>({ key: null, data: null, error: null });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api<T>(path).then(
      (data) => {
        if (!cancelled) setState({ key: path, data, error: null });
      },
      (error: ApiError) => {
        if (!cancelled) setState((s) => ({ key: path, data: s.key === path ? s.data : null, error }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path, tick, refreshKey]);
  const current = state.key === path;
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: current ? state.data : null, error: current ? state.error : null, loading: path !== null && !current, reload };
}

export const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "partial", "failed"]);

/** Poll a run with backoff (1s → 8s) until it reaches a persisted terminal state. */
export function useRunPoll(runId: string | null, onDone?: (run: RunDetail) => void) {
  const [state, setState] = useState<{ id: string | null; run: RunDetail | null; error: ApiError | null }>({ id: null, run: null, error: null });
  const done = useEffectEvent((run: RunDetail) => onDone?.(run));
  useEffect(() => {
    if (!runId) return;
    let stopped = false;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const run = await api<RunDetail>(`/api/runs/${runId}`);
        if (stopped) return;
        setState({ id: runId, run, error: null });
        if (TERMINAL.has(run.status)) return done(run);
      } catch (e) {
        if (stopped) return;
        const error = e as ApiError;
        setState((s) => ({ id: runId, run: s.id === runId ? s.run : null, error }));
        if (error.status >= 400 && error.status < 500) return; // not retryable
      }
      delay = Math.min(delay * 1.5, 8000);
      timer = setTimeout(tick, delay);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [runId]);
  const current = state.id === runId;
  return { run: current ? state.run : null, error: current ? state.error : null };
}

// ---- formatting (display timezone America/New_York, USD) ----
const NY = "America/New_York";
const dateTimeFmt = new Intl.DateTimeFormat("en-US", { timeZone: NY, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: NY, hour: "numeric", minute: "2-digit" });
const moneyFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : `${dateTimeFmt.format(d)} ET`;
}
/** Time block in New York time; unknown ends are shown as unknown, never invented. */
export function fmtWindow(checkInUtc: string | null, checkOutUtc: string | null): string {
  if (!checkInUtc && !checkOutUtc) return "Time unknown";
  const f = (s: string | null) => (s ? timeFmt.format(new Date(s)) : "?");
  return `${f(checkInUtc)}–${f(checkOutUtc)} ET`;
}
export function fmtMoney(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? "Unknown" : moneyFmt.format(cents / 100);
}
export function fmtServiceDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
}
export function fmtScore(score: number | null): string {
  return score === null ? "Unscored" : String(Math.round(score));
}
export function fmtPct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

export const OPPORTUNITY_LABELS: Record<OpportunityType, string> = {
  new_inventory_candidate: "Not found in supplied inventory",
  aggregator_to_direct_candidate: "Potential direct partnership",
  price_disadvantage: "Observed platform price difference",
  time_slot_gap: "Observed time-slot coverage gap",
  new_competitor_listing: "Newly observed competitor listing",
};
export const JOB_LABELS: Record<string, string> = {
  discover: "Discovery",
  research: "Hotel research",
  refresh: "Refresh",
  import_competitor: "Competitor CSV import",
  import_inventory: "Inventory import",
};
/** One ledger event in words. */
export function lifecycleText(e: Pick<LifecycleEvent, "eventType" | "fromStage" | "toStage" | "isCorrection">): string {
  if (e.eventType === "outreach_approved") return "Outreach draft approved";
  if (e.eventType === "outreach_exported") return "Approved outreach exported";
  const to = e.toStage ? PIPELINE_STAGE_LABELS[e.toStage] : "—";
  if (!e.fromStage) return `Entered pipeline: ${to}`;
  return `${e.isCorrection ? "Corrected: " : ""}${PIPELINE_STAGE_LABELS[e.fromStage]} → ${to}`;
}
export const humanize = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

// ---- run summaries ----
export function scopeText(scope: Record<string, unknown>): string {
  const parts = Object.entries(scope)
    .filter(([k, v]) => (typeof v === "string" || typeof v === "number") && k !== "hotelId")
    .map(([k, v]) => `${humanize(k).toLowerCase()} ${v}`);
  return parts.join(" · ") || "—";
}
export function countsText(counts: Record<string, number>): string {
  const parts = Object.entries(counts).map(([k, v]) => `${v} ${humanize(k.replace(/([A-Z])/g, " $1")).toLowerCase()}`);
  return parts.join(" · ") || "—";
}
export function duration(r: RunSummary): string {
  if (!r.startedAt) return "Not started";
  if (!r.finishedAt) return "In progress";
  const s = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
