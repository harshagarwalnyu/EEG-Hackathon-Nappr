// Regression tests for the security-review fixes that live in the database.
import { describe, expect, it } from 'vitest';
import { approveDraft, editDraft, exportApproved, listDrafts, reserveGeneration, saveGeneratedDraft } from '../../src/lib/db/outreach';
import { hotelLifecycle, pipelineOverview, transitionStage } from '../../src/lib/db/pipeline';
import { hotelDetail } from '../../src/lib/db/queries';
import { createRun } from '../../src/lib/jobs/queue';
import { createTestLead, createTestWorkspace } from '../helpers/db';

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

describe('guests do not see real people', () => {
  async function withContact(origin: 'manual' | 'research', provenance: 'synthetic' | 'public') {
    const t = await createTestWorkspace();
    const lead = await createTestLead(t);
    const [c] = await t.sql`insert into contacts (workspace_id, hotel_id, name, email, origin, provenance, dedupe_key)
      values (${t.workspaceId}, ${lead.hotelId}, 'Pat Realperson', 'pat@hotel.example', ${origin}, ${provenance}, 'k') returning id`;
    await saveGeneratedDraft(t.sql, t.workspaceId, lead.leadId, { subject: 'For Pat Realperson', body: 'Hello Pat Realperson, pat@hotel.example', evidenceIds: [], contactId: c.id, generatedBy: 'fixture' });
    const read = async (guest: boolean) => JSON.stringify([await hotelDetail(t.sql, t.workspaceId, lead.hotelId, guest), await listDrafts(t.sql, t.workspaceId, guest)]);
    return { guest: await read(true), member: await read(false) };
  }
  it.each([['manual', 'synthetic'], ['research', 'public']] as const)('hides a %s/%s contact and the draft that names them', async (origin, provenance) => {
    const v = await withContact(origin, provenance);
    expect(v.guest).not.toMatch(/Realperson|pat@hotel/);
    expect(v.guest).toContain('Sign in to read this draft.');
    expect(v.member).toContain('Hello Pat Realperson, pat@hotel.example');
  });
  it('still shows fictional fixture contacts', async () => {
    expect((await withContact('research', 'synthetic')).guest).toContain('Hello Pat Realperson, pat@hotel.example');
  });
  it('keeps a draft hidden after its contact is removed', async () => {
    const t = await createTestWorkspace();
    const { leadId } = await createTestLead(t);
    await saveGeneratedDraft(t.sql, t.workspaceId, leadId, { subject: 'For Pat Realperson', body: 'Hello Pat Realperson', evidenceIds: [], contactId: null, generatedBy: 'fixture' });
    expect(JSON.stringify(await listDrafts(t.sql, t.workspaceId, true))).not.toContain('Realperson');
  });
  it('hides a fixture draft once a member edits it', async () => {
    const t = await createTestWorkspace();
    const { hotelId, leadId } = await createTestLead(t);
    const [c] = await t.sql`insert into contacts (workspace_id, hotel_id, name, origin, provenance, dedupe_key)
      values (${t.workspaceId}, ${hotelId}, 'Fictional Fran', 'research', 'synthetic', 'k') returning id`;
    const g = { subject: 'Hello', body: 'Fixture text', evidenceIds: [], contactId: c.id, generatedBy: 'fixture' as const };
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, leadId, g);
    const guest = async () => JSON.stringify(await listDrafts(t.sql, t.workspaceId, true));
    expect(await guest()).toContain('Fixture text');
    await editDraft(t.sql, t.workspaceId, d.id, { subject: 'Hello', body: 'Ask for Pat Realperson', expectedRevision: 1 });
    expect(await guest()).not.toContain('Realperson');
    await saveGeneratedDraft(t.sql, t.workspaceId, leadId, g);
    expect(await guest()).toContain('Fixture text');
  });
  it.each([['live', false], ['fixture', true], [null, false]] as const)('research from a %s run visible to guests: %s', async (mode, visible) => {
    const t = await createTestWorkspace();
    const { hotelId } = await createTestLead(t);
    const run = await createRun(t.sql, { workspaceId: t.workspaceId, jobType: 'research', scope: { hotelId }, requestedBy: t.userId });
    await t.sql`update runs set provider_mode = ${mode} where id = ${run.id}`;
    await t.sql`update hotels set research = ${t.sql.json({ note: 'Pat Research', runId: run.id })} where id = ${hotelId}`;
    const read = async (guest: boolean) => JSON.stringify(await hotelDetail(t.sql, t.workspaceId, hotelId, guest));
    expect((await read(true)).includes('Pat Research')).toBe(visible);
    expect(await read(false)).toContain('Pat Research');
  });
  it.each([['public', false], ['synthetic', true]] as const)('%s evidence visible to guests: %s', async (provenance, visible) => {
    const t = await createTestWorkspace();
    const { hotelId } = await createTestLead(t);
    await t.sql`insert into evidence (workspace_id, hotel_id, url, title, excerpt, observed_at, verification_state, provenance)
      values (${t.workspaceId}, ${hotelId}, 'https://hotel.example/team', 'Team', 'Pat Evidence runs sales', now(), 'sourced', ${provenance})`;
    const read = async (guest: boolean) => JSON.stringify(await hotelDetail(t.sql, t.workspaceId, hotelId, guest));
    expect(/Pat Evidence/.test(await read(true))).toBe(visible);
    expect(await read(false)).toContain('Pat Evidence');
  });
  it('hides staff emails in the pipeline history', async () => {
    const t = await createTestWorkspace();
    const { hotelId, leadId } = await createTestLead(t);
    await transitionStage(t.sql, t.workspaceId, leadId, 'qualified', t.userId, { whop: null });
    const read = async (guest: boolean) => JSON.stringify([await pipelineOverview(t.sql, t.workspaceId, guest), await hotelLifecycle(t.sql, t.workspaceId, hotelId, guest), await hotelDetail(t.sql, t.workspaceId, hotelId, guest)]);
    expect(await read(true)).not.toContain('@test.example');
    expect(await read(false)).toContain(`${t.userId}@test.example`);
  });
});

describe('draft generation limit', () => {
  it('forty simultaneous attempts reserve exactly thirty, per user', async () => {
    const t = await createTestWorkspace();
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => reserveGeneration(t.sql, t.workspaceId, t.userId)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'rate_limited', status: 429 });
    await reserveGeneration(t.sql, t.workspaceId, '00000000-0000-4000-8000-000000000001');
  });
});
