// Lead scoring. Deterministic and auditable; a prioritization heuristic, not a conversion probability.
import {
  MARKET_LABELS,
  PRIORITY_MARKETS,
  SCORE_WEIGHTS,
  type ComponentScore,
  type HotelResearch,
  type LeadScore,
  type Market,
  type SourceRole,
  type VerificationState,
} from '../../types/domain';
import { nearestDemandCenter } from './markets';

export interface ScoreInput {
  hotel: { market: Market; address: string | null; latitude: number | null; longitude: number | null; research: HotelResearch | null };
  listings: { sourceCode: string; sourceRole: SourceRole; productType: 'day_room' | 'other' | 'unknown' }[];
  contacts: {
    name: string | null;
    title: string | null;
    email: string | null;
    contactRouteUrl: string | null;
    verificationState: VerificationState;
    evidenceIds: string[];
  }[];
}

const RELEVANT_TITLE = /general manager|\bgm\b|hotel manager|managing director|sales|revenue|distribution|commercial|partnership|owner|e-?commerce/i;
const unknown = (reason: string): ComponentScore => ({ score: null, reason, evidenceIds: [] });

function dayUse({ hotel, listings }: ScoreInput): ComponentScore {
  const r = hotel.research?.dayUse;
  const dayRoom = listings.filter((l) => l.productType !== 'other');
  const direct = dayRoom.filter((l) => l.sourceRole === 'direct');
  const platforms = dayRoom.filter((l) => l.sourceRole === 'competitor' || l.sourceRole === 'supplied_inventory');
  const codes = (ls: typeof listings) => [...new Set(ls.map((l) => l.sourceCode))].join(', ');
  if (r?.level === 'direct' && r.evidenceIds.length) return { score: 100, reason: 'Direct day-use offer confirmed by research evidence', evidenceIds: r.evidenceIds };
  if (direct.length) return { score: 100, reason: `Direct day-use offer observed (${codes(direct)})`, evidenceIds: [] };
  if (platforms.length) return { score: 85, reason: `Day-use listing observed on ${codes(platforms)}`, evidenceIds: [] };
  if (r?.level === 'listed' && r.evidenceIds.length) return { score: 85, reason: 'Day-use platform listing found by research', evidenceIds: r.evidenceIds };
  if (r?.level === 'indirect' && r.evidenceIds.length) return { score: 50, reason: 'Indirect evidence of day-use receptiveness', evidenceIds: r.evidenceIds };
  if (dayRoom.some((l) => l.sourceRole === 'research')) return { score: 50, reason: 'Day-use mention in public search results (provisional, not a verified listing)', evidenceIds: [] };
  if (r?.level === 'negative' && r.evidenceIds.length) return { score: 0, reason: 'Documented evidence the hotel does not offer day use', evidenceIds: r.evidenceIds };
  return unknown('No day-use evidence yet');
}

function location({ hotel }: ScoreInput): ComponentScore {
  const r = hotel.research?.location;
  const ev = r?.evidenceIds ?? [];
  if (hotel.latitude != null && hotel.longitude != null) {
    const n = nearestDemandCenter(hotel.latitude, hotel.longitude);
    if (n.withinRadius) return { score: 100, reason: `${n.distanceKm.toFixed(1)} km from ${n.center.name} (${MARKET_LABELS[n.center.market]})`, evidenceIds: ev };
  }
  if (r?.level === 'near_demand_center' && ev.length) return { score: 100, reason: 'Research evidence places the hotel near a prioritized demand center', evidenceIds: ev };
  if (r?.level === 'less_relevant' && ev.length) return { score: 20, reason: 'Documented less relevant location', evidenceIds: ev };
  const prioritized = (PRIORITY_MARKETS as readonly string[]).includes(hotel.market);
  if (prioritized && (hotel.address || (r?.level === 'in_market' && ev.length))) return { score: 80, reason: `In prioritized market ${MARKET_LABELS[hotel.market]} with a known address`, evidenceIds: ev };
  if (hotel.address || hotel.latitude != null) return { score: 50, reason: 'NYC location outside the prioritized markets', evidenceIds: ev };
  return unknown('Location not verified (no address or coordinates)');
}

function access({ hotel, contacts }: ScoreInput): ComponentScore {
  const usable = contacts.filter((c) => c.verificationState !== 'unverified');
  const leaders = usable.filter((c) => c.name && c.title && RELEVANT_TITLE.test(c.title));
  const withEmail = leaders.find((c) => c.email && c.verificationState === 'sourced');
  if (withEmail) return { score: 100, reason: `Named ${withEmail.title} with a sourced business email`, evidenceIds: withEmail.evidenceIds };
  if (leaders[0]) return { score: 80, reason: `Named ${leaders[0].title}; no sourced direct email`, evidenceIds: leaders[0].evidenceIds };
  const route = usable.find((c) => (c.contactRouteUrl || c.email) && c.verificationState === 'sourced');
  if (route) return { score: 80, reason: 'Sourced sales/business contact route (no named decision-maker)', evidenceIds: route.evidenceIds };
  const r = hotel.research?.access;
  if (usable.length || (r?.level === 'local' && r.evidenceIds.length)) return { score: 50, reason: 'Local management structure or contact route established', evidenceIds: usable[0]?.evidenceIds ?? r?.evidenceIds ?? [] };
  if (r?.level === 'centralized' && r.evidenceIds.length) return { score: 20, reason: 'Documented centralized decision path', evidenceIds: r.evidenceIds };
  return unknown('No decision-maker or contact route established yet');
}

export function scoreLead(input: ScoreInput): LeadScore {
  const components = { dayUse: dayUse(input), location: location(input), access: access(input) };
  let weighted = 0;
  let coverage = 0;
  for (const k of ['dayUse', 'location', 'access'] as const) {
    const s = components[k].score;
    if (s == null) continue;
    weighted += SCORE_WEIGHTS[k] * s;
    coverage += SCORE_WEIGHTS[k];
  }
  return {
    score: coverage ? Math.round((weighted / coverage) * 10) / 10 : null,
    coverage: Math.round(coverage * 100) / 100,
    components,
  };
}
