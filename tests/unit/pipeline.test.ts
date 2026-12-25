// Pipeline rules, funnel maths, and everything that decides what (if anything) is sent to Whop.
import { describe, expect, it } from 'vitest';
import { classifyTransition, funnelRates, FUNNEL_STAGES, impliesContacted } from '../../src/lib/domain/pipeline';
import { whopConfig, type WhopConfig } from '../../src/lib/env';
import { backoffMs, buildWhopPayload, isRetryable, WHOP_MAX_ATTEMPTS, whopEligible, whopEventName } from '../../src/lib/whop';
import { PIPELINE_STAGES } from '../../src/types/domain';

const CFG: WhopConfig = { apiKey: 'test-key', companyId: 'biz_test123', environment: 'sandbox', allowRealData: false };

describe('stage transitions', () => {
  it('classifies entry, forward moves, loss and corrections', () => {
    expect(classifyTransition(null, 'qualified')).toBe('enter');
    expect(classifyTransition(null, 'contacted')).toBe('enter'); // a lead can enter at the stage it is really at
    expect(classifyTransition('qualified', 'contacted')).toBe('advance');
    expect(classifyTransition('qualified', 'meeting_scheduled')).toBe('advance'); // skipping is allowed
    expect(classifyTransition('responded', 'closed_lost')).toBe('lost');
    expect(classifyTransition('partnership_secured', 'closed_lost')).toBe('lost'); // a partner can churn
    expect(classifyTransition('responded', 'contacted')).toBe('correction');
    expect(classifyTransition('closed_lost', 'qualified')).toBe('correction'); // reopen
    expect(classifyTransition('partnership_secured', 'meeting_scheduled')).toBe('correction');
  });
  it('rejects non-transitions', () => {
    for (const s of PIPELINE_STAGES) expect(classifyTransition(s, s)).toBeNull();
    expect(classifyTransition(null, 'closed_lost')).toBeNull();
  });
  it('knows which stages mean the hotel was contacted', () => {
    expect(PIPELINE_STAGES.filter(impliesContacted)).toEqual(['contacted', 'responded', 'meeting_scheduled', 'partnership_secured']);
  });
});

describe('funnel rates', () => {
  const reached = (n: number[]) => Object.fromEntries(FUNNEL_STAGES.map((s, i) => [s, n[i]])) as Record<(typeof FUNNEL_STAGES)[number], number>;
  it('computes step, overall and win rates', () => {
    const r = funnelRates({ inPipeline: 10, reached: reached([10, 8, 4, 2, 1]), won: 1, lost: 3 });
    expect(r.stepRates).toEqual([
      { stage: 'contacted', rate: 0.8 }, { stage: 'responded', rate: 0.5 }, { stage: 'meeting_scheduled', rate: 0.5 }, { stage: 'partnership_secured', rate: 0.5 },
    ]);
    expect(r.overallRate).toBe(0.1);
    expect(r.winRate).toBe(0.25);
  });
  it('reports unknown as null, never as 0%', () => {
    const r = funnelRates({ inPipeline: 0, reached: reached([0, 0, 0, 0, 0]), won: 0, lost: 0 });
    expect(r.stepRates.every((s) => s.rate === null)).toBe(true);
    expect(r.overallRate).toBeNull();
    expect(r.winRate).toBeNull();
  });
});

describe('Whop configuration gate', () => {
  const full = { WHOP_ENABLED: 'true', WHOP_API_KEY: 'k', WHOP_COMPANY_ID: 'biz_abc' };
  it('is off unless explicitly and completely configured', () => {
    expect(whopConfig({}).config).toBeNull();
    expect(whopConfig({ ...full, WHOP_ENABLED: '1' }).config).toBeNull();
    expect(whopConfig({ ...full, WHOP_ENABLED: 'TRUE' }).config).toBeNull();
    expect(whopConfig({ ...full, WHOP_API_KEY: '' }).config).toBeNull();
    expect(whopConfig({ ...full, WHOP_COMPANY_ID: 'my-company' }).config).toBeNull();
  });
  it('defaults to sandbox and synthetic-only; production and real data need exact opt-ins', () => {
    expect(whopConfig(full).config).toEqual({ apiKey: 'k', companyId: 'biz_abc', environment: 'sandbox', allowRealData: false });
    expect(whopConfig({ ...full, WHOP_ENVIRONMENT: 'prod', WHOP_ALLOW_REAL_DATA: 'yes' }).config).toMatchObject({ environment: 'sandbox', allowRealData: false });
    expect(whopConfig({ ...full, WHOP_ENVIRONMENT: 'production', WHOP_ALLOW_REAL_DATA: 'true' }).config).toMatchObject({ environment: 'production', allowRealData: true });
  });
  it('never puts the key in the status text', () => {
    expect(whopConfig({ ...full, WHOP_API_KEY: 'super-secret-key' }).detail).not.toContain('super-secret-key');
  });
  it('publishes only synthetic demo records unless real data is authorized', () => {
    expect(whopEligible(null, 'demo', 'synthetic')).toBe(false);
    expect(whopEligible(CFG, 'demo', 'synthetic')).toBe(true);
    expect(whopEligible(CFG, 'demo', 'public')).toBe(false);
    expect(whopEligible(CFG, 'private', 'synthetic')).toBe(false);
    expect(whopEligible(CFG, 'private', 'private_partner')).toBe(false);
    expect(whopEligible({ ...CFG, allowRealData: true }, 'private', 'private_partner')).toBe(true);
  });
});

describe('Whop payload', () => {
  const ev = { id: '11111111-1111-4111-8111-111111111111', leadId: '22222222-2222-4222-8222-222222222222', eventType: 'stage_changed' as const, toStage: 'contacted' as const, occurredAt: new Date('2026-12-11T15:00:00Z') };
  const at = (ms: number) => ev.occurredAt.getTime() + ms;

  it('maps stages to Whop standard events where one applies, custom names otherwise', () => {
    const name = (toStage: (typeof PIPELINE_STAGES)[number]) => whopEventName({ eventType: 'stage_changed', toStage });
    expect([name('qualified'), name('contacted'), name('meeting_scheduled')]).toEqual(['lead', 'contact', 'schedule']);
    expect([name('responded'), name('partnership_secured'), name('closed_lost')]).toEqual(['partnership_responded', 'partnership_secured', 'partnership_closed_lost']);
    expect(whopEventName({ eventType: 'outreach_approved', toStage: null })).toBe('outreach_approved');
    expect(whopEventName({ eventType: 'outreach_exported', toStage: null })).toBe('outreach_exported');
    for (const s of PIPELINE_STAGES) expect(name(s).length).toBeLessThanOrEqual(35);
  });
  it('contains exactly the allowlisted fields', () => {
    const p = buildWhopPayload(CFG, ev, at(1000));
    expect(Object.keys(p).sort()).toEqual(['account_id', 'action_source', 'event_id', 'event_name', 'event_time', 'user']);
    expect(p).toMatchObject({ account_id: 'biz_test123', event_name: 'contact', event_id: ev.id, action_source: 'system_generated', event_time: '2026-12-11T15:00:00.000Z' });
    expect(Object.keys(p.user!)).toEqual(['external_id']);
  });
  it('identifies the lead only by an opaque, stable reference', () => {
    const a = buildWhopPayload(CFG, ev, at(0)).user!.external_id!;
    expect(a).toMatch(/^lead_[0-9a-f]{24}$/);
    expect(a).not.toContain(ev.leadId.slice(0, 8));
    expect(buildWhopPayload(CFG, { ...ev, id: 'other' }, at(0)).user!.external_id).toBe(a);
  });
  it('omits the timestamp on a late retry instead of sending one Whop would reject', () => {
    expect(buildWhopPayload(CFG, ev, at(3 * 60_000))).toHaveProperty('event_time');
    expect(buildWhopPayload(CFG, ev, at(30 * 60_000))).not.toHaveProperty('event_time');
  });
});

describe('retry policy', () => {
  it('backs off 1m, 4m, 16m, 64m, 4.3h and is capped', () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffMs(n) / 60_000)).toEqual([1, 4, 16, 64, 256]);
    expect(backoffMs(40)).toBe(6 * 3_600_000);
    expect(WHOP_MAX_ATTEMPTS).toBe(6);
  });
  it('retries transient and operator-fixable failures, not invalid requests', () => {
    for (const s of [undefined, 401, 403, 408, 409, 429, 500, 503]) expect(isRetryable(s)).toBe(true);
    for (const s of [400, 404, 422]) expect(isRetryable(s)).toBe(false);
  });
});
