// Strict runtime schemas for LLM output plus the grounding checks applied to EVERY output,
// live or fixture: evidence refs must resolve to evidence of the current run, and contact
// details / names / URLs must literally appear in the cited evidence (no guessed patterns).
import { z } from 'zod';
import type { HotelResearch, VerificationState } from '../../types/domain';
import { assertPublicHttpUrl } from '../sources/fetch-guard';
import { LlmError, type LlmClient } from './llm';
import type { EvidenceItem, Task, TaskInput } from './prompts';

const refs = z.array(z.string());
const str = z.string().nullable();
const num = z.number().nullable();

export const discoveryRaw = z.strictObject({
  candidates: z.array(
    z.strictObject({
      name: z.string(),
      address: str,
      brand: str,
      hotelClass: num,
      guestRating: num,
      guestRatingScale: num,
      dayUse: z.enum(['direct', 'listed', 'indirect', 'none_found']),
      platform: str,
      listingUrl: str,
      identityRefs: refs,
      dayUseRefs: refs,
    }),
  ),
});
export const researchRaw = z.strictObject({
  facts: z.array(z.strictObject({ text: z.string(), refs })),
  contacts: z.array(z.strictObject({ name: str, title: str, email: str, linkedinUrl: str, contactRouteUrl: str, refs })),
  dayUse: z.strictObject({ level: z.enum(['direct', 'listed', 'indirect', 'negative', 'unknown']), refs }),
  location: z.strictObject({ level: z.enum(['near_demand_center', 'in_market', 'other_nyc', 'less_relevant', 'unknown']), refs }),
  access: z.strictObject({ level: z.enum(['local', 'centralized', 'unknown']), refs }),
  limitations: z.array(z.string()),
});
export const outreachRaw = z.strictObject({ subject: z.string(), body: z.string(), refs });
export const RAW_SCHEMAS = { discovery: discoveryRaw, research: researchRaw, outreach: outreachRaw } satisfies Record<Task, z.ZodType>;

export interface Candidate {
  name: string;
  address: string | null;
  brand: string | null;
  hotelClass: number | null;
  guestRating: number | null;
  guestRatingScale: number | null;
  dayUse: 'direct' | 'listed' | 'indirect' | 'none_found';
  platform: string | null;
  listingUrl: string | null;
  identityEvidenceIds: string[];
  dayUseEvidenceIds: string[];
}
export interface ValidContact {
  name: string | null;
  title: string | null;
  email: string | null;
  linkedinUrl: string | null;
  contactRouteUrl: string | null;
  verificationState: VerificationState;
  evidenceIds: string[];
}
export interface ResearchOutput {
  research: Omit<HotelResearch, 'researchedAt' | 'runId'>;
  contacts: ValidContact[];
}

// ---- grounding helpers ----
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
class Grounding {
  private byRef: Map<string, EvidenceItem>;
  constructor(evidence: EvidenceItem[]) {
    this.byRef = new Map(evidence.map((e) => [e.ref.toUpperCase(), e]));
  }
  /** Evidence items for the refs that exist; unknown refs are dropped. */
  resolve(r: string[]): EvidenceItem[] {
    return [...new Set(r.map((x) => x.trim().toUpperCase()))].map((x) => this.byRef.get(x)).filter((e): e is EvidenceItem => !!e);
  }
}
const ids = (items: EvidenceItem[]) => items.map((e) => e.id);
const haystack = (items: EvidenceItem[]) => norm(items.map((e) => `${e.title ?? ''}\n${e.text}\n${e.url ?? ''}`).join('\n'));
/** value is kept only if it appears verbatim (case/whitespace-insensitive) in the cited evidence. */
/** True when v occurs in hay as a whole token: "es@hotel.com" must not match inside "sales@hotel.com", nor "Jo" inside "John". */
function occursBounded(hay: string, v: string): boolean {
  for (let i = hay.indexOf(v); i !== -1; i = hay.indexOf(v, i + 1)) {
    const before = hay[i - 1];
    const after = hay[i + v.length];
    const afterNext = hay[i + v.length + 1];
    const okBefore = before === undefined || !/[a-z0-9._%+@-]/.test(before);
    const okAfter = after === undefined || (!/[a-z0-9@_-]/.test(after) && !(after === '.' && afterNext !== undefined && /[a-z0-9]/.test(afterNext)));
    if (okBefore && okAfter) return true;
  }
  return false;
}
const literal = (value: string | null, hay: string) => (value && norm(value).length > 1 && occursBounded(hay, norm(value)) ? value.trim() : null);
const clean = (s: string | null, max: number) => (s && s.trim() ? s.trim().slice(0, max) : null);
function publicUrl(u: string | null): string | null {
  try {
    return u ? assertPublicHttpUrl(u.trim()).toString() : null;
  } catch {
    return null;
  }
}
const NAME_STOP = new Set(['the', 'hotel', 'hotels', 'and', 'new', 'york', 'nyc', 'inn', 'suites']);

function malformed(task: Task, raw: unknown, schema: z.ZodType): never | unknown {
  const r = schema.safeParse(raw);
  if (!r.success) throw new LlmError('malformed_output', `The ${task} model output did not match the required schema`);
  return r.data;
}

export function parseDiscovery(raw: unknown, evidence: EvidenceItem[], limit: number): Candidate[] {
  const data = malformed('discovery', raw, discoveryRaw) as z.infer<typeof discoveryRaw>;
  const g = new Grounding(evidence);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const c of data.candidates) {
    const identity = g.resolve(c.identityRefs);
    const name = clean(c.name, 160);
    if (!name || !identity.length) continue; // no grounded identity -> not a candidate
    const hay = haystack(identity);
    // Every distinctive word of the name must appear in the cited evidence.
    const tokens = (norm(name).match(/[a-z0-9]{3,}/g) ?? []).filter((t) => !NAME_STOP.has(t));
    if (!tokens.every((t) => hay.includes(t))) continue;
    if (seen.has(norm(name))) continue;
    seen.add(norm(name));
    const dayUseEv = c.dayUse === 'none_found' ? [] : g.resolve(c.dayUseRefs);
    const listingUrl = publicUrl(c.listingUrl);
    const streetNo = /^\s*(\d+)/.exec(c.address ?? '')?.[1];
    const scaleOk = c.guestRating != null && c.guestRatingScale != null && c.guestRatingScale > 0 && c.guestRating >= 0 && c.guestRating <= c.guestRatingScale;
    out.push({
      name,
      // ponytail: address is grounded by its street number only (formats vary: "St" vs "Street")
      address: streetNo && hay.includes(streetNo) ? clean(c.address, 240) : null,
      brand: literal(clean(c.brand, 80), hay),
      hotelClass: c.hotelClass != null && c.hotelClass >= 0 && c.hotelClass <= 5 ? c.hotelClass : null,
      guestRating: scaleOk ? c.guestRating : null,
      guestRatingScale: scaleOk ? c.guestRatingScale : null,
      dayUse: dayUseEv.length ? c.dayUse : 'none_found',
      platform: dayUseEv.length ? clean(c.platform, 60) : null,
      // only a URL that IS one of the cited evidence URLs; never a model-composed URL
      listingUrl: listingUrl && [...identity, ...dayUseEv].some((e) => e.url === listingUrl || e.url === c.listingUrl) ? listingUrl : null,
      identityEvidenceIds: ids(identity),
      dayUseEvidenceIds: ids(dayUseEv),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function parseResearch(raw: unknown, evidence: EvidenceItem[]): ResearchOutput {
  const data = malformed('research', raw, researchRaw) as z.infer<typeof researchRaw>;
  const g = new Grounding(evidence);
  const indicator = <L extends string>(x: { level: L; refs: string[] }): { level: L | 'unknown'; evidenceIds: string[] } => {
    const ev = g.resolve(x.refs);
    return ev.length && x.level !== 'unknown' ? { level: x.level, evidenceIds: ids(ev) } : { level: 'unknown', evidenceIds: [] };
  };
  const contacts: ValidContact[] = [];
  for (const c of data.contacts) {
    const ev = g.resolve(c.refs);
    if (!ev.length) continue;
    const hay = haystack(ev);
    const name = literal(clean(c.name, 120), hay);
    // Details attributed to a named person must appear in the SAME evidence item as the name,
    // so a name from one page and an unrelated email from another are never merged.
    const personal = name ? ev.map((e) => haystack([e])).filter((h) => literal(name, h)) : [hay];
    const withPerson = (v: string | null) => personal.map((h) => literal(v, h)).find(Boolean) ?? null;
    const email = withPerson(c.email);
    const linkedin = withPerson(c.linkedinUrl);
    const route = literal(c.contactRouteUrl, hay);
    const contact: ValidContact = {
      name,
      title: name ? withPerson(clean(c.title, 120)) : null,
      email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.toLowerCase() : null,
      linkedinUrl: linkedin && /^https:\/\/([a-z]+\.)?linkedin\.com\//i.test(linkedin) ? linkedin : null,
      contactRouteUrl: publicUrl(route),
      // a sourced detail is one found on a fetched page; snippet-only support stays provisional
      verificationState: ev.every((e) => e.verification === 'sourced') ? 'sourced' : 'provisional',
      evidenceIds: ids(ev),
    };
    if (contact.name || contact.email || contact.linkedinUrl || contact.contactRouteUrl) contacts.push(contact);
  }
  return {
    research: {
      dayUse: indicator(data.dayUse),
      location: indicator(data.location),
      access: indicator(data.access),
      facts: data.facts
        .map((f) => ({ text: f.text.trim().slice(0, 400), evidenceIds: ids(g.resolve(f.refs)) }))
        .filter((f) => f.text && f.evidenceIds.length)
        .slice(0, 12),
      limitations: data.limitations.map((l) => l.trim().slice(0, 300)).filter(Boolean).slice(0, 8),
    },
    contacts: contacts.slice(0, 8),
  };
}

export function parseOutreach(raw: unknown, evidence: EvidenceItem[]): { subject: string; body: string; evidenceIds: string[] } {
  const data = malformed('outreach', raw, outreachRaw) as z.infer<typeof outreachRaw>;
  const subject = data.subject.replace(/\s+/g, ' ').trim().slice(0, 200);
  const body = data.body.trim().slice(0, 4000);
  if (!subject || !body) throw new LlmError('malformed_output', 'The outreach draft was empty');
  // Deterministic guard for the hard content rules: no prices, no unfilled placeholders.
  if (/[$€£]\s?\d|\d+\s?%|\[[A-Za-z ]+\]/.test(body)) throw new LlmError('malformed_output', 'The outreach draft contained pricing or placeholders and was discarded');
  return { subject, body, evidenceIds: ids(new Grounding(evidence).resolve(data.refs)) };
}

// ---- task wrappers: call the model, then validate + ground ----
export const extractCandidates = async (llm: LlmClient, input: TaskInput & { marketLabel: string; limit: number }) =>
  parseDiscovery(await llm.complete('discovery', input), input.evidence, input.limit);
export const researchHotel = async (llm: LlmClient, input: TaskInput) => parseResearch(await llm.complete('research', input), input.evidence);
export const draftOutreach = async (llm: LlmClient, input: TaskInput) => parseOutreach(await llm.complete('outreach', input), input.evidence);
