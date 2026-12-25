// Default source registry per workspace. In demo workspaces everything except live
// String research is synthetic; in private workspaces competitor sources are manual-only
// until Nappr confirms an authorized feed.
import { SOURCE_CODES, type Provenance, type SourceRole } from '../../types/domain';
import type { Sql } from './client';

const S = SOURCE_CODES;
const DEFAULTS: { code: string; name: string; role: SourceRole; note: string }[] = [
  { code: S.suppliedInventory, name: 'Supplied partner inventory (HotelsByDay feed)', role: 'supplied_inventory', note: 'Partner-sourced observations incl. some BYHOURS supply. Not proof of complete Nappr coverage, direct status or Nappr retail prices.' },
  { code: S.dayuse, name: 'Dayuse', role: 'competitor', note: 'Manual/CSV observations only; automated collection not authorized.' },
  { code: S.hotelsbyday, name: 'HotelsByDay', role: 'competitor', note: 'Also a Nappr partner. Manual/CSV observations only.' },
  { code: S.byhours, name: 'BYHOURS', role: 'competitor', note: 'Also a Nappr partner. Manual/CSV observations only.' },
  { code: S.daybreak, name: 'DayBreakHotels', role: 'competitor', note: 'Manual/CSV observations only.' },
  { code: S.resortpass, name: 'ResortPass (room offerings)', role: 'competitor', note: 'Room offerings only. Manual/CSV observations only.' },
  { code: S.direct, name: 'Direct hotel day-use sites', role: 'direct', note: 'Manual/CSV observations of hotel-operated day-use offers.' },
  { code: S.research, name: 'String public-source research', role: 'research', note: 'Open-ended web research; never complete coverage.' },
];

export async function ensureDefaultSources(sql: Sql, workspaceId: string, mode: 'demo' | 'private') {
  for (const d of DEFAULTS) {
    const provenance: Provenance =
      d.role === 'research' ? 'public' : mode === 'demo' ? 'synthetic' : d.role === 'supplied_inventory' ? 'private_partner' : 'public';
    const permission = d.role === 'research' || d.role === 'supplied_inventory' ? 'permitted' : 'manual_only';
    await sql`
      insert into sources (workspace_id, code, name, role, provenance, permission_state, coverage_notes)
      values (${workspaceId}, ${d.code}, ${d.name}, ${d.role}, ${provenance}, ${permission}, ${d.note})
      on conflict (workspace_id, code) do nothing`;
  }
}
