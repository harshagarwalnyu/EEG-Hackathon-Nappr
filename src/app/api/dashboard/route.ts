import { getAccess } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { dashboard } from '@/lib/db/queries';
import { route } from '@/lib/http';

export const GET = route(async () => Response.json(await dashboard(getSql(), (await getAccess()).workspace.id)));
