import { expect, type APIRequestContext } from '@playwright/test';
import { E2E } from '../../playwright.config';

export const DEMO_USER = 'demo@nappr.example';
export const OTHER_USER = 'other@nappr.example'; // member of a second, separate demo workspace

export async function login(request: APIRequestContext, email = DEMO_USER) {
  const res = await request.post('/api/auth/login', { data: { email, password: E2E.password } });
  expect(res.status(), await res.text()).toBe(204);
}

/** Poll a run until it reaches a terminal state (the worker runs in the background). */
export async function waitForRun(request: APIRequestContext, runId: string, timeoutMs = 60_000) {
  const start = Date.now();
  for (let delay = 300; ; delay = Math.min(delay * 1.5, 2000)) {
    const run = await (await request.get(`/api/runs/${runId}`)).json();
    if (['succeeded', 'partial', 'failed'].includes(run.status)) return run;
    if (Date.now() - start > timeoutMs) throw new Error(`run ${runId} still ${run.status} after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

export async function startRun(request: APIRequestContext, path: string, data: unknown) {
  const res = await request.post(path, { data });
  expect(res.status(), await res.text()).toBe(202);
  return waitForRun(request, (await res.json()).runId);
}
