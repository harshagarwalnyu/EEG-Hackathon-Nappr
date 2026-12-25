// Regression tests for the security-review fixes that live in the database.
import { describe, expect, it } from 'vitest';
import { approveDraft, exportApproved, saveGeneratedDraft } from '../../src/lib/db/outreach';
import { createRun } from '../../src/lib/jobs/queue';
import { createTestWorkspace } from '../helpers/db';

async function approvedDraft() {
  const t = await createTestWorkspace();
  const [h] = await t.sql`insert into hotels (workspace_id, name, normalized_name, market, provenance) values (${t.workspaceId}, 'H', 'h', 'midtown', 'synthetic') returning id`;
  const [l] = await t.sql`insert into leads (workspace_id, hotel_id) values (${t.workspaceId}, ${h.id}) returning id`;
  const [c] = await t.sql`insert into contacts (workspace_id, hotel_id, name, title, email, provenance, dedupe_key)
    values (${t.workspaceId}, ${h.id}, 'Jane Sample (synthetic)', 'General Manager', 'jane@hotel.example', 'synthetic', 'k') returning id`;
  const d = await saveGeneratedDraft(t.sql, t.workspaceId, l.id, { subject: 's', body: 'b', evidenceIds: [], contactId: c.id, generatedBy: 'fixture' });
  await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
  return { ...t, draftId: d.id, contactId: c.id as string };
}
const status = async (t: Awaited<ReturnType<typeof approvedDraft>>) => (await t.sql`select status, approved_revision from outreach_drafts where id = ${t.draftId}`)[0];

describe('approval pins the recipient', () => {
  it('changing the recipient email after approval clears the approval and blocks export', async () => {
    const t = await approvedDraft();
    await t.sql`update contacts set email = 'attacker@evil.example' where id = ${t.contactId}`;
    expect(await status(t)).toMatchObject({ status: 'draft', approvedRevision: null });
    await expect(exportApproved(t.sql, t.workspaceId, [t.draftId], t.userId)).rejects.toMatchObject({ code: 'not_approved' });
  });
  it('re-checking a contact without changing it keeps the approval', async () => {
    const t = await approvedDraft();
    await t.sql`update contacts set checked_at = now(), email = 'jane@hotel.example' where id = ${t.contactId}`;
    expect((await status(t)).status).toBe('approved');
  });
  it('deleting the recipient clears the approval', async () => {
    const t = await approvedDraft();
    await t.sql`delete from contacts where id = ${t.contactId}`;
    expect(await status(t)).toMatchObject({ status: 'draft', approvedRevision: null });
  });
});

describe('one active job per user is atomic', () => {
  it('ten simultaneous starts produce exactly one run', async () => {
    const t = await createTestWorkspace();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'discover', requestedBy: t.userId, scope: { market: 'midtown' } })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'job_active', status: 409 });
    const [{ n }] = await t.sql`select count(*)::int as n from runs where workspace_id = ${t.workspaceId}`;
    expect(n).toBe(1);
  });
});
