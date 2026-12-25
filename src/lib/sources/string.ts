// Live adapter for String's Web Access API (https://docs.usestring.ai).
// Doc-confirmed: base URL, POST /search and /fetch, Bearer auth, request field names used
// below, response shapes, x-final-url / x-status-code headers, 429 Retry-After(-Ms), error
// `code` values. NOT verified against a live key (none was available when this was written).
import { LIMITS } from '../env';
import { assertPublicHttpUrl, hostOf } from './fetch-guard';
import { ProviderError, type ResearchProvider, type SearchResult } from './provider';

const BASE = 'https://request.usestring.ai/v1';
const MAX_429_RETRIES = 2;
type FetchImpl = typeof fetch;

export function createStringProvider(apiKey: string, fetchImpl: FetchImpl = fetch, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): ResearchProvider {
  async function post(path: '/search' | '/fetch', body: Record<string, unknown>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetchImpl(BASE + path, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(LIMITS.externalTimeoutMs),
        });
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new ProviderError(timedOut ? 'timeout' : 'upstream', timedOut ? 'String request timed out' : 'Could not reach String');
      }
      if (res.ok) return res;
      if (res.status === 429 && attempt < MAX_429_RETRIES) {
        const ms = Number(res.headers.get('retry-after-ms')) || Number(res.headers.get('retry-after')) * 1000 || 1000;
        await sleep(Math.min(ms, 5000));
        continue;
      }
      throw await toError(res);
    }
  }

  return {
    mode: 'live',

    async search(query, opts) {
      const count = Math.max(1, Math.min(opts?.count ?? 8, 20));
      // solveCaptcha:false -> String never solves a captcha on our behalf (no CAPTCHA bypass).
      const body: Record<string, unknown> = { query: query.slice(0, 300), searchCount: count, solveCaptcha: false };
      // Calibration knob: only Google returns expiring redirect links; brave/duckduckgo may suit better once tested live.
      const engine = process.env.STRING_SEARCH_ENGINE;
      if (engine) body.engine = engine;
      const res = await post('/search', body);
      const json = (await res.json().catch(() => null)) as { results?: unknown } | null;
      if (!json || !Array.isArray(json.results)) throw new ProviderError('bad_response', 'String search returned an unexpected response');
      const observedAt = new Date().toISOString();
      const out: SearchResult[] = [];
      for (const r of json.results as Record<string, unknown>[]) {
        const title = typeof r.title === 'string' ? r.title.trim() : '';
        const link = typeof r.url === 'string' ? r.url : null;
        if (!title) continue;
        // For Google, `url` is a String redirect link valid ~6h: never persist it. The real host
        // is only shown in displayUrl ("https://example.com › page").
        const ephemeral = hostOf(link)?.endsWith('usestring.ai') ?? false; // ponytail: redirect host inferred from docs, confirm with a live key
        const displayHost = typeof r.displayUrl === 'string' ? hostOf(r.displayUrl.split(/\s|›/)[0]) : null;
        out.push({
          title,
          url: ephemeral ? null : link,
          fetchUrl: link,
          host: ephemeral ? displayHost : hostOf(link),
          excerpt: typeof r.snippet === 'string' ? r.snippet.trim() : '',
          observedAt,
          provenance: 'public',
        });
      }
      return out.slice(0, count);
    },

    async fetchPermitted(url) {
      assertPublicHttpUrl(url);
      const res = await post('/fetch', { url, format: 'markdown', markdownMode: 'readable', mainContentOnly: true, solveCaptcha: false });
      const status = Number(res.headers.get('x-status-code')) || 200; // destination status; String itself answers 200
      if (status >= 400) throw new ProviderError('upstream', `Destination responded with HTTP ${status}`);
      const finalUrl = res.headers.get('x-final-url') || url;
      assertPublicHttpUrl(finalUrl);
      const text = await readCapped(res, LIMITS.maxFetchBytes);
      const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? null;
      return { url: finalUrl, title: heading, text, observedAt: new Date().toISOString(), provenance: 'public' };
    },
  };
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value.subarray(0, maxBytes - total));
    total += value.length;
  }
  await reader.cancel().catch(() => {});
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function toError(res: Response): Promise<ProviderError> {
  // Branch on status + String's `code` / X-String-Refusal; never echo upstream text verbatim.
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  const code = res.headers.get('x-string-refusal') || (typeof body?.code === 'string' ? body.code : '');
  switch (res.status) {
    case 401:
      return new ProviderError('auth', 'String rejected the API key (check STRING_AI_API_KEY)');
    case 402:
      return new ProviderError('payment', 'String account balance is exhausted');
    case 403:
      return new ProviderError('not_permitted', code === 'destination_not_allowed' ? 'Destination is not permitted for this String account' : 'String refused the request');
    case 429:
      return new ProviderError('rate_limited', 'String rate limit reached; retry later');
    case 504:
      return new ProviderError('timeout', 'String timed out fetching the destination');
    default:
      return new ProviderError(res.status >= 500 ? 'upstream' : 'bad_response', `String request failed (HTTP ${res.status})`);
  }
}
