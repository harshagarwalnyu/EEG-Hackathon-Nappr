import { logout, requireSameOrigin } from '@/lib/auth';
import { route } from '@/lib/http';

export const POST = route(async (req) => {
  requireSameOrigin(req);
  await logout();
  return new Response(null, { status: 204 });
});
