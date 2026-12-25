// Integration-test helpers. Every test creates its own workspace, so tests are isolated
// without truncating tables and can run in parallel. Never point this at private data.
import { randomUUID } from 'node:crypto';
import { createSql, type Sql } from '../../src/lib/db/client';
import { ensureDefaultSources } from '../../src/lib/db/sources';
import { TEST_DATABASE_URL } from './global-setup';

let sql: Sql | undefined;
export function testSql(): Sql {
  return (sql ??= createSql(TEST_DATABASE_URL, 4));
}

export async function createTestWorkspace(mode: 'demo' | 'private' = 'demo', role: 'owner' | 'member' | 'viewer' = 'owner') {
  const s = testSql();
  const [{ id: workspaceId }] = await s`insert into workspaces (name, mode) values (${'test-' + randomUUID().slice(0, 8)}, ${mode}) returning id`;
  const userId = randomUUID();
  await s`insert into workspace_members (workspace_id, user_id, email, role) values (${workspaceId}, ${userId}, ${userId + '@test.example'}, ${role})`;
  await ensureDefaultSources(s, workspaceId, mode);
  return { sql: s, workspaceId: workspaceId as string, userId };
}

type Workspace = Awaited<ReturnType<typeof createTestWorkspace>>;
/** One hotel with its lead. */
export async function createTestLead(
  t: Pick<Workspace, 'sql' | 'workspaceId'>,
  o: { name?: string; market?: string; provenance?: 'synthetic' | 'public' | 'private_partner' } = {},
) {
  const name = o.name ?? 'Test Hotel';
  const [h] = await t.sql`insert into hotels (workspace_id, name, normalized_name, address, market, provenance)
    values (${t.workspaceId}, ${name}, ${name.toLowerCase()}, '1 Test St', ${o.market ?? 'midtown'}, ${o.provenance ?? 'synthetic'}) returning id`;
  const [l] = await t.sql`insert into leads (workspace_id, hotel_id, score, coverage) values (${t.workspaceId}, ${h.id}, 80, 1) returning id`;
  return { hotelId: h.id as string, leadId: l.id as string };
}
