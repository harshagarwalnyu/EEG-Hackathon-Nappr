// Destination restrictions applied before ANY page retrieval,
// even though String performs the request from its own network.
import { ProviderError } from './provider';

// Platforms whose pages we must not collect automatically: competitors/partners without an
// authorized feed, and login-walled professional/social networks. Search snippets that mention
// them remain provisional evidence; their pages are never fetched.
const NO_AUTOMATED_FETCH = [
  'dayuse.com', 'hotelsbyday.com', 'byhours.com', 'daybreakhotels.com', 'resortpass.com',
  'linkedin.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
];

const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** Throws ProviderError('invalid_url') unless url is a public http(s) destination. Returns the parsed URL. */
export function assertPublicHttpUrl(raw: string): URL {
  const bad = (why: string) => new ProviderError('invalid_url', `URL rejected: ${why}`);
  if (typeof raw !== 'string' || raw.length > 2000) throw bad('missing or too long');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad('not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('only http(s) is allowed');
  if (u.username || u.password) throw bad('credentials in URL');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // WHATWG URL parsing already canonicalizes decimal/hex/octal IPv4 forms to dotted quads.
  if (host.startsWith('[')) throw bad('IPv6 literals are not allowed'); // ponytail: blanket v6-literal ban; hotel sites use names
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && PRIVATE_V4.some((r) => r.test(host))) throw bad('private or loopback address');
  if (host === 'localhost' || !host.includes('.') || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) throw bad('local hostname');
  return u;
}

export function hostOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** False for hosts where automated page retrieval is not authorized. */
export function isAutomatedFetchAllowed(host: string | null): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^www\./, '');
  return !NO_AUTOMATED_FETCH.some((d) => h === d || h.endsWith('.' + d));
}
