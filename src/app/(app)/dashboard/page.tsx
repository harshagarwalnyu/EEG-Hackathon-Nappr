"use client";
import Link from "next/link";
import { useState } from "react";
import type { DashboardResponse } from "@/types/api";
import { MARKET_LABELS, OPPORTUNITY_TYPES, PRIORITY_MARKETS, type Market } from "@/types/domain";
import { fmtDateTime, humanize, JOB_LABELS, OPPORTUNITY_LABELS, useApi } from "@/lib/client/api";
import { AlertList, Empty, ErrorNote, Loading, PageHeader, ProvenanceBadge, RunProgress, RunStatusChip, Section, startRun, useAction, useMe, useWrite } from "@/components/ui";

function Stat({ label, value, href, testid }: { label: string; value: number; href: string; testid?: string }) {
  return (
    <Link href={href} className="card block hover:no-underline" data-testid={testid}>
      <span className="block text-[13px] text-muted">{label}</span>
      <span className="mt-2 block text-[28px] font-medium leading-none text-ink">{value}</span>
    </Link>
  );
}

export default function DashboardPage() {
  const me = useMe();
  const { canWrite, why } = useWrite();
  const dash = useApi<DashboardResponse>("/api/dashboard");
  const [market, setMarket] = useState<Market>("midtown");
  const [query, setQuery] = useState("");
  const [runId, setRunId] = useState<string | null>(null);
  const act = useAction();
  const cap = me?.capabilities.research;
  const blocked = !canWrite ? why : cap?.status === "not configured" ? cap.detail : undefined;

  const discover = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run("discover", async () => {
      setRunId(await startRun("/api/runs/discover", { market, ...(query.trim() ? { query: query.trim() } : {}) }));
    });
  };

  const d = dash.data;
  return (
    <>
      <PageHeader title="Dashboard" sub="Direct hotel partnership pipeline for NYC. Every count below is derived from stored records and links to them" />

      <Section title="Discover hotels in a market" aside={cap ? <span className="meta" title={cap.detail}>provider {cap.status}</span> : null}>
        <form onSubmit={discover} className="flex flex-wrap items-end gap-2">
          <div>
            <label className="field-label" htmlFor="market">
              Market
            </label>
            <select id="market" className="input" value={market} onChange={(e) => setMarket(e.target.value as Market)} data-testid="discover-market">
              {PRIORITY_MARKETS.map((m) => (
                <option key={m} value={m}>
                  {MARKET_LABELS[m]}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-48 flex-1">
            <label className="field-label" htmlFor="query">
              Focus (optional)
            </label>
            <input id="query" className="input w-full" maxLength={200} placeholder="boutique hotels with day rooms" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="discover-query" />
          </div>
          <button type="submit" className="btn btn-primary" disabled={Boolean(blocked) || act.busy !== null} title={blocked} data-testid="discover-button">
            {act.busy ? "Starting" : "Run discovery"}
          </button>
        </form>
        {blocked ? <p className="mt-2 text-muted">Discovery unavailable: {blocked}</p> : null}
        {cap?.status === "fixture" ? <p className="mt-2 text-muted">Fixture provider: results are synthetic and labeled, not live web research</p> : null}
        <ErrorNote error={act.error} />
        {runId ? <RunProgress runId={runId} onDone={dash.reload} /> : null}
      </Section>

      {dash.error ? <ErrorNote error={dash.error} onRetry={dash.reload} /> : null}
      {!d && !dash.error ? <Loading /> : null}
      {d ? (
        <>
          <div className="mb-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Stat label="Leads" value={d.counts.leads} href="/opportunities" testid="stat-leads" />
            <Stat label="Open opportunities" value={d.counts.opportunitiesOpen} href="/opportunities" />
            <Stat label="New alerts" value={d.counts.alertsNew} href="#alerts" />
            <Stat label="Matches to review" value={d.counts.pendingMatches} href="/matches" />
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="min-w-0 lg:col-span-2">
              <Section id="alerts" title="Market changes to act on">
                {d.alerts.length ? (
                  <AlertList alerts={d.alerts} onChange={dash.reload} />
                ) : (
                  <Empty title="No market changes yet">
                    Alerts appear after a second collection of the same source. <Link href="/competitors">Import or refresh competitor observations</Link>
                  </Empty>
                )}
              </Section>

              <Section title="Recent opportunities" aside={<Link href="/opportunities">All leads</Link>}>
                {d.recentOpportunities.length ? (
                  <ul className="divide-y divide-hairline">
                    {d.recentOpportunities.map((o) => (
                      <li key={o.id} className="flex flex-wrap items-center gap-2 py-2">
                        <Link href={`/hotels/${o.hotelId}`} className="font-medium">
                          {o.hotelName}
                        </Link>
                        <span className="chip">{o.label}</span>
                        <ProvenanceBadge p={o.provenance} />
                        <span className="text-muted">{MARKET_LABELS[o.market]}</span>
                        <span className="meta ml-auto">{fmtDateTime(o.lastObservedAt)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty title="No opportunities yet">
                    Run discovery above, or <Link href="/competitors">import competitor observations</Link>
                  </Empty>
                )}
              </Section>
            </div>

            <div className="min-w-0">
              <Section title="Pipeline">
                <dl className="divide-y divide-hairline">
                  {(["new", "researching", "ready", "contacted", "dismissed"] as const).map((s) => (
                    <div key={s} className="flex h-8 items-center justify-between">
                      <dt>
                        <Link href={`/opportunities?status=${s}`}>{humanize(s)}</Link>
                      </dt>
                      <dd className="text-ink">{d.counts.leadsByStatus[s] ?? 0}</dd>
                    </div>
                  ))}
                </dl>
              </Section>
              <Section title="Opportunities by type">
                <dl className="divide-y divide-hairline">
                  {OPPORTUNITY_TYPES.map((t) => (
                    <div key={t} className="flex min-h-8 items-center justify-between gap-2 py-1">
                      <dt>
                        <Link href={`/opportunities?type=${t}`}>{OPPORTUNITY_LABELS[t]}</Link>
                      </dt>
                      <dd className="text-ink">{d.counts.opportunitiesByType[t] ?? 0}</dd>
                    </div>
                  ))}
                </dl>
              </Section>
              <Section title="Contacts and outreach">
                <dl className="divide-y divide-hairline">
                  {[
                    ["Named decision-makers", d.counts.contactsNamed, "/opportunities?contact=named_contact"],
                    ["Business contact routes", d.counts.contactRoutes, "/opportunities?contact=business_route"],
                    ["Drafts awaiting approval", d.counts.draftsAwaitingApproval, "/outreach"],
                    ["Approved drafts", d.counts.draftsApproved, "/outreach"],
                    ["Hotels tracked", d.counts.hotels, "/opportunities"],
                  ].map(([label, value, href]) => (
                    <div key={label} className="flex h-8 items-center justify-between">
                      <dt>
                        <Link href={href as string}>{label}</Link>
                      </dt>
                      <dd className="text-ink">{value}</dd>
                    </div>
                  ))}
                </dl>
              </Section>
            </div>
          </div>

          <Section
            title="Source coverage"
            aside={
              <span className="text-muted">
                Last successful collection {fmtDateTime(d.lastSuccessfulCollectionAt)}
                {d.lastRun ? (
                  <>
                    {" · last run "}
                    <Link href={`/runs/${d.lastRun.id}`}>{JOB_LABELS[d.lastRun.jobType] ?? d.lastRun.jobType}</Link> <RunStatusChip status={d.lastRun.status} />
                  </>
                ) : null}
              </span>
            }
          >
            <p className="mb-2 text-muted">A source with no observations has not been collected. It is not evidence that a hotel is absent or unavailable</p>
            <div className="overflow-x-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Data</th>
                    <th>Collection</th>
                    <th className="num">Listings</th>
                    <th>Last observed</th>
                    <th>Coverage notes</th>
                  </tr>
                </thead>
                <tbody>
                  {d.sources.map((s) => (
                    <tr key={s.code}>
                      <td>
                        <Link href={`/competitors?source=${s.code}`}>{s.name}</Link>
                      </td>
                      <td>
                        <ProvenanceBadge p={s.provenance} />
                      </td>
                      <td>{humanize(s.permissionState)}</td>
                      <td className="num text-ink">{s.listingCount}</td>
                      <td>{s.lastObservedAt ? fmtDateTime(s.lastObservedAt) : "Never collected"}</td>
                      <td className="max-w-md text-muted">{s.coverageNotes ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        </>
      ) : null}
    </>
  );
}
