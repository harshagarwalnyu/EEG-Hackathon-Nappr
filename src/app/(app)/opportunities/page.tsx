"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { LeadsResponse } from "@/types/api";
import { LEAD_STATUSES, MARKET_LABELS, MARKETS, OPPORTUNITY_TYPES } from "@/types/domain";
import { fmtDateTime, humanize, OPPORTUNITY_LABELS, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, LeadStatusActions, LeadStatusChip, Loading, PageHeader, ProvenanceBadge, ScoreCell, StageSelect } from "@/components/ui";
import { PerformanceView, PipelineView } from "./pipeline-views";

const FILTER_KEYS = ["market", "type", "status", "minScore", "minCoverage", "contact", "sort", "page"] as const;
const CONTACT_LABELS = { named_contact: "Named contact", business_route: "Business route", none: "No contact" } as const;

const VIEWS = [
  { key: "leads", label: "Leads" },
  { key: "pipeline", label: "Pipeline" },
  { key: "performance", label: "Performance" },
] as const;

export default function OpportunitiesPage() {
  const view = useSearchParams().get("view") ?? "leads";
  return (
    <>
      <PageHeader title="Opportunities" sub="One lead per hotel. Scores are a prioritization heuristic built from evidence, not a conversion probability" />
      <nav aria-label="Opportunity views" className="mb-4 flex gap-1 border-b border-hairline">
        {VIEWS.map((v) => (
          <Link
            key={v.key}
            href={v.key === "leads" ? "/opportunities" : `/opportunities?view=${v.key}`}
            aria-current={view === v.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 font-medium hover:no-underline ${view === v.key ? "border-accent text-ink" : "border-transparent text-muted"}`}
            data-testid={`view-${v.key}`}
          >
            {v.label}
          </Link>
        ))}
      </nav>
      {view === "pipeline" ? <PipelineView /> : view === "performance" ? <PerformanceView /> : <LeadsView />}
    </>
  );
}

function LeadsView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const apiQuery = new URLSearchParams();
  for (const k of FILTER_KEYS) {
    const v = params.get(k);
    if (v) apiQuery.set(k, v);
  }
  const leads = useApi<LeadsResponse>(`/api/leads?${apiQuery.toString()}`);

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    router.replace(`${pathname}?${next.toString()}`);
  };
  const sel = (key: string) => ({ value: params.get(key) ?? "", onChange: (e: React.ChangeEvent<HTMLSelectElement>) => setFilter(key, e.target.value) });
  const hasFilters = FILTER_KEYS.some((k) => k !== "sort" && k !== "page" && params.get(k));

  const d = leads.data;
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;

  return (
    <>
      <div className="card mb-4 flex flex-wrap items-end gap-2" role="search" aria-label="Lead filters">
        <div>
          <label className="field-label" htmlFor="f-market">
            Market
          </label>
          <select id="f-market" className="input" {...sel("market")} data-testid="filter-market">
            <option value="">All markets</option>
            {MARKETS.map((m) => (
              <option key={m} value={m}>
                {MARKET_LABELS[m]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-type">
            Opportunity type
          </label>
          <select id="f-type" className="input" {...sel("type")} data-testid="filter-type">
            <option value="">All types</option>
            {OPPORTUNITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {OPPORTUNITY_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-status">
            Status
          </label>
          <select id="f-status" className="input" {...sel("status")} data-testid="filter-status">
            <option value="">All statuses</option>
            {LEAD_STATUSES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-score">
            Minimum score
          </label>
          <select id="f-score" className="input" {...sel("minScore")}>
            <option value="">Any</option>
            {[50, 60, 70, 80, 90].map((n) => (
              <option key={n} value={n}>
                {n}+
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-cov">
            Evidence coverage
          </label>
          <select id="f-cov" className="input" {...sel("minCoverage")}>
            <option value="">Any</option>
            <option value="0.75">75%+</option>
            <option value="1">Full</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-contact">
            Contact
          </label>
          <select id="f-contact" className="input" {...sel("contact")} data-testid="filter-contact">
            <option value="">Any</option>
            {Object.entries(CONTACT_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="f-sort">
            Sort
          </label>
          <select id="f-sort" className="input" value={params.get("sort") ?? "score"} onChange={(e) => setFilter("sort", e.target.value === "score" ? "" : e.target.value)}>
            <option value="score">Score</option>
            <option value="updated">Recently updated</option>
            <option value="name">Hotel name</option>
          </select>
        </div>
        {hasFilters ? (
          <button type="button" className="btn" onClick={() => router.replace(pathname)}>
            Clear filters
          </button>
        ) : null}
      </div>

      {leads.error ? <ErrorNote error={leads.error} onRetry={leads.reload} /> : null}
      {leads.loading && !d ? <Loading /> : null}
      {d && d.leads.length === 0 ? (
        hasFilters ? (
          <Empty title="No leads match these filters">
            <button type="button" className="btn mt-2" onClick={() => router.replace(pathname)}>
              Clear filters
            </button>
          </Empty>
        ) : (
          <Empty title="No leads yet">
            <Link href="/dashboard">Run discovery</Link> for a market, or <Link href="/competitors">import competitor observations</Link>
          </Empty>
        )
      ) : null}
      {d && d.leads.length > 0 ? (
        <div className="card overflow-x-auto p-0">
          <table className="tbl">
            <thead>
              <tr>
                <th>Hotel</th>
                <th>Score</th>
                <th>Opportunities</th>
                <th>Observed on</th>
                <th>Contact</th>
                <th>Draft</th>
                <th>Status</th>
                <th>Pipeline</th>
                <th>Updated</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {d.leads.map((l) => (
                <tr key={l.id} data-testid="lead-row" data-lead-id={l.id} data-hotel-id={l.hotelId}>
                  <td className="min-w-56">
                    <Link href={`/hotels/${l.hotelId}`} className="font-medium" data-testid="lead-link">
                      {l.hotelName}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-muted">
                      <span>{MARKET_LABELS[l.market]}</span>
                      <ProvenanceBadge p={l.provenance} />
                      {l.qualityState !== "ok" ? (
                        <span className={`chip ${l.qualityState === "excluded" ? "chip-err" : "chip-warn"}`} title={l.qualityReason ?? undefined}>
                          {l.qualityState === "excluded" ? "Excluded by quality screen" : "Quality needs review"}
                        </span>
                      ) : null}
                      {l.pendingMatch ? (
                        <Link href="/matches" className="chip chip-warn">
                          Match pending
                        </Link>
                      ) : null}
                    </div>
                    {l.address ? <div className="text-muted">{l.address}</div> : null}
                  </td>
                  <td>
                    <ScoreCell score={l.score} coverage={l.coverage} />
                  </td>
                  <td>
                    <div className="flex max-w-72 flex-wrap gap-1">
                      {l.opportunityTypes.length ? l.opportunityTypes.map((t) => <span key={t} className="chip">{OPPORTUNITY_LABELS[t]}</span>) : <span className="text-muted">None open</span>}
                    </div>
                  </td>
                  <td className="meta">{l.sources.length ? l.sources.join(", ") : "—"}</td>
                  <td>
                    <span className={`chip ${l.contactState === "named_contact" ? "chip-ok" : l.contactState === "business_route" ? "chip-warn" : "chip-plain"}`}>{CONTACT_LABELS[l.contactState]}</span>
                  </td>
                  <td>{l.draftStatus ? <Link href="/outreach">{humanize(l.draftStatus)}</Link> : <span className="text-muted">None</span>}</td>
                  <td>
                    <LeadStatusChip status={l.status} />
                  </td>
                  <td>
                    <StageSelect leadId={l.id} stage={l.pipelineStage} leadStatus={l.status} onChange={leads.reload} />
                  </td>
                  <td className="whitespace-nowrap text-muted">{fmtDateTime(l.updatedAt)}</td>
                  <td>
                    <LeadStatusActions leadId={l.id} status={l.status} onChange={leads.reload} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex h-12 items-center justify-between border-t border-hairline px-4 text-muted">
            <span data-testid="lead-total">
              {d.total} {d.total === 1 ? "lead" : "leads"} · page {d.page} of {pages}
            </span>
            <span className="flex gap-2">
              <button type="button" className="btn" disabled={d.page <= 1} onClick={() => setFilter("page", String(d.page - 1))}>
                Previous
              </button>
              <button type="button" className="btn" disabled={d.page >= pages} onClick={() => setFilter("page", String(d.page + 1))}>
                Next
              </button>
            </span>
          </div>
        </div>
      ) : null}
    </>
  );
}
