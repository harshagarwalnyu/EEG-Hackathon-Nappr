"use client";
import Link from "next/link";
import type { MatchesResponse } from "@/types/api";
import { MARKET_LABELS } from "@/types/domain";
import { api, fmtDateTime, fmtPct, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, Loading, PageHeader, useAction, useWrite } from "@/components/ui";

export default function MatchesPage() {
  const { canWrite, why } = useWrite();
  const matches = useApi<MatchesResponse>("/api/matches");
  const act = useAction();

  const resolve = (id: string, body: { action: "match" | "keep_separate"; hotelId?: string }) =>
    act.run(id + (body.hotelId ?? "new"), async () => {
      await api(`/api/matches/${id}/resolve`, { method: "POST", body });
      matches.reload();
    });
  const off = !canWrite || act.busy !== null;
  const list = matches.data?.matches;

  return (
    <>
      <PageHeader
        title="Matches"
        sub="Listings that could not be matched to a hotel with confidence. Your decision is stored and reapplied on every later import. Until resolved, they cannot support price comparisons or inventory gaps"
      />
      <ErrorNote error={act.error} />
      {matches.error ? <ErrorNote error={matches.error} onRetry={matches.reload} /> : null}
      {!list && !matches.error ? <Loading /> : null}
      {list && list.length === 0 ? (
        <Empty title="Nothing to review">
          Ambiguous listings from imports and discovery appear here. <Link href="/competitors">Import observations</Link>
        </Empty>
      ) : null}
      <ul className="space-y-4">
        {list?.map((m) => (
          <li key={m.id} className="card" data-testid="match-item" data-match-id={m.id}>
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <div>
                <p className="field-label">Incoming listing · {m.sourceName}</p>
                <p className="text-base font-medium text-ink" data-testid="match-incoming-name">
                  {m.incoming.name}
                </p>
                <p>{m.incoming.address ?? "No address on the listing"}</p>
                <p className="meta mt-1">
                  {m.incoming.platform}
                  {m.incoming.latitude !== null && m.incoming.longitude !== null ? ` · ${m.incoming.latitude.toFixed(4)}, ${m.incoming.longitude.toFixed(4)}` : " · no coordinates"}
                  {` · queued ${fmtDateTime(m.createdAt)}`}
                </p>
                {m.incoming.sourceUrl ? (
                  <p className="mt-1">
                    <a href={m.incoming.sourceUrl} target="_blank" rel="noreferrer noopener">
                      Source page
                    </a>
                  </p>
                ) : null}
                <button type="button" className="btn mt-4" disabled={off} title={why ?? "Creates a separate hotel for this listing"} onClick={() => resolve(m.id, { action: "keep_separate" })} data-testid="match-keep-separate">
                  Keep separate as a new hotel
                </button>
              </div>

              <div>
                <p className="field-label">Possible existing hotels</p>
                {m.candidates.length ? (
                  <ul className="divide-y divide-hairline">
                    {m.candidates.map((c) => (
                      <li key={c.hotelId} className="flex flex-wrap items-start justify-between gap-4 py-3" data-testid="match-candidate">
                        <div className="min-w-0">
                          <Link href={`/hotels/${c.hotelId}`} className="font-medium">
                            {c.hotelName}
                          </Link>
                          <p>{c.address ?? "No address on record"}</p>
                          <p className="text-muted">
                            {MARKET_LABELS[c.market]} · similarity {fmtPct(c.score)} (a heuristic, not a probability)
                          </p>
                          {c.reasons.length ? (
                            <ul className="mt-1 list-disc pl-5 text-muted">
                              {c.reasons.map((r, i) => (
                                <li key={i}>{r}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                        <button type="button" className="btn btn-primary" disabled={off} title={why} onClick={() => resolve(m.id, { action: "match", hotelId: c.hotelId })} data-testid="match-resolve-match">
                          Same hotel
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted">No candidate hotels. Keep it separate to create a new hotel</p>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
