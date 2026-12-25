import { migrate } from '../../scripts/migrate';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:54329/nappr_test';

// Runs once before the suite: make sure the test database has the current schema.
export default async function setup() {
  await migrate(TEST_DATABASE_URL, () => {});
}
