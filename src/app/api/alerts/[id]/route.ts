import { audit, requireWrite } from '@/lib/auth';
import { getSql } from '@/lib/db/client';
import { ApiError, parseBody, route, uuidParam } from '@/lib/http';
import { patchAlertBody } from '@/types/api';

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const access = await requireWrite(req);
  const id = uuidParam((await params).id);
  const { state } = await parseBody(req, patchAlertBody);
  const [row] = await getSql()`update alerts set state = ${state} where workspace_id = ${access.workspace.id} and id = ${id} returning id`;
  if (!row) throw new ApiError(404, 'not_found', 'Alert not found.');
  await audit(access.workspace.id, access.user.id, `alert.${state}`, 'alerts', id);
  return Response.json({ ok: true });
});
