// Deterministic stand-in for Claude in demo mode and tests. It "reads" only the evidence it
// is given, recognising fixture pages by URL, and answers in the same raw shape the live
// model must produce - so the same schema + grounding validation runs on its output.
import { fixturePageByUrl, type FixturePage } from '../sources/fixture-provider';
import type { LlmClient } from './llm';
import type { EvidenceItem, TaskInput } from './prompts';

type Seen = { e: EvidenceItem; page: FixturePage };

function recognise(evidence: EvidenceItem[]): Seen[] {
  return evidence.flatMap((e) => {
    const page = fixturePageByUrl(e.url);
    return page ? [{ e, page }] : [];
  });
}
const refsOf = (seen: Seen[], kind?: FixturePage['kind']) => seen.filter((s) => !kind || s.page.kind === kind).map((s) => s.e.ref);

export function createFixtureLlm(): LlmClient {
  return {
    mode: 'fixture',
    async complete(task, input: TaskInput) {
      const seen = recognise(input.evidence);
      if (task === 'discovery') {
        const byHotel = new Map<string, Seen[]>();
        for (const s of seen) byHotel.set(s.page.hotel.key, [...(byHotel.get(s.page.hotel.key) ?? []), s]);
        return {
          candidates: [...byHotel.values()].map((group) => {
            const h = group[0].page.hotel;
            const dayUse = group.find((s) => s.page.kind === 'day_use');
            const level = dayUse ? h.profile.dayUse : 'unknown';
            return {
              name: h.name,
              address: h.address,
              brand: h.brand,
              hotelClass: h.class,
              guestRating: h.rating,
              guestRatingScale: h.ratingScale,
              dayUse: level === 'unknown' ? 'none_found' : level,
              platform: level === 'direct' ? 'hotel website' : level === 'listed' ? 'CityDayRooms (synthetic)' : null,
              listingUrl: dayUse && level !== 'indirect' ? dayUse.page.url : null,
              identityRefs: refsOf(group),
              dayUseRefs: refsOf(group, 'day_use'),
            };
          }),
        };
      }
      // research + outreach concern one hotel: use only that hotel's pages
      const mine = seen.filter((s) => s.page.hotel.name === input.hotel?.name);
      const h = mine[0]?.page.hotel;
      if (task === 'research') {
        const official = refsOf(mine, 'official');
        const dayUse = refsOf(mine, 'day_use');
        const team = mine.find((s) => s.page.kind === 'team');
        const site = `https://${h?.profile.slug}.example`;
        const route = h?.profile.access === 'centralized' ? `https://${h.profile.slug.split('-')[0]}-hotels.example/partnerships` : `${site}/contact`;
        return {
          facts: h && official.length ? [{ text: `${h.name} is a ${h.class}-star hotel at ${h.address}, close to ${h.profile.nearby}.`, refs: official }] : [],
          contacts: h && team ? [{ name: h.profile.contact?.name ?? null, title: h.profile.contact?.title ?? null, email: h.profile.contact?.email ?? null, linkedinUrl: null, contactRouteUrl: route, refs: [team.e.ref] }] : [],
          dayUse: { level: h && dayUse.length ? h.profile.dayUse : 'unknown', refs: dayUse },
          location: { level: official.length ? 'near_demand_center' : 'unknown', refs: official },
          access: { level: h && team ? h.profile.access : 'unknown', refs: team ? [team.e.ref] : [] },
          limitations: ['Synthetic fixture research: demonstrates the workflow, not real-world evidence.'],
        };
      }
      const fact = h ? ` I noticed ${h.name} is close to ${h.profile.nearby}, which is where many of our daytime guests look for a room.` : '';
      const name = input.hotel?.name ?? 'your hotel';
      return {
        subject: `Daytime room bookings at ${name}`,
        body: `${input.contact ? `Hello ${input.contact.name},` : 'Hello,'}\n\nI'm writing from the partnerships team at Nappr, a platform for booking hotel rooms for daytime use.${fact}\n\nWe are building direct relationships with a small number of New York hotels and I would welcome a short call to explore whether listing day-use rooms directly with Nappr could work for ${name}.\n\nWould you have 15 minutes in the coming weeks?\n\nBest regards,\nNappr Partnerships`,
        refs: refsOf(mine, 'official').slice(0, 2),
      };
    },
  };
}
