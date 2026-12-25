"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import type { DraftItem, DraftsResponse } from "@/types/api";
import { api, apiDownload, ApiError, fmtDateTime, useApi } from "@/lib/client/api";
import { Empty, ErrorNote, Loading, PageHeader, ProvenanceBadge, useAction, useWrite } from "@/components/ui";

/** Status line for a draft. Approval always refers to one saved revision. */
function draftState(d: DraftItem): { label: string; tone: string } {
  if (d.status === "approved") return { label: `Approved rev ${d.approvedRevision ?? d.revision}`, tone: "chip-ok" };
  if (d.status === "rejected") return { label: `Rejected rev ${d.revision}`, tone: "chip-err" };
  if (d.approvedAt || d.approvedRevision !== null || d.lastExportedAt) return { label: "Edited since approval — needs re-approval", tone: "chip-warn" };
  return { label: `Draft rev ${d.revision}, not approved`, tone: "" };
}

export default function OutreachPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { canWrite, why } = useWrite();
  const drafts = useApi<DraftsResponse>("/api/outreach");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const act = useAction();

  const list = drafts.data?.drafts ?? [];
  const selected = list.find((d) => d.id === params.get("draft")) ?? list[0] ?? null;
  const exportable = list.filter((d) => d.status === "approved" && picked.has(d.id)).map((d) => d.id);
  const approvedCount = list.filter((d) => d.status === "approved").length;

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const exportCsv = () =>
    act.run("export", async () => {
      await apiDownload("/api/outreach/export", { draftIds: exportable }, "nappr-approved-outreach.csv");
      drafts.reload();
    });

  return (
    <>
      <PageHeader title="Outreach" sub="Review, edit and approve drafts, then export approved rows as CSV. Nothing is ever sent from this tool">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canWrite || exportable.length === 0 || act.busy !== null}
          title={why ?? (exportable.length === 0 ? "Select at least one approved draft" : undefined)}
          onClick={exportCsv}
          data-testid="export-approved"
        >
          Export approved CSV{exportable.length ? ` (${exportable.length})` : ""}
        </button>
      </PageHeader>
      <ErrorNote error={act.error} />
      {drafts.error ? <ErrorNote error={drafts.error} onRetry={drafts.reload} /> : null}
      {!drafts.data && !drafts.error ? <Loading /> : null}
      {drafts.data && list.length === 0 ? (
        <Empty title="No drafts yet">
          Open a lead from <Link href="/opportunities">Opportunities</Link> and generate an outreach draft
        </Empty>
      ) : null}

      {list.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-[22rem_1fr]">
          <div className="card self-start p-0">
            <div className="flex h-10 items-center justify-between border-b border-hairline px-4 text-[13px] text-muted">
              <span>
                {list.length} drafts · {approvedCount} approved
              </span>
              <button
                type="button"
                className="text-accent hover:underline disabled:text-muted disabled:no-underline"
                disabled={approvedCount === 0}
                onClick={() => setPicked(new Set(exportable.length === approvedCount ? [] : list.filter((d) => d.status === "approved").map((d) => d.id)))}
                data-testid="select-all-approved"
              >
                {exportable.length === approvedCount && approvedCount > 0 ? "Clear selection" : "Select all approved"}
              </button>
            </div>
            <ul className="divide-y divide-hairline" data-testid="draft-list">
              {list.map((d) => {
                const st = draftState(d);
                const isSel = selected?.id === d.id;
                return (
                  <li key={d.id} className={`flex items-start gap-2 px-4 py-3 ${isSel ? "bg-raised" : ""}`} data-testid="draft-row" data-draft-id={d.id} data-status={d.status}>
                    <input
                      type="checkbox"
                      className="mt-1"
                      aria-label={`Select ${d.hotelName} for export`}
                      checked={d.status === "approved" && picked.has(d.id)}
                      disabled={d.status !== "approved"}
                      title={d.status !== "approved" ? "Only approved drafts can be exported" : undefined}
                      onChange={() => toggle(d.id)}
                      data-testid="draft-select"
                    />
                    <button type="button" className="min-w-0 flex-1 text-left" aria-current={isSel ? "true" : undefined} onClick={() => router.replace(`${pathname}?draft=${d.id}`)} data-testid="draft-open">
                      <span className="block truncate font-medium text-ink">{d.hotelName}</span>
                      <span className="block truncate text-muted">{d.subject}</span>
                      <span className={`chip mt-1 ${st.tone}`}>{st.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          {selected ? <Editor key={`${selected.id}:${selected.revision}:${selected.status}`} draft={selected} onChanged={drafts.reload} /> : null}
        </div>
      ) : null}
    </>
  );
}

function Editor({ draft, onChanged }: { draft: DraftItem; onChanged: () => void }) {
  const { canWrite, why } = useWrite();
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [stale, setStale] = useState(false);
  const act = useAction();
  const dirty = subject !== draft.subject || body !== draft.body;
  const st = draftState(draft);

  // Every mutation carries the revision this editor was opened on; the server rejects stale ones.
  const mutate = (key: string, fn: () => Promise<unknown>) =>
    act.run(key, async () => {
      try {
        await fn();
        onChanged();
      } catch (e) {
        if (e instanceof ApiError && e.code === "stale_revision") setStale(true);
        throw e;
      }
    });
  const save = () => mutate("save", () => api(`/api/outreach/${draft.id}`, { method: "PATCH", body: { subject, body, expectedRevision: draft.revision } }));
  const approve = () => mutate("approve", () => api(`/api/outreach/${draft.id}/approve`, { method: "POST", body: { expectedRevision: draft.revision } }));
  const reject = () => mutate("reject", () => api(`/api/outreach/${draft.id}/reject`, { method: "POST", body: { expectedRevision: draft.revision } }));
  const regenerate = () => mutate("regen", () => api("/api/outreach/generate", { method: "POST", body: { leadId: draft.leadId, contactId: draft.contactId } }));
  const off = !canWrite || act.busy !== null || stale;

  return (
    <section className="card min-w-0" aria-label={`Draft for ${draft.hotelName}`} data-testid="draft-editor">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-medium">
            <Link href={`/hotels/${draft.hotelId}`}>{draft.hotelName}</Link>
          </h2>
          <p className="text-muted">
            To {draft.contactName ?? "no named contact (neutral greeting)"}
            {draft.contactEmail ? ` · ${draft.contactEmail}` : " · no sourced email"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`chip ${st.tone}`} data-testid="draft-status" data-status={draft.status} data-revision={draft.revision}>
            {st.label}
          </span>
          <ProvenanceBadge p={draft.provenance} />
          <span className="meta">{draft.generatedBy === "fixture" ? "fixture text" : "generated, then human-edited"}</span>
        </div>
      </div>

      {stale ? (
        <div className="note note-warn mb-4 flex flex-wrap items-center gap-2" role="alert">
          This draft changed elsewhere. Reload to see the current revision before editing
          <button type="button" className="btn" onClick={onChanged}>
            Reload draft
          </button>
        </div>
      ) : null}
      <ErrorNote error={act.error} />

      <label className="field-label" htmlFor="d-subject">
        Subject
      </label>
      <input id="d-subject" className="input mb-4 w-full" maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} readOnly={!canWrite} data-testid="draft-subject" />
      <label className="field-label" htmlFor="d-body">
        Body
      </label>
      <textarea id="d-body" className="input w-full font-sans" rows={16} maxLength={10000} value={body} onChange={(e) => setBody(e.target.value)} readOnly={!canWrite} data-testid="draft-body" />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className="btn" disabled={off || !dirty || !subject.trim() || !body.trim()} title={why ?? (!dirty ? "No unsaved changes" : undefined)} onClick={save} data-testid="save-draft">
          {act.busy === "save" ? "Saving" : "Save changes"}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={off || dirty || draft.status === "approved"}
          title={why ?? (dirty ? "Save changes before approving" : draft.status === "approved" ? "This revision is already approved" : undefined)}
          onClick={approve}
          data-testid="approve-draft"
        >
          Approve rev {draft.revision}
        </button>
        <button type="button" className="btn" disabled={off || dirty || draft.status === "rejected"} title={why ?? (dirty ? "Save or discard changes first" : undefined)} onClick={reject} data-testid="reject-draft">
          Reject
        </button>
        {dirty ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setSubject(draft.subject);
              setBody(draft.body);
            }}
          >
            Discard changes
          </button>
        ) : null}
        <button type="button" className="btn ml-auto" disabled={off || dirty} title={why ?? "Replaces the text with a new generation and requires fresh approval"} onClick={regenerate} data-testid="regenerate-draft">
          {act.busy === "regen" ? "Regenerating" : "Regenerate"}
        </button>
      </div>

      <p className="mt-4 text-muted">
        {dirty ? "Unsaved changes. " : ""}
        Saving creates a new revision and clears any approval. Only the approved revision is exported
      </p>
      <p className="meta mt-1">
        updated {fmtDateTime(draft.updatedAt)}
        {draft.approvedAt ? ` · approved ${fmtDateTime(draft.approvedAt)}` : ""}
        {draft.lastExportedAt ? ` · last exported ${fmtDateTime(draft.lastExportedAt)}` : ""}
        {` · ${draft.evidenceIds.length} evidence reference${draft.evidenceIds.length === 1 ? "" : "s"}`}
      </p>
    </section>
  );
}
