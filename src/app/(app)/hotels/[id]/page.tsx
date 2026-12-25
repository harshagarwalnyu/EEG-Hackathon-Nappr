"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import type { DraftItem, HotelDetailResponse } from "@/types/api";
import { MARKET_LABELS, SCORE_WEIGHTS, type ComparisonSide, type ComponentScore, type FeeBasis } from "@/types/domain";
import { api, fmtDateTime, fmtMoney, fmtPct, fmtScore, fmtServiceDate, humanize, JOB_LABELS, useApi } from "@/lib/client/api";
import {
  AlertList,
  Empty,
  ErrorNote,
  LeadStatusActions,
  LeadStatusChip,
  LifecycleList,
  Loading,
  ProvenanceBadge,
  RunProgress,
  RunStatusChip,
  Section,
  StageSelect,
  startRun,
  TimeBlock,
  useAction,
  useMe,
  useWrite,
  VerificationChip,
} from "@/components/ui";

const FEE: Record<FeeBasis, string> = { all_in: "all-in", pre_tax: "pre-tax", unknown: "fee basis unknown" };
const COMPONENTS = [
  { key: "dayUse", label: "Day-use receptiveness", weight: SCORE_WEIGHTS.dayUse },
  { key: "location", label: "Location and demand proxy", weight: SCORE_WEIGHTS.location },
  { key: "access", label: "Decision-maker access", weight: SCORE_WEIGHTS.access },
] as const;
const INVENTORY_TYPES = new Set(["new_inventory_candidate", "aggregator_to_direct_candidate"]);
const NOT_FOUND = <span className="text-muted">Not found</span>;

export default function HotelPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const me = useMe();
  const { canWrite, why } = useWrite();
  const detail = useApi<HotelDetailResponse>(`/api/hotels/${id}`);
  const [runId, setRunId] = useState<string | null>(null);
  const act = useAction();
  const cap = me?.capabilities.research;

  if (detail.error && !detail.data)
    return (
      <>
        <ErrorNote error={detail.error} onRetry={detail.reload} />
        <p className="mt-4">
          <Link href="/opportunities">Back to opportunities</Link>
        </p>
      </>
    );
  if (!detail.data) return <Loading />;

  const { hotel, lead, opportunities, listings, observations, comparisons, evidence, contacts, draft, alerts, runs, lifecycle, pendingMatches, inventoryCaveat } = detail.data;
  const evIndex = new Map(evidence.map((e, i) => [e.id, i + 1]));
  const refs = (ids: string[]) => {
    const known = ids.filter((x) => evIndex.has(x));
    if (!known.length) return null;
    return (
      <span className="meta">
        {known.map((x) => (
          <a key={x} href={`#ev-${x}`} className="mr-1" aria-label={`Evidence ${evIndex.get(x)}`}>
            [{evIndex.get(x)}]
          </a>
        ))}
      </span>
    );
  };

  const researchBlocked = !canWrite ? why : cap?.status === "not configured" ? cap.detail : undefined;
  const research = () => act.run("research", async () => setRunId(await startRun("/api/runs/research", { hotelId: hotel.id })));
  const generate = () =>
    act.run("draft", async () => {
      const d = await api<DraftItem>("/api/outreach/generate", { method: "POST", body: { leadId: lead!.id } });
      router.push(`/outreach?draft=${d.id}`);
    });
  const unmatch = (listingId: string) =>
    act.run("unmatch" + listingId, async () => {
      await api(`/api/listings/${listingId}/unmatch`, { method: "POST" });
      detail.reload();
    });

  const side = (s: ComparisonSide | null) =>
    s ? (
      <>
        <span className="text-ink">{fmtMoney(s.priceCents)}</span>{" "}
        <span className="text-muted">
          {FEE[s.feeBasis]} · {s.availability}
        </span>
        <div className="meta">{s.sourceCode}</div>
      </>
    ) : (
      <span className="text-muted">Not observed</span>
    );

  return (
    <>
      <header className="mb-4">
        <p className="mb-2 text-[13px]">
          <Link href="/opportunities">Opportunities</Link> <span className="text-muted">/ {MARKET_LABELS[hotel.market]}</span>
        </p>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="page-title" data-testid="hotel-name">
              {hotel.name}
            </h1>
            <p className="mt-1">{hotel.address ?? "Address not found"}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <ProvenanceBadge p={hotel.provenance} />
              <span className="chip">{MARKET_LABELS[hotel.market]}</span>
              <span className={`chip ${hotel.qualityState === "ok" ? "chip-ok" : hotel.qualityState === "excluded" ? "chip-err" : "chip-warn"}`} title={hotel.qualityReason ?? undefined}>
                {hotel.qualityState === "ok" ? "Quality screen passed" : hotel.qualityState === "excluded" ? "Excluded by quality screen" : "Quality needs review"}
              </span>
              {lead ? <LeadStatusChip status={lead.status} /> : null}
              {pendingMatches > 0 ? (
                <Link href="/matches" className="chip chip-warn">
                  {pendingMatches} match{pendingMatches === 1 ? "" : "es"} pending review
                </Link>
              ) : null}
            </div>
            <p className="mt-2 text-muted">
              Hotel class {hotel.propertyClass !== null ? `${hotel.propertyClass} stars` : "not found"} · Guest rating{" "}
              {hotel.guestRating !== null ? `${hotel.guestRating}${hotel.guestRatingScale ? ` of ${hotel.guestRatingScale}` : " (scale unknown)"}` : "not found"}
              {hotel.brand ? ` · Brand ${hotel.brand}` : ""}
              {hotel.qualityReason ? ` · ${hotel.qualityReason}` : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-primary" onClick={research} disabled={Boolean(researchBlocked) || act.busy !== null} title={researchBlocked} data-testid="research-button">
              {hotel.research ? "Research again" : "Research hotel and contacts"}
            </button>
            {draft ? (
              <Link className="btn" href={`/outreach?draft=${draft.id}`} data-testid="open-draft">
                Open draft · {humanize(draft.status)} rev {draft.revision}
              </Link>
            ) : (
              <button type="button" className="btn" onClick={generate} disabled={!canWrite || !lead || act.busy !== null} title={why ?? (!lead ? "This hotel has no lead yet" : undefined)} data-testid="generate-draft">
                {act.busy === "draft" ? "Generating draft" : "Generate outreach draft"}
              </button>
            )}
            {lead ? <LeadStatusActions leadId={lead.id} status={lead.status} onChange={detail.reload} /> : null}
          </div>
        </div>
        {researchBlocked && canWrite ? <p className="mt-2 text-muted">Research unavailable: {researchBlocked}</p> : null}
        <ErrorNote error={act.error} />
        {runId ? <RunProgress runId={runId} onDone={detail.reload} /> : null}
      </header>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <Section title="Lead score">
            {lead ? (
              <div data-testid="score-breakdown">
                <div className="mb-4 flex flex-wrap items-end gap-4">
                  <span className="text-[32px] font-medium leading-none text-ink" data-testid="lead-score">
                    {fmtScore(lead.score)}
                  </span>
                  <div className="max-w-xl text-muted">
                    <p>
                      {lead.score === null
                        ? "Unscored: no component has evidence yet"
                        : lead.coverage < 0.999
                          ? `Partial: ${fmtPct(lead.coverage)} of the score weight is backed by evidence. Unknown components are left out, not counted as zero`
                          : "All three components are backed by evidence"}
                    </p>
                    <p>A prioritization heuristic, not a conversion probability</p>
                  </div>
                </div>
                <ul className="divide-y divide-hairline">
                  {COMPONENTS.map((c) => {
                    const comp: ComponentScore | undefined = lead.components?.[c.key];
                    const known = comp && comp.score !== null;
                    return (
                      <li key={c.key} className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 py-3 sm:grid-cols-[14rem_6rem_1fr]">
                        <div>
                          <span className="font-medium text-ink">{c.label}</span>
                          <span className="meta ml-2">weight {fmtPct(c.weight)}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          {known ? (
                            <>
                              <span className="w-8 text-right text-ink">{comp.score}</span>
                              <span className="scorebar w-12" aria-hidden="true">
                                <i style={{ width: `${comp.score}%` }} />
                              </span>
                            </>
                          ) : (
                            <span className="chip chip-warn">Unknown</span>
                          )}
                        </div>
                        <p className="col-span-2 sm:col-span-1">
                          {comp?.reason ?? "No evidence collected yet"} {comp ? refs(comp.evidenceIds) : null}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <Empty title="No lead for this hotel">A lead is created when a source observation is matched to this hotel</Empty>
            )}
          </Section>

          <Section title="Opportunities">
            {opportunities.length ? (
              <ul className="divide-y divide-hairline">
                {opportunities.map((o) => (
                  <li key={o.id} className="py-3" data-testid="opportunity-item" data-type={o.type}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">{o.label}</span>
                      <ProvenanceBadge p={o.provenance} />
                      {o.status !== "open" ? <span className="chip chip-plain">{humanize(o.status)}</span> : null}
                      <span className="meta ml-auto">
                        first {fmtDateTime(o.firstObservedAt)} · last {fmtDateTime(o.lastObservedAt)}
                      </span>
                    </div>
                    {typeof o.details.summary === "string" ? <p className="mt-1">{o.details.summary}</p> : null}
                    {typeof o.details.caveat === "string" ? <p className="mt-1 text-muted">Caveat: {o.details.caveat}</p> : null}
                    {INVENTORY_TYPES.has(o.type) ? (
                      <p className="note note-warn mt-2" data-testid="inventory-caveat">
                        {inventoryCaveat}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty title="No opportunities detected">Opportunities are derived from listings and comparable observations. Import or refresh a source to add evidence</Empty>
            )}
          </Section>

          <Section title="Comparable rates and time blocks" aside={<span className="meta">New York time · USD</span>}>
            <p className="mb-2 text-muted">Prices are compared only for the same date, room category, time block and fee basis. Anything else is shown as not comparable with the reason</p>
            {comparisons.length ? (
              <div className="overflow-x-auto">
                <table className="tbl" data-testid="comparison-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Room</th>
                      <th>Time block</th>
                      <th>Supplied inventory</th>
                      <th>Other platform</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparisons.map((c, i) => (
                      <tr key={i}>
                        <td className="whitespace-nowrap">{fmtServiceDate(c.serviceDate)}</td>
                        <td>{c.roomCategory ?? "Unknown room"}</td>
                        <td>
                          <TimeBlock checkInUtc={c.checkInUtc} checkOutUtc={c.checkOutUtc} />
                        </td>
                        <td>{side(c.a)}</td>
                        <td>{side(c.b)}</td>
                        <td className="min-w-56">
                          {c.comparable && c.diffCents !== null ? (
                            <span className="text-ink">
                              {c.diffCents === 0 ? "Same price" : `Supplied is ${fmtMoney(Math.abs(c.diffCents))} ${c.diffCents > 0 ? "higher" : "lower"}`}
                            </span>
                          ) : (
                            <span className="text-muted">Not comparable{c.reason ? `: ${c.reason}` : ""}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No overlapping observations to compare">A comparison needs this hotel observed on the supplied inventory and on another platform. A missing row is not proof of unavailability</Empty>
            )}
          </Section>

          <Section title="Latest observed offers">
            {observations.length ? (
              <div className="overflow-x-auto">
                <table className="tbl">
                  <thead>
                    <tr>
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
                    {observations.map((o) => (
                      <tr key={o.id}>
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
                          <div className="text-muted">{FEE[o.feeBasis]}</div>
                        </td>
                        <td>{humanize(o.availability)}</td>
                        <td className="whitespace-nowrap text-muted">{fmtDateTime(o.observedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No offers observed">Listings without offers still count as platform presence</Empty>
            )}
          </Section>

          <Section title="Evidence">
            {hotel.research ? (
              <div className="mb-4">
                <p className="text-muted">
                  Researched {fmtDateTime(hotel.research.researchedAt)} · <Link href={`/runs/${hotel.research.runId}`}>run</Link>
                </p>
                {hotel.research.facts.length ? (
                  <ul className="mt-2 list-disc space-y-1 pl-5">
                    {hotel.research.facts.map((f, i) => (
                      <li key={i}>
                        {f.text} {refs(f.evidenceIds)}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {hotel.research.limitations.length ? <p className="mt-2 text-muted">Limitations: {hotel.research.limitations.join("; ")}</p> : null}
              </div>
            ) : null}
            {evidence.length ? (
              <ol className="divide-y divide-hairline" data-testid="evidence-list">
                {evidence.map((e, i) => (
                  <li key={e.id} id={`ev-${e.id}`} className="scroll-mt-4 py-3 target:bg-accent-tint" data-testid="evidence-item">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="meta">[{i + 1}]</span>
                      {e.url ? (
                        <a href={e.url} target="_blank" rel="noreferrer noopener" className="font-medium" data-testid="evidence-link">
                          {e.title ?? e.url}
                        </a>
                      ) : (
                        <span className="font-medium text-ink">{e.title ?? "No public link (private or fixture evidence)"}</span>
                      )}
                      <VerificationChip v={e.verificationState} />
                      <ProvenanceBadge p={e.provenance} />
                    </div>
                    <p className="mt-1">{e.excerpt}</p>
                    <p className="meta mt-1">
                      observed {fmtDateTime(e.observedAt)}
                      {e.sourceCode ? ` · ${e.sourceCode}` : ""}
                      {e.url ? ` · ${e.url}` : ""}
                    </p>
                  </li>
                ))}
              </ol>
            ) : (
              <Empty title="No evidence collected">Run research to retrieve public sources for this hotel</Empty>
            )}
          </Section>
        </div>

        <div className="min-w-0">
          <Section title="Decision-makers and contact routes">
            {contacts.length ? (
              <ul className="divide-y divide-hairline" data-testid="contact-list">
                {contacts.map((c) => (
                  <li key={c.id} className="py-3" data-testid="contact-item">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">{c.name ?? "No named person"}</span>
                      <VerificationChip v={c.verificationState} />
                      <ProvenanceBadge p={c.provenance} />
                      {c.origin === "manual" ? <span className="chip chip-plain">Entered manually</span> : null}
                    </div>
                    <dl className="mt-2 grid grid-cols-[6rem_1fr] gap-x-2 gap-y-1">
                      <dt className="text-muted">Title</dt>
                      <dd>{c.title ?? NOT_FOUND}</dd>
                      <dt className="text-muted">Email</dt>
                      <dd className="break-all">{c.email ?? NOT_FOUND}</dd>
                      <dt className="text-muted">LinkedIn</dt>
                      <dd className="break-all">
                        {c.linkedinUrl ? (
                          <a href={c.linkedinUrl} target="_blank" rel="noreferrer noopener">
                            {c.linkedinUrl}
                          </a>
                        ) : (
                          NOT_FOUND
                        )}
                      </dd>
                      <dt className="text-muted">Contact route</dt>
                      <dd className="break-all">
                        {c.contactRouteUrl ? (
                          <a href={c.contactRouteUrl} target="_blank" rel="noreferrer noopener">
                            {c.contactRouteUrl}
                          </a>
                        ) : (
                          NOT_FOUND
                        )}
                      </dd>
                    </dl>
                    <p className="meta mt-1">
                      checked {fmtDateTime(c.checkedAt)} {refs(c.evidenceIds)}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty title="No contact found yet">Run research, or add a contact you sourced yourself. Contacts are never guessed</Empty>
            )}
            <ManualContactForm hotelId={hotel.id} onSaved={detail.reload} />
          </Section>

          <Section title="Platform presence">
            {listings.length ? (
              <ul className="divide-y divide-hairline">
                {listings.map((l) => (
                  <li key={l.id} className="py-3" data-testid="listing-item">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">{l.sourceName}</span>
                      <ProvenanceBadge p={l.provenance} />
                      {l.productType === "day_room" ? <span className="chip">Day room</span> : null}
                    </div>
                    <p className="mt-1">
                      Listed as {l.observedName}
                      {l.observedAddress ? `, ${l.observedAddress}` : ""}
                    </p>
                    <p className="meta mt-1">
                      {l.platform} · first {fmtDateTime(l.firstObservedAt)} · last {fmtDateTime(l.lastObservedAt)}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {l.sourceUrl ? (
                        <a href={l.sourceUrl} target="_blank" rel="noreferrer noopener">
                          Source page
                        </a>
                      ) : null}
                      <button type="button" className="btn" disabled={!canWrite || act.busy !== null} title={why ?? "Send this listing back to match review"} onClick={() => unmatch(l.id)} data-testid="unmatch-listing">
                        Not this hotel
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty title="No platform listings observed" />
            )}
          </Section>

          <Section
            title="Partnership activity"
            aside={lead ? <StageSelect leadId={lead.id} stage={lead.pipelineStage} leadStatus={lead.status} onChange={detail.reload} /> : undefined}
          >
            {lifecycle.length ? <LifecycleList events={lifecycle} /> : <p className="text-muted">No partnership activity recorded for this hotel</p>}
          </Section>

          <Section title="Market changes">
            {alerts.length ? <AlertList alerts={alerts} onChange={detail.reload} showHotel={false} /> : <p className="text-muted">No changes detected for this hotel</p>}
          </Section>

          <Section title="Research runs">
            {runs.length ? (
              <ul className="divide-y divide-hairline">
                {runs.map((r) => (
                  <li key={r.id} className="flex h-10 items-center justify-between gap-2">
                    <Link href={`/runs/${r.id}`}>
                      {JOB_LABELS[r.jobType] ?? r.jobType} · {fmtDateTime(r.createdAt)}
                    </Link>
                    <RunStatusChip status={r.status} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted">No research has been run for this hotel</p>
            )}
          </Section>
        </div>
      </div>
    </>
  );
}

function ManualContactForm({ hotelId, onSaved }: { hotelId: string; onSaved: () => void }) {
  const { canWrite, why } = useWrite();
  const empty = { name: "", title: "", email: "", linkedinUrl: "", contactRouteUrl: "" };
  const [f, setF] = useState(empty);
  const act = useAction();
  const filled = Object.fromEntries(Object.entries(f).filter(([, v]) => v.trim() !== "").map(([k, v]) => [k, v.trim()]));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run("contact", async () => {
      await api(`/api/hotels/${hotelId}/contacts`, { method: "POST", body: filled });
      setF(empty);
      onSaved();
    });
  };
  const field = (key: keyof typeof empty, label: string, type = "text") => (
    <div>
      <label className="field-label" htmlFor={`c-${key}`}>
        {label}
      </label>
      <input id={`c-${key}`} type={type} className="input w-full" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} data-testid={`contact-${key}`} />
    </div>
  );
  return (
    <details className="mt-2 border-t border-hairline pt-2">
      <summary className="cursor-pointer font-medium text-ink">Add a contact you sourced</summary>
      <form onSubmit={submit} className="mt-2 space-y-2">
        <p className="text-muted">Human-entered contacts are kept as entered and never overwritten by research</p>
        {field("name", "Name")}
        {field("title", "Title")}
        {field("email", "Business email", "email")}
        {field("linkedinUrl", "LinkedIn URL", "url")}
        {field("contactRouteUrl", "Business contact page URL", "url")}
        <ErrorNote error={act.error} />
        <button type="submit" className="btn" disabled={!canWrite || act.busy !== null || Object.keys(filled).length === 0} title={why ?? (Object.keys(filled).length === 0 ? "Fill at least one field" : undefined)} data-testid="contact-save">
          Save contact
        </button>
      </form>
    </details>
  );
}
