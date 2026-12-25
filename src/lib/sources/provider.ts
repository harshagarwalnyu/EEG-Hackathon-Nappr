// Research provider contract. Implementations: string.ts (live), fixture-provider.ts (synthetic).
import type { Provenance } from '../../types/domain';

export interface SearchResult {
  title: string;
  /** Persistable page URL, or null when the provider only returned an expiring redirect link. */
  url: string | null;
  /** What to pass to fetchPermitted (may be an expiring redirect link). */
  fetchUrl: string | null;
  /** Destination host when known, for pre-fetch permission screening. */
  host: string | null;
  excerpt: string;
  observedAt: string;
  provenance: Provenance;
}

export interface FetchedPage {
  /** Final URL after redirects; this is what gets persisted. */
  url: string;
  title: string | null;
  text: string; // markdown/plain text, size-capped. UNTRUSTED content.
  observedAt: string;
  provenance: Provenance;
}

export interface ResearchProvider {
  mode: 'live' | 'fixture';
  search(query: string, opts?: { count?: number }): Promise<SearchResult[]>;
  fetchPermitted(url: string): Promise<FetchedPage>;
}

export type ProviderErrorCode =
  | 'not_configured'
  | 'auth'
  | 'payment'
  | 'not_permitted'
  | 'rate_limited'
  | 'timeout'
  | 'upstream'
  | 'invalid_url'
  | 'bad_response';

/** Messages are user-safe: never include keys, request bodies or raw upstream payloads. */
export class ProviderError extends Error {
  constructor(
    public code: ProviderErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Run fn over items with at most `limit` in flight; results keep input order. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
