// A5: draft lifecycle, approval tied to revision, server-side export authorization, CSV safety.
import { describe, expect, it } from 'vitest';
import { parseCsv } from '../../src/lib/csv';
import { approveDraft, editDraft, exportApproved, rejectDraft, saveGeneratedDraft } from '../../src/lib/db/outreach';
import { createTestWorkspace } from '../helpers/db';

async function leadFixture(name = 'Test Hotel') {
  const t = await createTestWorkspace();
  const [h] = await t.sql`insert into hotels (workspace_id, name, normalized_name, address, market, provenance)
    values (${t.workspaceId}, ${name}, ${name.toLowerCase()}, '1 Test St', 'midtown', 'synthetic') returning id`;
  const [l] = await t.sql`insert into leads (workspace_id, hotel_id, score, coverage) values (${t.workspaceId}, ${h.id}, 82.4, 0.75) returning id`;
  const [e] = await t.sql`insert into evidence (workspace_id, hotel_id, url, excerpt, observed_at, provenance)
    values (${t.workspaceId}, ${h.id}, 'https://hotel.example/day-use', 'Day rooms offered', now(), 'synthetic') returning id`;
  const [c] = await t.sql`insert into contacts (workspace_id, hotel_id, name, title, email, provenance, dedupe_key)
    values (${t.workspaceId}, ${h.id}, '=HYPERLINK("http://evil.example","Alex")', 'General Manager', 'gm@hotel.example', 'synthetic', 'k') returning id`;
  const gen = { subject: 'Hello', body: 'Body v1', evidenceIds: [e.id as string], contactId: c.id as string, generatedBy: 'fixture' as const };
  return { ...t, hotelId: h.id as string, leadId: l.id as string, gen };
}
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.code as string);

describe('outreach lifecycle', () => {
  it('generate → edit → approve → export; exported content is the approved revision', async () => {
    const t = await leadFixture();
    const d1 = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, t.gen);
    expect(d1).toMatchObject({ revision: 1, status: 'draft', approvedRevision: null });
    const d2 = await editDraft(t.sql, t.workspaceId, d1.id, { subject: 'Edited subject', body: 'Edited body, with comma', expectedRevision: 1 });
    expect(d2).toMatchObject({ revision: 2, status: 'draft' });
    const d3 = await approveDraft(t.sql, t.workspaceId, d1.id, 2, t.userId);
    expect(d3).toMatchObject({ status: 'approved', approvedRevision: 2, revision: 2 });

    const rows = parseCsv(await exportApproved(t.sql, t.workspaceId, [d1.id], t.userId));
    const rec = Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
    expect(rows).toHaveLength(2);
    expect(rec).toMatchObject({
      hotel_name: 'Test Hotel', market: 'midtown', score: '82', score_coverage: '0.75', subject: 'Edited subject', body: 'Edited body, with comma',
      business_email: 'gm@hotel.example', evidence_urls: 'https://hotel.example/day-use',
    });
    expect(rec.provenance).toMatch(/^synthetic/);
    // formula injection neutralized
    expect(rec.contact_name.startsWith("'=")).toBe(true);
    const [a] = await t.sql`select action, metadata from audit_events where workspace_id = ${t.workspaceId} and action = 'outreach.export'`;
    expect(a.metadata.count).toBe(1);
    // export does not invalidate approval
    const [after] = await t.sql`select status, last_exported_at from outreach_drafts where id = ${d1.id}`;
    expect(after.status).toBe('approved');
    expect(after.lastExportedAt).toBeInstanceOf(Date);
  });

  it('edit after approval invalidates it and blocks export; re-approval required', async () => {
    const t = await leadFixture();
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, t.gen);
    await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
    await exportApproved(t.sql, t.workspaceId, [d.id], t.userId);
    const edited = await editDraft(t.sql, t.workspaceId, d.id, { subject: 's', body: 'changed after export', expectedRevision: 1 });
    expect(edited).toMatchObject({ status: 'draft', revision: 2, approvedRevision: null, approvedAt: null });
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('not_approved');
    await approveDraft(t.sql, t.workspaceId, d.id, 2, t.userId);
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('ok');
  });

  it('unapproved, rejected and regenerated drafts are never exported', async () => {
    const t = await leadFixture();
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, t.gen);
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('not_approved');
    await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
    expect((await rejectDraft(t.sql, t.workspaceId, d.id, 1)).status).toBe('rejected');
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('not_approved');
    await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
    const regen = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, { ...t.gen, body: 'Body v2' });
    expect(regen).toMatchObject({ id: d.id, revision: 2, status: 'draft', approvedRevision: null });
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('not_approved');
  });

  it('rejects stale revisions and resolves a concurrent approve/edit to exactly one winner', async () => {
    const t = await leadFixture();
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, t.gen);
    expect(await code(approveDraft(t.sql, t.workspaceId, d.id, 7, t.userId))).toBe('stale_revision');
    expect(await code(editDraft(t.sql, t.workspaceId, d.id, { subject: 's', body: 'b', expectedRevision: 7 }))).toBe('stale_revision');
    const results = await Promise.all([
      code(approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId)),
      code(editDraft(t.sql, t.workspaceId, d.id, { subject: 'race', body: 'race', expectedRevision: 1 })),
    ]);
    const [row] = await t.sql`select revision, status, approved_revision from outreach_drafts where id = ${d.id}`;
    // Either the edit won (approve was stale) or approve won first and the edit then cleared it. Never "approved" with edited text.
    expect(row).toMatchObject({ revision: 2, status: 'draft', approvedRevision: null });
    expect(results[1]).toBe('ok');
  });

  it('cannot export or modify another workspace’s draft', async () => {
    const a = await leadFixture();
    const b = await leadFixture();
    const d = await saveGeneratedDraft(a.sql, a.workspaceId, a.leadId, a.gen);
    await approveDraft(a.sql, a.workspaceId, d.id, 1, a.userId);
    expect(await code(exportApproved(b.sql, b.workspaceId, [d.id], b.userId))).toBe('not_found');
    expect(await code(approveDraft(b.sql, b.workspaceId, d.id, 1, b.userId))).toBe('not_found');
    expect(await code(editDraft(b.sql, b.workspaceId, d.id, { subject: 'x', body: 'y', expectedRevision: 1 }))).toBe('not_found');
  });
});
