// Applies supabase/migrations/*.sql in order, once each. Works against local
// Postgres and Supabase (via DATABASE_URL). Usage: npm run db:migrate
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

export async function migrate(databaseUrl: string, log: (m: string) => void = console.log) {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    const [{ hasAuth }] = await sql`select exists (select from pg_namespace where nspname = 'auth') as "hasAuth"`;
    if (!hasAuth) {
      await sql.unsafe(readFileSync(join(__dirname, 'local-supabase-shim.sql'), 'utf8'));
      log('applied local Supabase shim (auth.uid, anon/authenticated roles)');
    }
    await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const dir = join(__dirname, '..', 'supabase', 'migrations');
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const [done] = await sql`select 1 from schema_migrations where name = ${name}`;
      if (done) continue;
      await sql.begin(async (tx) => {
        await tx.unsafe(readFileSync(join(dir, name), 'utf8'));
        await tx`insert into schema_migrations (name) values (${name})`;
      });
      log(`applied ${name}`);
    }
  } finally {
    await sql.end();
  }
}

if (require.main === module) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  migrate(url).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
