// Deterministic SYNTHETIC research provider for demo mode and tests. Pages are composed from
// fixtures/demo/universe.json + fixtures/demo/research/profiles.json; nothing here is real.
// It is only ever selected explicitly (see capability.ts) and never as a fallback for live.
import universe from '../../../fixtures/demo/universe.json';
import profilesFile from '../../../fixtures/demo/research/profiles.json';
import { MARKET_LABELS, type Market } from '../../types/domain';
import { ProviderError, type FetchedPage, type ResearchProvider, type SearchResult } from './provider';

type Level = 'direct' | 'listed' | 'indirect' | 'unknown';
interface Profile {
  slug: string;
  nearby: string;
  dayUse: Level;
  access: 'local' | 'centralized';
  contact: { name: string; title: string; email: string } | null;
}
export type FixtureHotel = (typeof universe.hotels)[number] & { profile: Profile };
export interface FixturePage {
  url: string;
  title: string;
  text: string;
  kind: 'official' | 'day_use' | 'team';
  hotel: FixtureHotel;
}

const TAG = 'Synthetic demo content - not a real property, person or offer.';
const profiles = profilesFile.profiles as Record<string, Profile>;

function pagesFor(h: FixtureHotel): FixturePage[] {
  const p = h.profile;
  const site = `https://${p.slug}.example`;
  const pages: Omit<FixturePage, 'hotel'>[] = [
    {
      kind: 'official',
      url: `${site}/`,
      title: `${h.name} | Official site (synthetic)`,
      text: `# ${h.name}\n\n${h.name} is a ${h.class}-star hotel located at ${h.address}, close to ${p.nearby}. Guest rating: ${h.rating} out of ${h.ratingScale}.${h.brand ? ` Part of the ${h.brand} collection.` : ' Independently operated.'}\n\n${TAG}`,
    },
  ];
  const dayUse: Record<Level, { url: string; title: string; body: string } | null> = {
    direct: { url: `${site}/day-use`, title: `Day-use rooms | ${h.name} (synthetic)`, body: `${h.name} offers day-use rooms bookable directly with the hotel, with daytime check-in from 9am and check-out by 5pm.` },
    listed: { url: `https://citydayrooms.example/hotels/${p.slug}`, title: `Day rooms at ${h.name} - CityDayRooms (synthetic marketplace)`, body: `${h.name} at ${h.address} is listed for daytime room bookings on the CityDayRooms marketplace.` },
    indirect: { url: `https://nyc-hotel-news.example/${p.slug}-flexible-stays`, title: `${h.name} adds flexible-stay packages (synthetic news)`, body: `${h.name} has promoted late check-out and flexible-stay packages for travelers with long layovers.` },
    unknown: null,
  };
  const d = dayUse[p.dayUse];
  if (d) pages.push({ kind: 'day_use', url: d.url, title: d.title, text: `# ${d.title}\n\n${d.body}\n\n${TAG}` });
  const team =
    p.access === 'centralized'
      ? `Partnership and distribution requests for ${h.name} are handled centrally by the ${h.brand ?? 'group'} corporate office. Partnership inquiries: https://${p.slug.split('-')[0]}-hotels.example/partnerships`
      : `${p.contact ? `Leadership team: ${p.contact.name}, ${p.contact.title}. Email: ${p.contact.email}. ` : ''}${h.name} is managed on property. Sales inquiries: ${site}/contact`;
  pages.push({ kind: 'team', url: `${site}/team`, title: `Team and contact | ${h.name} (synthetic)`, text: `# Team and contact - ${h.name}\n\n${team}\n\n${TAG}` });
  return pages.map((pg) => ({ ...pg, hotel: h }));
}

const HOTELS: FixtureHotel[] = universe.hotels.filter((h) => profiles[h.key]).map((h) => ({ ...h, profile: profiles[h.key] }));
const PAGES: FixturePage[] = HOTELS.flatMap(pagesFor);
const BY_URL = new Map(PAGES.map((p) => [p.url, p]));

export function fixturePageByUrl(url: string | null): FixturePage | undefined {
  return url ? BY_URL.get(url) : undefined;
}

export function createFixtureProvider(): ResearchProvider {
  const now = () => new Date().toISOString();
  return {
    mode: 'fixture',
    async search(query, opts): Promise<SearchResult[]> {
      const q = query.toLowerCase();
      // A query naming a hotel (hotel research) returns that hotel's pages; otherwise a query
      // naming a market (discovery) returns public-facing pages for hotels in that market.
      const named = HOTELS.find((h) => q.includes(h.name.toLowerCase()));
      let hits: FixturePage[];
      if (named) hits = PAGES.filter((p) => p.hotel === named);
      else {
        const market = (Object.keys(MARKET_LABELS) as Market[]).find((m) => q.includes(MARKET_LABELS[m].toLowerCase()));
        hits = PAGES.filter((p) => p.hotel.market === market && p.kind !== 'team');
        if (/\bday\b|day-use|dayuse/.test(q)) hits.sort((a, b) => Number(b.kind === 'day_use') - Number(a.kind === 'day_use'));
      }
      return hits.slice(0, opts?.count ?? 8).map((p) => ({
        title: p.title,
        url: p.url,
        fetchUrl: p.url,
        host: new URL(p.url).hostname,
        excerpt: p.text.replace(/^#.*\n\n/, '').slice(0, 220),
        observedAt: now(),
        provenance: 'synthetic',
      }));
    },
    async fetchPermitted(url): Promise<FetchedPage> {
      const p = BY_URL.get(url);
      if (!p) throw new ProviderError('upstream', 'Destination responded with HTTP 404');
      return { url: p.url, title: p.title, text: p.text, observedAt: now(), provenance: 'synthetic' };
    },
  };
}
