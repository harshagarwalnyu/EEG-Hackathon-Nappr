// Partnership pipeline: transactional stage transitions, the append-only ledger, the coupling
// with manual lead status, outreach events, and metrics computed from the database.
import { describe, expect, it } from 'vitest';
import { withTx } from '../../src/lib/db/client';
import { approveDraft, exportApproved, rejectDraft, saveGeneratedDraft } from '../../src/lib/db/outreach';
import { hotelLifecycle, pipelineOverview, setLeadStatus, transitionStage } from '../../src/lib/db/pipeline';
import { createTestLead, createTestWorkspace } from '../helpers/db';

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e.code as string) ?? 'error');
async function fixture() {
  const t = await createTestWorkspace();
  return { ...t, ...(await createTestLead(t)) };
}
const stageOf = async (t: Awaited<ReturnType<typeof fixture>>, leadId = t.leadId) =>
  (await t.sql`select pipeline_stage, status from leads where id = ${leadId}`)[0];
const ledger = (t: Awaited<ReturnType<typeof fixture>>) =>
  t.sql`select id, event_type, from_stage, to_stage, is_correction, actor, occurred_at from conversion_events where workspace_id = ${t.workspaceId} order by seq`;

describe('stage transitions', () => {
  it('records each transition with a unique id, timestamp, actor and audit row', async () => {
    const t = await fixture();
    const a = await transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId, { expectedStage: null });
    const b = await transitionStage(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId, { expectedStage: 'qualified' });
    const c = await transitionStage(t.sql, t.workspaceId, t.leadId, 'meeting_scheduled', t.userId, { expectedStage: 'contacted' });
    expect(await stageOf(t)).toMatchObject({ pipelineStage: 'meeting_scheduled', status: 'contacted' });

    const rows = await ledger(t);
    expect(rows.map((r) => [r.fromStage, r.toStage])).toEqual([[null, 'qualified'], ['qualified', 'contacted'], ['contacted', 'meeting_scheduled']]);
    expect(rows.map((r) => r.id)).toEqual([a.eventId, b.eventId, c.eventId]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(rows.every((r) => r.eventType === 'stage_changed' && r.actor === t.userId && r.occurredAt instanceof Date && !r.isCorrection)).toBe(true);

    const audits = await t.sql`select metadata from audit_events where workspace_id = ${t.workspaceId} and action = 'pipeline.stage' order by at`;
    expect(audits.map((x) => x.metadata.eventId).sort()).toEqual([a.eventId, b.eventId, c.eventId].sort());
  });

  it('rejects stale, repeated and impossible transitions without recording anything', async () => {
    const t = await fixture();
    expect(await code(transitionStage(t.sql, t.workspaceId, t.leadId, 'closed_lost', t.userId, { expectedStage: null }))).toBe('invalid_transition');
    await transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId, { expectedStage: null });
    expect(await code(transitionStage(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId, { expectedStage: null }))).toBe('stale_stage');
    expect(await code(transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId, { expectedStage: 'qualified' }))).toBe('invalid_transition');
    expect(await ledger(t)).toHaveLength(1);
  });

  it('a double submit or two concurrent users produce exactly one event', async () => {
    const t = await fixture();
    await transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId, { expectedStage: null });
    const results = await Promise.all([
      code(transitionStage(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId, { expectedStage: 'qualified' })),
      code(transitionStage(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId, { expectedStage: 'qualified' })),
      code(transitionStage(t.sql, t.workspaceId, t.leadId, 'responded', t.userId, { expectedStage: 'qualified' })),
    ]);
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'stale_stage')).toHaveLength(2);
    expect(await ledger(t)).toHaveLength(2);
  });

  it('is atomic: if the ledger write fails, the stage does not change', async () => {
    const t = await fixture();
    await expect(transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', 'not-a-uuid', { expectedStage: null })).rejects.toThrow();
    expect((await stageOf(t)).pipelineStage).toBeNull();
    expect(await ledger(t)).toHaveLength(0);
  });

  it('the ledger is append-only and not writable through Supabase API roles', async () => {
    const t = await fixture();
    const { eventId } = await transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId);
    await expect(t.sql`update conversion_events set to_stage = 'partnership_secured' where id = ${eventId}`).rejects.toThrow(/append-only/);
    const asMember = <T>(fn: (tx: typeof t.sql) => Promise<T>) =>
      withTx(t.sql, async (tx) => {
        await tx`select set_config('request.jwt.claim.sub', ${t.userId}, true)`;
        await tx.unsafe('set local role authenticated');
        return fn(tx);
      });
    expect(await asMember((tx) => tx`select id from conversion_events`)).toHaveLength(1);
    await expect(
      asMember((tx) => tx`insert into conversion_events (seq, workspace_id, lead_id, hotel_id, event_type, to_stage) values (2000000000, ${t.workspaceId}, ${t.leadId}, ${t.hotelId}, 'stage_changed', 'partnership_secured')`),
    ).rejects.toThrow(/row-level security/);
    await expect(asMember((tx) => tx`insert into whop_deliveries (workspace_id, event_id, environment) values (${t.workspaceId}, ${eventId}, 'sandbox')`)).rejects.toThrow(/row-level security/);
  });

  it('cannot move another workspace’s lead', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(await code(transitionStage(b.sql, b.workspaceId, a.leadId, 'qualified', b.userId))).toBe('not_found');
    expect((await stageOf(a)).pipelineStage).toBeNull();
  });
});

describe('manual lead status stays in step with the pipeline', () => {
  it('mark contacted, undo, dismiss and reopen each record the matching transition', async () => {
    const t = await fixture();
    await setLeadStatus(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId);
    expect(await stageOf(t)).toMatchObject({ status: 'contacted', pipelineStage: 'contacted' });
    await setLeadStatus(t.sql, t.workspaceId, t.leadId, 'ready', t.userId); // "Undo contacted"
    expect(await stageOf(t)).toMatchObject({ status: 'ready', pipelineStage: 'qualified' });
    await setLeadStatus(t.sql, t.workspaceId, t.leadId, 'dismissed', t.userId);
    expect(await stageOf(t)).toMatchObject({ status: 'dismissed', pipelineStage: 'closed_lost' });
    expect(await code(transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId))).toBe('invalid_transition');
    expect(await code(setLeadStatus(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId))).toBe('invalid_transition');
    await setLeadStatus(t.sql, t.workspaceId, t.leadId, 'new', t.userId); // "Reopen"
    expect(await stageOf(t)).toMatchObject({ status: 'new', pipelineStage: 'qualified' });

    const rows = await ledger(t);
    expect(rows.map((r) => [r.fromStage, r.toStage, r.isCorrection])).toEqual([
      [null, 'contacted', false], ['contacted', 'qualified', true], ['qualified', 'closed_lost', false], ['closed_lost', 'qualified', true],
    ]);
    const statusAudits = await t.sql`select 1 from audit_events where workspace_id = ${t.workspaceId} and action = 'lead.status'`;
    expect(statusAudits).toHaveLength(4);
  });

  it('dismissing a lead that was never in the pipeline records no partnership event', async () => {
    const t = await fixture();
    await setLeadStatus(t.sql, t.workspaceId, t.leadId, 'dismissed', t.userId);
    expect(await stageOf(t)).toMatchObject({ status: 'dismissed', pipelineStage: null });
    expect(await ledger(t)).toHaveLength(0);
  });
});

describe('outreach approval and export are separate recorded events', () => {
  it('records approval once per revision and every export, without moving the pipeline', async () => {
    const t = await fixture();
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, { subject: 's', body: 'b', evidenceIds: [], contactId: null, generatedBy: 'fixture' });
    await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId);
    await rejectDraft(t.sql, t.workspaceId, d.id, 1);
    await approveDraft(t.sql, t.workspaceId, d.id, 1, t.userId); // same revision approved again: one event
    await exportApproved(t.sql, t.workspaceId, [d.id], t.userId);
    await exportApproved(t.sql, t.workspaceId, [d.id], t.userId);

    const rows = await t.sql`select event_type, to_stage, metadata from conversion_events where workspace_id = ${t.workspaceId} order by seq`;
    expect(rows.map((r) => r.eventType)).toEqual(['outreach_approved', 'outreach_exported', 'outreach_exported']);
    expect(rows.every((r) => r.toStage === null && r.metadata.draftId === d.id && r.metadata.revision === 1)).toBe(true);
    expect(Object.keys(rows[0].metadata).sort()).toEqual(['draftId', 'revision']); // ids only, never draft text
    expect((await stageOf(t)).pipelineStage).toBeNull();
  });

  it('a failed export records nothing', async () => {
    const t = await fixture();
    const d = await saveGeneratedDraft(t.sql, t.workspaceId, t.leadId, { subject: 's', body: 'b', evidenceIds: [], contactId: null, generatedBy: 'fixture' });
    expect(await code(exportApproved(t.sql, t.workspaceId, [d.id], t.userId))).toBe('not_approved');
    expect(await ledger(t)).toHaveLength(0);
  });
});

describe('metrics come from the database', () => {
  it('reports funnel, conversion rates and per-market performance', async () => {
    const t = await createTestWorkspace();
    const mk = async (market: string, stages: Parameters<typeof transitionStage>[3][]) => {
      const l = await createTestLead(t, { name: `${market}-${Math.random()}`, market });
      for (const s of stages) await transitionStage(t.sql, t.workspaceId, l.leadId, s, t.userId);
      return l;
    };
    await mk('midtown', ['qualified']);
    await mk('midtown', ['qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured']);
    await mk('midtown', ['qualified', 'contacted', 'closed_lost']);
    await mk('jfk', ['contacted']); // entered at contacted: counts as qualified too
    await mk('jfk', ['qualified', 'contacted', 'responded', 'contacted']); // corrected back: no longer counts as responded
    await createTestLead(t, { name: 'not in pipeline', market: 'jfk' });

    const o = await pipelineOverview(t.sql, t.workspaceId);
    expect(o.leads).toHaveLength(5);
    expect(o.performance.total).toMatchObject({
      inPipeline: 5, won: 1, lost: 1,
      reached: { qualified: 5, contacted: 4, responded: 1, meeting_scheduled: 1, partnership_secured: 1 },
      overallRate: 0.2, winRate: 0.5,
    });
    expect(o.performance.total.stepRates.map((s) => s.rate)).toEqual([0.8, 0.25, 1, 1]);
    expect(o.performance.byMarket.map((m) => m.market)).toEqual(['midtown', 'jfk']);
    expect(o.performance.byMarket[0]).toMatchObject({ inPipeline: 3, lost: 1, won: 1, reached: { qualified: 3, contacted: 2, responded: 1, partnership_secured: 1 } });
    expect(o.performance.byMarket[1]).toMatchObject({ inPipeline: 2, lost: 0, won: 0, reached: { qualified: 2, contacted: 2, responded: 0 }, winRate: null });
    expect(o.performance.recentEvents[0]).toMatchObject({ eventType: 'stage_changed', isCorrection: true, toStage: 'contacted' });
    expect(o.whop.deliveries).toEqual({ pending: 0, delivered: 0, failed: 0 });
  });

  it('an empty pipeline has no rates rather than 0%', async () => {
    const t = await createTestWorkspace();
    const o = await pipelineOverview(t.sql, t.workspaceId);
    expect(o.performance.total).toMatchObject({ inPipeline: 0, overallRate: null, winRate: null });
    expect(o.performance.byMarket).toEqual([]);
  });

  it('hotel history lists lifecycle events newest first with who did them', async () => {
    const t = await fixture();
    await transitionStage(t.sql, t.workspaceId, t.leadId, 'qualified', t.userId);
    await transitionStage(t.sql, t.workspaceId, t.leadId, 'contacted', t.userId);
    const h = await hotelLifecycle(t.sql, t.workspaceId, t.hotelId);
    expect(h.map((e) => e.toStage)).toEqual(['contacted', 'qualified']);
    expect(h[0]).toMatchObject({ fromStage: 'qualified', actorEmail: `${t.userId}@test.example`, hotelId: t.hotelId, whopStatus: null });
    const other = await fixture();
    expect(await hotelLifecycle(other.sql, other.workspaceId, t.hotelId)).toEqual([]);
  });
});
