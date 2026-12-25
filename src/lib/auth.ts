// Authentication + workspace authorization. The workspace is always derived from the
// session (never from client input) and must match this deployment's APP_MODE, so a
// demo deployment can never serve a private workspace.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { getSql } from './db/client';
import { env } from './env';
import { ApiError } from './http';

export interface Access {
  user: { id: string; email: string; role: 'owner' | 'member' | 'viewer' } | null;
  workspace: { id: string; name: string; mode: 'demo' | 'private' };
  canWrite: boolean;
}

const LOCAL_COOKIE = 'nappr_session';

export function authMode(): 'supabase' | 'local' {
  return env.supabaseUrl() && env.supabaseAnonKey() ? 'supabase' : 'local';
}
/** Local password auth exists for development/E2E only: never in a production build, never on Netlify, never when Supabase is configured. */
function localAuthAllowed() {
  return authMode() === 'local' && process.env.NODE_ENV !== 'production' && !env.onNetlify() && Boolean(env.localAuthPassword()) && Boolean(env.internalJobSecret());
}
const LOCAL_SESSION_MS = 12 * 60 * 60 * 1000;

async function supabase() {
  const store = await cookies();
  return createServerClient(env.supabaseUrl()!, env.supabaseAnonKey()!, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          // auth is server-side only, so the session never needs to be readable by page scripts
          for (const { name, value, options } of list) store.set(name, value, { ...options, httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' });
        } catch {
          // cookies are read-only outside route handlers; session refresh is retried on the next request
        }
      },
    },
  });
}

function sign(userId: string, expiresAt: number) {
  return createHmac('sha256', env.internalJobSecret()!).update(`session:${userId}:${expiresAt}`).digest('hex');
}
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function currentUserId(): Promise<string | null> {
  if (authMode() === 'supabase') {
    const { data } = await (await supabase()).auth.getUser();
    return data.user?.id ?? null;
  }
  if (!localAuthAllowed()) return null;
  const raw = (await cookies()).get(LOCAL_COOKIE)?.value;
  const [userId, exp, mac] = raw?.split('.') ?? [];
  const expiresAt = Number(exp);
  return userId && mac && expiresAt > Date.now() && safeEqual(mac, sign(userId, expiresAt)) ? userId : null;
}

export async function login(email: string, password: string): Promise<void> {
  const denied = new ApiError(401, 'invalid_credentials', 'Email or password is incorrect, or this account is not on the workspace allowlist.');
  if (authMode() === 'supabase') {
    const { error } = await (await supabase()).auth.signInWithPassword({ email, password });
    if (error) throw denied;
    return;
  }
  if (!localAuthAllowed()) {
    throw new ApiError(503, 'auth_not_configured', 'Sign-in is not configured for this deployment.', 'Set the Supabase Auth environment variables.');
  }
  if (!safeEqual(password, env.localAuthPassword()!)) throw denied;
  const [member] = await getSql()`
    select m.user_id from workspace_members m join workspaces w on w.id = m.workspace_id
    where lower(m.email) = ${email.toLowerCase()} and w.mode = ${env.appMode()} limit 1`;
  if (!member) throw denied;
  const expiresAt = Date.now() + LOCAL_SESSION_MS;
  (await cookies()).set(LOCAL_COOKIE, `${member.userId}.${expiresAt}.${sign(member.userId, expiresAt)}`, { httpOnly: true, sameSite: 'lax', path: '/', maxAge: LOCAL_SESSION_MS / 1000 });
}

export async function logout(): Promise<void> {
  if (authMode() === 'supabase') await (await supabase()).auth.signOut();
  else (await cookies()).delete(LOCAL_COOKIE);
}

/** Resolve who is calling and which workspace they may see. Throws 401/403 when there is none. */
export async function getAccess(): Promise<Access> {
  const sql = getSql();
  const mode = env.appMode();
  const userId = await currentUserId();
  if (userId) {
    const [m] = await sql`
      select m.user_id, m.email, m.role, w.id, w.name, w.mode
      from workspace_members m join workspaces w on w.id = m.workspace_id
      where m.user_id = ${userId} and w.mode = ${mode}
      order by m.created_at limit 1`;
    if (m) {
      return { user: { id: m.userId, email: m.email, role: m.role }, workspace: { id: m.id, name: m.name, mode: m.mode }, canWrite: m.role !== 'viewer' };
    }
    if (mode === 'private') throw new ApiError(403, 'not_a_member', 'Your account is not a member of this workspace.', 'Ask the workspace owner to add you.');
  }
  if (mode === 'demo') {
    // Anonymous (or non-member) visitors get read-only access to the synthetic demo workspace.
    const [w] = await sql`select id, name, mode from workspaces where mode = 'demo' order by created_at limit 1`;
    if (!w) throw new ApiError(503, 'not_seeded', 'No demo workspace exists yet.', 'Run `npm run seed:demo`.');
    return { user: null, workspace: { id: w.id, name: w.name, mode: 'demo' }, canWrite: false };
  }
  throw new ApiError(401, 'unauthenticated', 'Sign in to continue.', 'Sign in at /login.');
}

/** Browsers send Origin on every POST. A missing Origin is a non-browser client, which carries no visitor's cookies. */
export function requireSameOrigin(req: Request): void {
  const origin = req.headers.get('origin');
  if (origin === null) return;
  // A sandboxed page sends the literal origin "null", which is not a URL.
  if (!URL.canParse(origin) || new URL(origin).host !== (req.headers.get('x-forwarded-host') ?? req.headers.get('host'))) {
    throw new ApiError(403, 'bad_origin', 'Cross-site requests are not allowed.');
  }
}

/** For mutations and job starts: signed-in member with a writing role, same-origin request. */
export async function requireWrite(req: Request): Promise<Access & { user: NonNullable<Access['user']> }> {
  requireSameOrigin(req);
  const access = await getAccess();
  if (!access.user) throw new ApiError(401, 'unauthenticated', 'Sign in to make changes.', 'Sign in at /login.');
  if (!access.canWrite) throw new ApiError(403, 'read_only', 'Your role is read-only in this workspace.');
  return access as Access & { user: NonNullable<Access['user']> };
}

export async function audit(workspaceId: string, actor: string | null, action: string, targetType: string, targetId: string | null, metadata: Record<string, string | number | boolean | null> = {}) {
  const sql = getSql();
  await sql`insert into audit_events (workspace_id, actor, action, target_type, target_id, metadata)
    values (${workspaceId}, ${actor}, ${action}, ${targetType}, ${targetId}, ${sql.json(metadata)})`;
}
