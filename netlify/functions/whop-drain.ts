// Netlify scheduled function: retries due Whop deliveries every 5 minutes so bounded retries
// do not depend on user traffic. Does nothing unless Whop publishing is enabled.
import { getSql } from '../../src/lib/db/client';
import { drainWhopDeliveries } from '../../src/lib/whop';

export default async function whopDrain() {
  return Response.json(await drainWhopDeliveries(getSql()));
}

export const config = { schedule: '*/5 * * * *' };
