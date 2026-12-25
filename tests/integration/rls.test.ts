// A7: row level security as Supabase's API roles would experience it (local shim provides auth.uid()).
import { describe, expect, it } from 'vitest';
import { withTx } from '../../src/lib/db/client';
import { createTestWorkspace } from '../helpers/db';

async function asRole<T>(sql: Awaited<ReturnType<typeof createTestWorkspace>>['sql'], role: 'anon' | 'authenticated', userId: string | null, fn: (tx: typeof sql) => Promise<T>) {
  return withTx(sql, async (tx) => {
    await tx`select set_config('request.jwt.claim.sub', ${userId ?? ''}, true)`;
    await tx.unsafe(`set local role ${role}`);
    return fn(tx);
  });
}

describe('row level security', () => {
  it('members see only their workspace; strangers and anon see nothing; viewers cannot write', async () => {
    const a = await createTestWorkspace('private');
    const b = await createTestWorkspace('private');
    const viewer = await createTestWorkspace('private', 'viewer');
    for (const t of [a, b, viewer]) {
      await t.sql`insert into hotels (workspace_id, name, normalized_name, provenance) values (${t.workspaceId}, 'H', 'h', 'private_partner')`;
    }
    const mine = await asRole(a.sql, 'authenticated', a.userId, (tx) => tx`select workspace_id from hotels`);
    expect(mine.map((r) => r.workspaceId)).toEqual([a.workspaceId]);
    expect(await asRole(a.sql, 'authenticated', a.userId, (tx) => tx`select id from workspaces`)).toHaveLength(1);

    const stranger = '00000000-0000-4000-8000-000000000001';
    expect(await asRole(a.sql, 'authenticated', stranger, (tx) => tx`select id from hotels`)).toHaveLength(0);
    expect(await asRole(a.sql, 'anon', null, (tx) => tx`select id from hotels`)).toHaveLength(0);
    expect(await asRole(a.sql, 'anon', null, (tx) => tx`select user_id from workspace_members`)).toHaveLength(0);

    // cross-workspace write is rejected by the policy's WITH CHECK
    await expect(
      asRole(a.sql, 'authenticated', a.userId, (tx) => tx`insert into hotels (workspace_id, name, normalized_name, provenance) values (${b.workspaceId}, 'X', 'x', 'public')`),
    ).rejects.toThrow(/row-level security/);
    // cross-workspace update silently affects nothing
    const upd = await asRole(a.sql, 'authenticated', a.userId, (tx) => tx`update hotels set name = 'pwned' where workspace_id = ${b.workspaceId} returning id`);
    expect(upd).toHaveLength(0);
    // viewer role: read yes, write no
    expect(await asRole(viewer.sql, 'authenticated', viewer.userId, (tx) => tx`select id from hotels`)).toHaveLength(1);
    await expect(
      asRole(viewer.sql, 'authenticated', viewer.userId, (tx) => tx`insert into hotels (workspace_id, name, normalized_name, provenance) values (${viewer.workspaceId}, 'X', 'x', 'public')`),
    ).rejects.toThrow(/row-level security/);
    // nobody can grant themselves membership or rewrite the audit trail through the API roles
    await expect(
      asRole(a.sql, 'authenticated', stranger, (tx) => tx`insert into workspace_members (workspace_id, user_id, email) values (${a.workspaceId}, ${stranger}, 's@x.example')`),
    ).rejects.toThrow(/row-level security/);
  });

  it('a row cannot reference a parent in another workspace (composite foreign keys)', async () => {
    const a = await createTestWorkspace();
    const b = await createTestWorkspace();
    const [h] = await b.sql`insert into hotels (workspace_id, name, normalized_name, provenance) values (${b.workspaceId}, 'H', 'h', 'synthetic') returning id`;
    await expect(a.sql`insert into leads (workspace_id, hotel_id) values (${a.workspaceId}, ${h.id})`).rejects.toThrow(/foreign key/);
  });
});
