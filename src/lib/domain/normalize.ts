// Deterministic text / geo / time normalization used by matching, CSV parsing and diffing.

function clean(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Case, punctuation, accents, whitespace; leading "the" dropped. */
export function normalizeName(s: string): string {
  return clean(s).replace(/^the /, '');
}

const ADDR: Record<string, string> = {
  street: 'st', avenue: 'ave', av: 'ave', boulevard: 'blvd', road: 'rd', drive: 'dr', place: 'pl', lane: 'ln',
  court: 'ct', square: 'sq', parkway: 'pkwy', highway: 'hwy', plaza: 'plz', west: 'w', east: 'e', north: 'n', south: 's',
  first: '1', second: '2', third: '3', fourth: '4', fifth: '5', sixth: '6', seventh: '7', eighth: '8', ninth: '9',
  tenth: '10', eleventh: '11', twelfth: '12',
};
const TRAILING_NOISE = new Set(['ny', 'nyc', 'usa', 'us']);

/**
 * Street line only: abbreviations, directions and ordinals canonicalized; unit, city, state and zip dropped.
 * ponytail: US/NYC-style addresses only; swap for a real address parser if coverage goes global.
 */
export function normalizeAddress(s: string | null | undefined): string | null {
  if (!s) return null;
  const tokens = clean(s.split(',')[0])
    .replace(/\b(suite|ste|apt|unit|floor|fl)\s+\w+$/, '')
    .split(' ')
    .filter(Boolean)
    .map((t) => ADDR[t] ?? t.replace(/^(\d+)(st|nd|rd|th)$/, '$1'));
  // no commas in the input: strip trailing zip / state / "new york"
  for (;;) {
    const n = tokens.length;
    if (n > 3 && (/^\d{5}$/.test(tokens[n - 1]) || TRAILING_NOISE.has(tokens[n - 1]))) tokens.pop();
    else if (n > 4 && tokens[n - 2] === 'new' && tokens[n - 1] === 'york') tokens.splice(n - 2, 2);
    else break;
  }
  return tokens.join(' ') || null;
}

/** Trailing 5-digit US zip, if the address ends with one. */
export function extractZip(s: string | null | undefined): string | null {
  return s?.match(/\b(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:usa|us|united states))?\s*$/i)?.[1] ?? null;
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const GENERIC = new Set(['hotel', 'hotels', 'the', 'and', 'at', 'by', 'of', 'a', 'nyc', 'ny', 'new', 'york']);
function nameTokens(s: string): string[] {
  const all = [...new Set(normalizeName(s).split(' ').filter(Boolean))];
  const core = all.filter((t) => !GENERIC.has(t));
  return core.length ? core : all;
}

/**
 * 0..1 token Dice similarity over distinguishing name tokens ("hotel", "the", "new york"… ignored).
 * Tokens of 5+ letters tolerate one typo. A heuristic, not a probability.
 */
export function nameSimilarity(a: string, b: string): number {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (!ta.length || !tb.length) return 0;
  const left = [...tb];
  let hits = 0;
  for (const t of ta) {
    const i = left.findIndex((u) => u === t || (Math.min(t.length, u.length) >= 5 && levenshtein(t, u) <= 1));
    if (i >= 0) {
      hits++;
      left.splice(i, 1);
    }
  }
  return (2 * hits) / (ta.length + tb.length);
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Parse a UTC timestamp. Accepts ISO 8601 with Z/offset, or zone-less "YYYY-MM-DD[ T]HH:MM[:SS]"
 * which is taken as UTC (the supplied feed is UTC). Returns canonical ISO or null if malformed.
 */
export function parseUtc(s: string | null | undefined): string | null {
  const m = s?.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2]}${m[3] ?? 'Z'}`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const NY_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const NY_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
/** Local service date (YYYY-MM-DD) in America/New_York for a UTC instant. */
export const nyServiceDate = (isoUtc: string): string => NY_DATE.format(new Date(isoUtc));
/** e.g. "10:00 AM" in America/New_York. */
export const nyTime = (isoUtc: string): string => NY_TIME.format(new Date(isoUtc));
export const usd = (cents: number): string => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
