import { z } from 'zod';
import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { recomputeHotel } from '@/lib/db/ingest';
import { ApiError, parseBody, route, uuidParam } from '@/lib/http';

const opt = (s: z.ZodString) => s.trim().max(300).optional().or(z.literal('').transform(() => undefined));
const body = z
  .object({ name: opt(z.string()), title: opt(z.string()), email: opt(z.string().email()), linkedinUrl: opt(z.string().url().regex(/^https?:\/\//i)), contactRouteUrl: opt(z.string().url().regex(/^https?:\/\//i)) })
  .refine((v) => v.name || v.email || v.linkedinUrl || v.contactRouteUrl, 'Provide at least a name, email, LinkedIn URL or contact URL.');

// A human-entered contact. Marked origin=manual; research never overwrites it.
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const hotelId = uuidParam((await params).id);
  const v = await parseBody(req, body);
  const sql = getSql();
  const [hotel] = await sql`select provenance from hotels where workspace_id = ${access.workspace.id} and id = ${hotelId}`;
  if (!hotel) throw new ApiError(404, 'not_found', 'Hotel not found.');
  const key = `manual:${(v.name ?? '').toLowerCase()}|${(v.email ?? '').toLowerCase()}|${v.contactRouteUrl ?? v.linkedinUrl ?? ''}`;
  await sql`
    insert into contacts (workspace_id, hotel_id, name, title, email, linkedin_url, contact_route_url, verification_state, origin, provenance, dedupe_key)
    values (${access.workspace.id}, ${hotelId}, ${v.name ?? null}, ${v.title ?? null}, ${v.email ?? null}, ${v.linkedinUrl ?? null},
      ${v.contactRouteUrl ?? null}, 'unverified', 'manual', ${hotel.provenance}, ${key})
    on conflict (workspace_id, hotel_id, dedupe_key) do update set title = excluded.title, checked_at = now()`;
  await audit(access.workspace.id, access.user.id, 'contact.manual_add', 'hotels', hotelId);
  await recomputeHotel(sql, access.workspace.id, hotelId);
  return Response.json({ ok: true });
});
