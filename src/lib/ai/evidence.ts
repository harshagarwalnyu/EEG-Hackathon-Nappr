// Shared retrieval step for discovery and hotel research: bounded searches, permitted page
// fetches, and evidence rows persisted BEFORE any model conclusion is applied.
import { LIMITS } from '../env';
import type { JobContext } from '../../types/contracts';
import { assertPublicHttpUrl, hostOf, isAutomatedFetchAllowed } from '../sources/fetch-guard';
import { mapPool, ProviderError, type FetchedPage, type ResearchProvider, type SearchResult } from '../sources/provider';
import { LlmError } from './llm';
import type { EvidenceItem } from './prompts';

export interface Collected {
  items: EvidenceItem[];
  counts: { queries: number; searchesFailed: number; searchResults: number; pagesFetched: number; fetchesFailed: number; fetchesSkipped: number };
  failures: string[]; // safe, user-facing
  deadlineHit: boolean;
}

/** User-safe text for an error; unknown errors are not echoed. */
export function safeMessage(e: unknown): string {
  return e instanceof ProviderError || e instanceof LlmError ? e.message : 'Unexpected error';
}

export async function collectEvidence(
  ctx: JobContext,
  provider: ResearchProvider,
  opts: { queries: string[]; perQuery: number; maxResults: number; maxFetch: number; hotelId: string | null },
): Promise<Collected> {
  const { sql, run } = ctx;
  const queries = opts.queries.slice(0, LIMITS.maxQueriesPerRun);
  const failures: string[] = [];
  let deadlineHit = false;
  const expired = () => Date.now() >= ctx.deadlineAt && (deadlineHit = true);

  const searched = await mapPool(queries, LIMITS.maxConcurrentExternalCalls, async (q) => {
    if (expired()) throw new ProviderError('timeout', 'Job deadline reached before this search started');
    return provider.search(q, { count: opts.perQuery });
  });
  const failed = searched.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
  for (const f of failed) failures.push(`search: ${safeMessage(f.reason)}`);
  if (failed.length === searched.length) throw failed[0]?.reason ?? new ProviderError('upstream', 'No search could be run');

  // Dedupe across queries, keep provider order.
  const byKey = new Map<string, SearchResult>();
  for (const s of searched) {
    if (s.status !== 'fulfilled') continue;
    for (const r of s.value) {
      const key = (r.url ?? r.fetchUrl ?? r.title).replace(/#.*$/, '').replace(/\/$/, '');
      if (!byKey.has(key)) byKey.set(key, r);
    }
  }
  const results = [...byKey.values()].slice(0, opts.maxResults);
  await ctx.event('search', failed.length ? 'warn' : 'ok', `${searched.length - failed.length} of ${searched.length} searches succeeded; ${results.length} distinct results`);

  // Fetch only pages we are allowed to collect automatically.
  const fetchable = results.filter((r) => {
    try {
      return !!r.fetchUrl && isAutomatedFetchAllowed(r.host) && !!assertPublicHttpUrl(r.fetchUrl);
    } catch {
      return false;
    }
  });
  const targets = fetchable.slice(0, opts.maxFetch);
  const pages = new Map<SearchResult, FetchedPage>();
  let fetchesFailed = 0;
  let fetchesSkipped = results.length - fetchable.length;
  const fetched = await mapPool(targets, LIMITS.maxConcurrentExternalCalls, async (r) => {
    if (expired()) throw new ProviderError('timeout', 'Job deadline reached before this fetch started');
    return provider.fetchPermitted(r.fetchUrl!);
  });
  const seenFinal = new Set<string>();
  fetched.forEach((f, i) => {
    if (f.status === 'rejected') {
      fetchesFailed++;
      failures.push(`fetch: ${safeMessage(f.reason)}`);
    } else if (!isAutomatedFetchAllowed(hostOf(f.value.url)) || seenFinal.has(f.value.url)) fetchesSkipped++; // redirect landed somewhere we may not collect, or a duplicate
    else {
      seenFinal.add(f.value.url);
      pages.set(targets[i], f.value);
    }
  });
  if (targets.length) await ctx.event('fetch', fetchesFailed ? 'warn' : 'ok', `${pages.size} of ${targets.length} pages retrieved; ${fetchesSkipped} results not eligible for automated retrieval`);

  // Persist evidence first; fetched pages are 'sourced', bare search snippets 'provisional'.
  const [source] = await sql`select id from sources where workspace_id = ${run.workspaceId} and code = 'string_research'`;
  if (!source) throw new ProviderError('not_configured', 'The string_research source is missing for this workspace');
  const items: EvidenceItem[] = [];
  const ordered = [...results.filter((r) => pages.has(r)), ...results.filter((r) => !pages.has(r) && r.excerpt)];
  for (const r of ordered) {
    const page = pages.get(r);
    const url = page?.url ?? r.url;
    const title = (page?.title ?? r.title).slice(0, 300) + (url ? '' : r.host ? ` (${r.host})` : '');
    const text = page?.text ?? r.excerpt;
    const verification = page ? 'sourced' : 'provisional';
    // ponytail: stored excerpt is the first 1200 chars of the page, not the passage a claim cites; store per-claim quotes if reviewers need them
    const [row] = await sql`
      insert into evidence (workspace_id, source_id, run_id, hotel_id, url, title, excerpt, observed_at, verification_state, provenance)
      values (${run.workspaceId}, ${source.id}, ${run.id}, ${opts.hotelId}, ${url}, ${title}, ${text.slice(0, 1200)},
              ${page?.observedAt ?? r.observedAt}, ${verification}, ${page?.provenance ?? r.provenance})
      returning id`;
    items.push({ id: row.id, ref: `E${items.length + 1}`, url, title, text, verification });
  }
  await ctx.event('evidence', 'ok', `${items.length} evidence items stored (${pages.size} fetched pages, ${items.length - pages.size} search snippets)`);
  return {
    items,
    counts: { queries: queries.length, searchesFailed: failed.length, searchResults: results.length, pagesFetched: pages.size, fetchesFailed, fetchesSkipped },
    failures,
    deadlineHit,
  };
}
