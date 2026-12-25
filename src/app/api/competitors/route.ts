import { z } from 'zod';
import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { competitors } from '@/lib/db/queries';
import { parseQuery, route } from '@/lib/http';
import { MARKETS } from '@/types/domain';

const blank = (v: unknown) => (v === '' ? undefined : v);
const query = z.object({
  source: z.preprocess(blank, z.string().max(40).optional()),
  market: z.preprocess(blank, z.enum(MARKETS).optional()),
  date: z.preprocess(blank, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
});

export const GET = route(async (req) => {
  const access = await getAccess();
  return Response.json(await competitors(getSql(), access.workspace.id, parseQuery(req, query)));
});
