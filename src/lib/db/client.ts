// Postgres access. Result columns are camelCased; jsonb contents are returned as stored
// (store camelCase keys). Write jsonb with sql.json(value). Numeric scores use real/double
// so they arrive as JS numbers; timestamptz arrives as Date.
import postgres from 'postgres';
import { env } from '../env';

export type Sql = postgres.Sql;

export function createSql(url: string, max = 5): Sql {
  return postgres(url, {
    max,
    prepare: false, // required for Supabase's transaction pooler
    idle_timeout: 20,
    onnotice: () => {},
    transform: { column: { from: postgres.toCamel, to: postgres.fromCamel } },
  });
}

const g = globalThis as { __napprSql?: Sql };
/** Process-wide client (survives Next.js dev hot reloads). */
export function getSql(): Sql {
  return (g.__napprSql ??= createSql(env.databaseUrl()));
}

/** Run fn in a transaction. The tx handle is usable anywhere a Sql is expected. */
export function withTx<T>(sql: Sql, fn: (tx: Sql) => Promise<T>): Promise<T> {
  return sql.begin((tx) => fn(tx as unknown as Sql)) as Promise<T>;
}
