import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/lib/env';
import { researchCapability, getProviders } from '../../src/lib/sources/capability';
import { assertPublicHttpUrl, isAutomatedFetchAllowed } from '../../src/lib/sources/fetch-guard';
import { createFixtureProvider } from '../../src/lib/sources/fixture-provider';
import { ProviderError } from '../../src/lib/sources/provider';
import { createStringProvider } from '../../src/lib/sources/string';

const KEY = 'sk-test-secret-key';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const noSleep = async () => {};
type Call = { url: string; init: RequestInit };
function fakeFetch(responses: (() => Response)[]) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return responses[Math.min(calls.length - 1, responses.length - 1)]();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const codeOf = (p: Promise<unknown>) => p.then(() => 'no error', (e) => (e instanceof ProviderError ? e.code : `other:${e}`));

describe('String adapter', () => {
  it('searches with bearer auth, bounded count and no captcha solving; normalizes results', async () => {
    const f = fakeFetch([
      () =>
        json({
          results: [
            { position: 1, title: 'Hotel A', url: 'https://hotel-a.example/day-use', displayUrl: 'https://hotel-a.example › day-use', snippet: 'Day rooms' },
            { position: 2, title: 'Redirected', url: 'https://request.usestring.ai/r/abc', displayUrl: 'https://www.hotel-b.example › rooms', snippet: 'Rooms' },
            { position: 3, title: '', url: 'https://x.example' },
          ],
          zeroResults: false,
        }),
    ]);
    const results = await createStringProvider(KEY, f.impl, noSleep).search('day use hotels midtown', { count: 500 });
    expect(f.calls[0].url).toBe('https://request.usestring.ai/v1/search');
    expect((f.calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body).toMatchObject({ query: 'day use hotels midtown', searchCount: 20, solveCaptcha: false });
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ title: 'Hotel A', url: 'https://hotel-a.example/day-use', host: 'hotel-a.example', excerpt: 'Day rooms', provenance: 'public' });
    // expiring String redirect links are never persisted; the real host comes from displayUrl
    expect(results[1]).toMatchObject({ url: null, fetchUrl: 'https://request.usestring.ai/r/abc', host: 'hotel-b.example' });
  });

  it('retries a 429 at most twice, honoring Retry-After, then succeeds', async () => {
    const sleeps: number[] = [];
    const limited = () => json({ code: 'string_rate_limited' }, 429, { 'retry-after-ms': '250' });
    const f = fakeFetch([limited, limited, () => json({ results: [] })]);
    await createStringProvider(KEY, f.impl, async (ms) => void sleeps.push(ms)).search('q');
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 250]);
  });

  it('gives up after the bounded retries with a typed, key-free error', async () => {
    const f = fakeFetch([() => json({ code: 'string_rate_limited', message: `echo ${KEY}` }, 429, { 'retry-after': '1' })]);
    const err = await createStringProvider(KEY, f.impl, noSleep).search('q').catch((e) => e);
    expect(f.calls).toHaveLength(3); // 1 try + 2 retries
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('rate_limited');
    expect(err.message).not.toContain(KEY);
  });

  it('maps auth, payment, access-control and upstream failures', async () => {
    const p = (status: number, body: unknown = {}, headers = {}) => createStringProvider(KEY, fakeFetch([() => json(body, status, headers)]).impl, noSleep);
    expect(await codeOf(p(401, { error: 'Invalid API key' }).search('q'))).toBe('auth');
    expect(await codeOf(p(402).search('q'))).toBe('payment');
    expect(await codeOf(p(403, { code: 'destination_not_allowed' }, { 'x-string-refusal': 'destination_not_allowed' }).fetchPermitted('https://blocked.example/'))).toBe('not_permitted');
    expect(await codeOf(p(502).search('q'))).toBe('upstream');
    expect(await codeOf(p(504).fetchPermitted('https://slow.example/'))).toBe('timeout');
    expect(await codeOf(p(200, { nope: true }).search('q'))).toBe('bad_response');
  });

  it('fetches markdown, persists the final URL and caps the body size', async () => {
    const big = '# Hotel A\n\n' + 'x'.repeat(LIMITS.maxFetchBytes * 2);
    const f = fakeFetch([() => new Response(big, { status: 200, headers: { 'content-type': 'text/markdown', 'x-status-code': '200', 'x-final-url': 'https://hotel-a.example/final' } })]);
    const page = await createStringProvider(KEY, f.impl, noSleep).fetchPermitted('https://request.usestring.ai/r/abc');
    expect(JSON.parse(f.calls[0].init.body as string)).toMatchObject({ format: 'markdown', mainContentOnly: true, solveCaptcha: false });
    expect(page.url).toBe('https://hotel-a.example/final');
    expect(page.title).toBe('Hotel A');
    expect(page.text.length).toBeLessThanOrEqual(LIMITS.maxFetchBytes);
  });

  it('treats a destination error status as a failure and never fetches non-public URLs', async () => {
    const f = fakeFetch([() => new Response('not found', { status: 200, headers: { 'x-status-code': '404' } })]);
    const p = createStringProvider(KEY, f.impl, noSleep);
    expect(await codeOf(p.fetchPermitted('https://gone.example/'))).toBe('upstream');
    expect(await codeOf(p.fetchPermitted('http://169.254.169.254/latest/meta-data'))).toBe('invalid_url');
    expect(f.calls).toHaveLength(1); // the guarded URL never reached the network
  });
});

describe('fetch guard', () => {
  it('rejects non-http, credentialed, local and private destinations', () => {
    for (const bad of [
      'file:///etc/passwd', 'ftp://example.com/x', 'javascript:alert(1)', 'http://localhost:3000/', 'http://127.0.0.1/', 'http://2130706433/',
      'http://0x7f.0.0.1/', 'http://10.1.2.3/', 'http://172.20.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://[::1]/',
      'http://intranet/', 'http://db.internal/', 'https://user:pw@example.com/', 'not a url', 'https://example.com/' + 'a'.repeat(2100),
    ])
      expect(() => assertPublicHttpUrl(bad), bad).toThrow(ProviderError);
    expect(assertPublicHttpUrl('https://calloway-midtown.example/day-use').hostname).toBe('calloway-midtown.example');
    expect(assertPublicHttpUrl('http://8.8.8.8/').hostname).toBe('8.8.8.8');
  });

  it('does not allow automated retrieval from competitor or login-walled platforms', () => {
    for (const h of ['dayuse.com', 'www.dayuse.com', 'us.hotelsbyday.com', 'byhours.com', 'resortpass.com', 'linkedin.com', null]) expect(isAutomatedFetchAllowed(h), String(h)).toBe(false);
    expect(isAutomatedFetchAllowed('some-hotel.com')).toBe(true);
    expect(isAutomatedFetchAllowed('notdayuse.com')).toBe(true);
  });
});

describe('research capability', () => {
  afterEach(() => vi.unstubAllEnvs());
  const set = (e: Record<string, string>) => {
    for (const k of ['APP_MODE', 'LIVE_RESEARCH_ENABLED', 'STRING_AI_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(k, e[k] ?? '');
  };

  it('is live only with the flag and both keys', () => {
    set({ APP_MODE: 'private', LIVE_RESEARCH_ENABLED: 'true', STRING_AI_API_KEY: 'a', ANTHROPIC_API_KEY: 'b' });
    expect(researchCapability().status).toBe('live configured');
    expect(getProviders().mode).toBe('live');
  });

  it('never falls back to the fixture provider when live is enabled but keys are missing', () => {
    set({ APP_MODE: 'demo', LIVE_RESEARCH_ENABLED: 'true', STRING_AI_API_KEY: 'a' });
    const cap = researchCapability();
    expect(cap.status).toBe('not configured');
    expect(cap.detail).toContain('ANTHROPIC_API_KEY');
    expect(cap.detail).not.toContain('STRING_AI_API_KEY and');
    expect(() => getProviders()).toThrow(ProviderError);
  });

  it('uses the fixture provider only in demo mode with live research off', () => {
    set({ APP_MODE: 'demo' });
    expect(researchCapability().status).toBe('fixture');
    expect(getProviders().mode).toBe('fixture');
    set({ APP_MODE: 'private' });
    expect(researchCapability().status).toBe('not configured');
    expect(() => getProviders()).toThrow(/not configured/i);
  });
});

describe('fixture provider', () => {
  it('returns only synthetic .example pages, by market or by hotel name', async () => {
    const p = createFixtureProvider();
    const market = await p.search('day use hotel rooms Penn Station New York', { count: 8 });
    expect(market.length).toBeGreaterThan(0);
    for (const r of market) {
      expect(r.provenance).toBe('synthetic');
      expect(new URL(r.url!).hostname.endsWith('.example')).toBe(true);
    }
    const hotel = await p.search('"The Calloway Midtown" "general manager"');
    expect(hotel.every((r) => r.title.includes('Calloway'))).toBe(true);
    const page = await p.fetchPermitted(hotel.find((r) => r.url!.endsWith('/team'))!.url!);
    expect(page.text).toContain('(synthetic)');
    expect(page.text).toMatch(/@[a-z0-9-]+\.example/);
    await expect(p.fetchPermitted('https://unknown.example/')).rejects.toBeInstanceOf(ProviderError);
  });
});
