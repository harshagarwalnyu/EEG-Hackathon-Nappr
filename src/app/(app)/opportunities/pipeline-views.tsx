"use client";
// Pipeline board and performance view for Opportunities. Both read /api/pipeline, which is
// computed entirely from this workspace's database; Whop only ever receives a copy.
import Link from "next/link";
import type { FunnelRow, PipelineResponse } from "@/types/api";
import { MARKET_LABELS, PIPELINE_STAGE_LABELS, PIPELINE_STAGES } from "@/types/domain";
import { fmtDateTime, fmtPct, fmtScore, humanize, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, LifecycleList, Loading, ProvenanceBadge, Section, StageSelect } from "@/components/ui";

const FUNNEL = PIPELINE_STAGES.filter((s) => s !== "closed_lost") as Exclude<(typeof PIPELINE_STAGES)[number], "closed_lost">[];
/** A rate with nothing to divide by is unknown, not 0%. */
const rate = (r: number | null) => (r === null ? <span title="Not enough recorded transitions yet">—</span> : fmtPct(r));

export function PipelineView() {
  const p = useApi<PipelineResponse>("/api/pipeline");
  if (p.error && !p.data) return <ErrorNote error={p.error} onRetry={p.reload} />;
  if (!p.data) return <Loading />;
  const { leads } = p.data;
  if (leads.length === 0)
    return (
      <Empty title="No hotels in the partnership pipeline yet">
        Set a stage on a lead in the <Link href="/opportunities">Leads</Link> view or on a hotel page to start tracking it
      </Empty>
    );
  return (
    <div className="grid gap-3 md:grid-cols-3 2xl:grid-cols-6" data-testid="pipeline-board">
      {PIPELINE_STAGES.map((stage) => {
        const inStage = leads.filter((l) => l.stage === stage);
        return (
          <section key={stage} className="card min-w-0 p-3" aria-label={PIPELINE_STAGE_LABELS[stage]} data-testid="pipeline-column" data-stage={stage}>
            <h2 className="section-title mb-2 flex items-center justify-between gap-2">
              <span>{PIPELINE_STAGE_LABELS[stage]}</span>
              <span className="meta" data-testid="pipeline-count">
                {inStage.length}
              </span>
            </h2>
            {inStage.length === 0 ? <p className="text-muted">None</p> : null}
            <ul className="space-y-2">
              {inStage.map((l) => (
                <li key={l.leadId} className="rounded-lg border border-hairline p-2" data-testid="pipeline-card" data-lead-id={l.leadId}>
                  <Link href={`/hotels/${l.hotelId}`} className="font-medium">
                    {l.hotelName}
                  </Link>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-muted">
                    <span>{MARKET_LABELS[l.market]}</span>
                    <ProvenanceBadge p={l.provenance} />
                    <span title="Lead score">{fmtScore(l.score)}</span>
                  </div>
                  <div className="meta mt-1">Since {fmtDateTime(l.stageAt)}</div>
                  <div className="mt-2">
                    <StageSelect leadId={l.leadId} stage={l.stage} leadStatus={l.status} onChange={p.reload} />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function Stat({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="card">
      <div className="field-label">{label}</div>
      <div className="text-2xl text-ink" data-testid={testId}>
        {children}
      </div>
    </div>
  );
}

function FunnelCells({ f }: { f: FunnelRow }) {
  return (
    <>
      <td>{f.inPipeline}</td>
      {FUNNEL.map((s) => (
        <td key={s}>{f.reached[s]}</td>
      ))}
      <td>{f.lost}</td>
      <td>{rate(f.overallRate)}</td>
      <td>{rate(f.winRate)}</td>
    </>
  );
}

export function PerformanceView() {
  const p = useApi<PipelineResponse>("/api/pipeline");
  if (p.error && !p.data) return <ErrorNote error={p.error} onRetry={p.reload} />;
  if (!p.data) return <Loading />;
  const { total, byMarket, outreach, recentEvents } = p.data.performance;
  const { whop } = p.data;
  return (
    <div data-testid="performance-view">
      <p className="note mb-4">
        Counts are recorded stage transitions in this workspace’s database, not estimates. A hotel counts for every stage it reached; a correction resets how far it is counted. With few
        hotels in the pipeline, rates move a lot with each change
      </p>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="In pipeline" testId="perf-in-pipeline">
          {total.inPipeline}
        </Stat>
        <Stat label="Partnerships secured" testId="perf-won">
          {total.won}
        </Stat>
        <Stat label="Closed lost">{total.lost}</Stat>
        <Stat label="Qualified → secured">{rate(total.overallRate)}</Stat>
        <Stat label="Win rate of closed">{rate(total.winRate)}</Stat>
      </div>

      <Section title="Funnel">
        <div className="overflow-x-auto">
          <table className="tbl" data-testid="funnel-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Hotels that reached it</th>
                <th>Conversion from previous stage</th>
              </tr>
            </thead>
            <tbody>
              {FUNNEL.map((s, i) => (
                <tr key={s} data-stage={s}>
                  <td>{PIPELINE_STAGE_LABELS[s]}</td>
                  <td>{total.reached[s]}</td>
                  <td>{i === 0 ? <span className="text-muted">Entry stage</span> : rate(total.stepRates[i - 1].rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="By market">
        {byMarket.length ? (
          <div className="overflow-x-auto">
            <table className="tbl" data-testid="market-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th>In pipeline</th>
                  {FUNNEL.map((s) => (
                    <th key={s}>{PIPELINE_STAGE_LABELS[s]}</th>
                  ))}
                  <th>Closed lost</th>
                  <th>Qualified → secured</th>
                  <th>Win rate</th>
                </tr>
              </thead>
              <tbody>
                {byMarket.map((m) => (
                  <tr key={m.market}>
                    <td>{MARKET_LABELS[m.market]}</td>
                    <FunnelCells f={m} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-muted">No hotels in the pipeline yet</p>
        )}
      </Section>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="min-w-0">
          <Section title="Outreach events">
            <p>
              <span className="text-ink">{outreach.approved}</span> draft approval{outreach.approved === 1 ? "" : "s"} · <span className="text-ink">{outreach.exported}</span> export
              {outreach.exported === 1 ? "" : "s"} of approved drafts
            </p>
            <p className="mt-1 text-muted">Approval and export are recorded separately from pipeline stages. Nothing is sent to hotels by this tool</p>
          </Section>

          <Section title="Whop conversion delivery" aside={<span className={`chip ${whop.enabled ? "chip-ok" : "chip-plain"}`}>{whop.enabled ? "Enabled" : "Disabled"}</span>}>
            <p data-testid="whop-detail">{whop.detail}</p>
            <p className="mt-1">
              <span className="text-ink">{whop.deliveries.delivered}</span> delivered · <span className="text-ink">{whop.deliveries.pending}</span> pending ·{" "}
              <span className="text-ink">{whop.deliveries.failed}</span> failed
            </p>
            <p className="mt-1 text-muted">
              Whop receives an event name, an event id, a time and an opaque lead reference. Hotel names, contacts, outreach text and commercial data are never sent. Metrics on this page do
              not depend on Whop
            </p>
            {whop.recentFailures.length ? (
              <ul className="mt-2 divide-y divide-hairline">
                {whop.recentFailures.map((f) => (
                  <li key={f.eventId} className="py-2">
                    <span className={`chip ${f.status === "failed" ? "chip-err" : "chip-warn"}`}>{f.status === "failed" ? "Failed" : "Retrying"}</span>{" "}
                    {humanize(f.eventType)} · attempt {f.attempts}
                    <div className="meta">
                      {f.error} · {fmtDateTime(f.updatedAt)}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </Section>
        </div>
        <div className="min-w-0">
          <Section title="Recent lifecycle activity">
            {recentEvents.length ? <LifecycleList events={recentEvents} showHotel /> : <p className="text-muted">No partnership activity recorded yet</p>}
          </Section>
        </div>
      </div>
    </div>
  );
}
