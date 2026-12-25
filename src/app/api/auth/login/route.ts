import { login, requireSameOrigin } from '@/lib/auth';
import { parseBody, route } from '@/lib/http';
import { loginBody } from '@/types/api';

export const POST = route(async (req) => {
  requireSameOrigin(req);
  const { email, password } = await parseBody(req, loginBody);
  await login(email, password);
  return new Response(null, { status: 204 });
});
