// Prepare the disposable E2E database: migrate, reset the synthetic demo workspace, and add a
// second demo workspace with its own member for cross-workspace isolation tests.
import { randomUUID } from 'node:crypto';
import { E2E } from '../../playwright.config';
import { migrate } from '../../scripts/migrate';
import { seedDemo } from '../../scripts/seed-demo';
import { createSql } from '../../src/lib/db/client';
import { ensureDefaultSources } from '../../src/lib/db/sources';
import { OTHER_USER } from './helpers';

export default async function globalSetup() {
  await migrate(E2E.databaseUrl, () => {});
  const sql = createSql(E2E.databaseUrl, 1);
  try {
    await sql`delete from workspaces where name = 'Other demo workspace'`;
    await seedDemo(sql, { reset: true });
    const [other] = await sql`insert into workspaces (name, mode) values ('Other demo workspace', 'demo') returning id`;
    await sql`insert into workspace_members (workspace_id, user_id, email, role) values (${other.id}, ${randomUUID()}, ${OTHER_USER}, 'owner')`;
    await ensureDefaultSources(sql, other.id, 'demo');
  } finally {
    await sql.end();
  }
}
