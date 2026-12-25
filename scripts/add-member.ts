// Add a person to the workspace allowlist for this environment (APP_MODE).
//   npm run member:add -- --email owner@example.com [--role owner|member|viewer] [--create-workspace "Nappr"]
// --create-workspace creates the workspace for this APP_MODE if none exists yet (needed once for private).
// With Supabase configured (NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) this also
// creates the Supabase Auth user; the initial password is read from MEMBER_PASSWORD (never a CLI arg).
// Without Supabase (local dev) the member signs in with LOCAL_AUTH_PASSWORD.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { createSql } from '../src/lib/db/client';
import { ensureDefaultSources } from '../src/lib/db/sources';
import { env } from '../src/lib/env';

async function main() {
  const { values } = parseArgs({ options: { email: { type: 'string' }, role: { type: 'string', default: 'member' }, 'create-workspace': { type: 'string' } } });
  const email = values.email?.toLowerCase();
  const role = values.role!;
  if (!email || !['owner', 'member', 'viewer'].includes(role)) throw new Error('usage: member:add -- --email <email> [--role owner|member|viewer]');
  const sql = createSql(env.databaseUrl(), 1);
  try {
    let [ws] = await sql`select id, name from workspaces where mode = ${env.appMode()} order by created_at limit 1`;
    if (!ws && values['create-workspace']) {
      [ws] = await sql`insert into workspaces (name, mode) values (${values['create-workspace']}, ${env.appMode()}) returning id, name`;
      await ensureDefaultSources(sql, ws.id, env.appMode());
      console.log(`Created ${env.appMode()} workspace "${ws.name}" (${ws.id}).`);
    }
    if (!ws) throw new Error(`No ${env.appMode()} workspace exists. Run seed:demo (demo) or pass --create-workspace "<name>" (private).`);
    let userId: string = randomUUID();
    const url = env.supabaseUrl();
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (url && serviceKey) {
      const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
      const password = process.env.MEMBER_PASSWORD;
      if (!password) throw new Error('Set MEMBER_PASSWORD in the environment for the new Supabase Auth user.');
      const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (created.error) throw new Error(`Supabase Auth: ${created.error.message}`);
      userId = created.data.user.id;
    }
    const [existing] = await sql`select user_id from workspace_members where workspace_id = ${ws.id} and lower(email) = ${email}`;
    if (existing) await sql`update workspace_members set role = ${role} where workspace_id = ${ws.id} and user_id = ${existing.userId}`;
    else await sql`insert into workspace_members (workspace_id, user_id, email, role) values (${ws.id}, ${userId}, ${email}, ${role})`;
    console.log(`${existing ? 'Updated' : 'Added'} ${email} as ${role} in "${ws.name}" (workspace id ${ws.id}).`);
  } finally {
    await sql.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
