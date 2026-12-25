# Nappr Intelligence

Internal hotel acquisition and competitive-intelligence application for Nappr. It turns
market observations (supplied partner inventory, competitor observations, public-source
research) into persistent, evidence-backed, ranked hotel partnership leads, with human-approved
outreach drafts and CSV export. Nothing is ever sent automatically.

- Operator guide: [`docs/operator-guide.md`](docs/operator-guide.md)

## Quickstart (local, synthetic demo data)

Requires Node 22+ and a Postgres 15+ server binary (Homebrew `postgresql@15` is what
`scripts/local-db.sh` expects; set `PGBIN` to use another install, or point `DATABASE_URL`
at any Postgres/Supabase database instead).

```sh
npm install
npm run db:start            # project-local Postgres on port 54329 (data in .localdb/)
cp .env.example .env.local  # then set DATABASE_URL, INTERNAL_JOB_SECRET, APP_ORIGIN, LOCAL_AUTH_PASSWORD
npm run db:migrate
npm run seed:demo           # synthetic demo workspace + demo@nappr.example member
npm run dev                 # http://localhost:3000
```

Sign in at `/login` with `demo@nappr.example` and the value of `LOCAL_AUTH_PASSWORD`.
This password sign-in exists only under `npm run dev`; production builds (`npm start`, Netlify) require Supabase Auth.
Anonymous visitors can read the demo workspace; every change requires sign-in.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` / `build` / `start` | Next.js dev server / production build / serve build |
| `npm run lint`, `npm run typecheck` | ESLint, `tsc --noEmit` |
| `npm test` | Vitest unit + DB integration tests (needs `npm run db:start`) |
| `npm run test:e2e` | Playwright browser tests against a dev server on port 3100 and the `nappr_e2e` database |
| `npm run db:start` / `db:stop` | Start/stop the project-local Postgres |
| `npm run db:migrate` | Apply `supabase/migrations/*.sql` to `DATABASE_URL` (idempotent) |
| `npm run seed:demo` | Create/refresh the synthetic demo workspace (refuses unless `APP_MODE=demo`) |
| `npm run demo:reset` | Wipe and re-seed the demo workspace (refuses private workspaces) |
| `npm run member:add -- --email <e> [--role owner\|member\|viewer] [--create-workspace "<name>"]` | Add someone to the workspace allowlist (`--create-workspace` creates the workspace for this `APP_MODE` if none exists) |
| `npm run scan:privacy` | Release gate: no secrets/CSVs tracked, fixtures labeled, client bundle clean (run after `npm run build`) |
| `npm run whop:drain [-- --requeue-failed]` | Send due Whop conversion deliveries now (no-op unless Whop is enabled) |
| `npm run whop:verify` | Live Whop check with isolated synthetic data; writes `docs/evidence/whop-live-*.json` (needs `APP_MODE=demo` and Whop credentials) |
| `npm run import:inventory -- --hotels <csv> --rates <csv> --workspace <uuid>` | Private founder CSV import (refuses unless `APP_MODE=private` and a private workspace) |

## Architecture

```
Next.js App Router UI ── fetch ──> /api/* route handlers (auth + workspace scoping + zod validation)
                                      │                 │
                                      │ create run      │ read/write
                                      ▼                 ▼
                 worker (Netlify Server site, or the    Postgres (Supabase)
                 background function / local route) ──> runs, run_events, hotels, listings, snapshots,
                      │                                 rate_observations, evidence, leads, opportunities,
                      ├─ String search/fetch (public)   contacts, outreach_drafts, alerts, audit_events
                      ├─ Claude structured extraction
                      └─ deterministic matching / scoring / opportunities / snapshot diff
```

- `src/lib/domain` — pure, deterministic rules: normalization, matching, quality screen, scoring, rate comparison, opportunity detection, snapshot diff.
- `src/lib/db` — Postgres access: ingest pipeline (identity resolution → listings → observations → leads/opportunities → alerts), read models, outreach lifecycle + export.
- `src/lib/sources` — CSV importers, String adapter, synthetic fixture provider, capability status.
- `src/lib/ai` — Claude client, prompts, strict output schemas, fixture LLM for demo/tests.
- `src/lib/jobs` — durable run queue, worker, discovery/research/refresh handlers.
- `worker/` — the worker as a second Netlify site on **Netlify Server**: `worker/netlify/server/index.ts` is a
  long-running Node process that answers 202 and finishes the run with `context.waitUntil`. Used when the app
  site has `WORKER_ORIGIN` set.
- `netlify/functions/run-worker-background.ts` — fallback worker on the app site (background function,
  15-minute limit), used when `WORKER_ORIGIN` is unset.
- `src/lib/db/pipeline.ts`, `src/lib/whop.ts` — partnership pipeline, conversion event ledger, optional Whop
  Conversion API delivery (outbox + bounded retries). See [`docs/whop-integration.md`](docs/whop-integration.md).
- `netlify/functions/whop-drain.ts` — scheduled retry of due Whop deliveries (every 5 minutes).
- `supabase/migrations` — schema + row level security. `scripts/` — migrate, seed, import, members.
- `fixtures/demo` — explicitly synthetic data. No founder data anywhere in the repository.

## Environment

See [`.env.example`](.env.example). Server-only secrets never use the `NEXT_PUBLIC_` prefix and the
browser bundle contains no keys (sign-in is performed server-side).

| Mode | Behaviour |
|---|---|
| `APP_MODE=demo` | Serves only workspaces of mode `demo`. Anonymous read-only. Research uses the labeled synthetic fixture provider unless `LIVE_RESEARCH_ENABLED=true`. |
| `APP_MODE=private` | Serves only workspaces of mode `private`. Sign-in + allowlist required for everything. Research requires live keys; there is no fixture fallback. |

Whop publishing is optional and off by default (`WHOP_ENABLED`, `WHOP_API_KEY`, `WHOP_COMPANY_ID`,
`WHOP_ENVIRONMENT`, `WHOP_ALLOW_REAL_DATA`). Only synthetic demo records are published unless
`WHOP_ALLOW_REAL_DATA=true`. Variable reference: [`docs/whop-integration.md`](docs/whop-integration.md#environment-variables).

Research capability is shown in the app header: `live configured` (String + Claude keys present and
`LIVE_RESEARCH_ENABLED=true`), `fixture` (demo only), or `not configured`. The app never silently
switches from live to fixture.

## Deploying (Netlify + Supabase)

1. Create a Supabase project **for the demo** (and a separate one for private data). Copy the
   *transaction pooler* connection string into `DATABASE_URL`.
2. `DATABASE_URL=... npm run db:migrate`, then `APP_MODE=demo DATABASE_URL=... npm run seed:demo`.
3. Create users: set `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `MEMBER_PASSWORD` locally and run
   `npm run member:add -- --email <email> --role owner`. Disable public sign-ups in Supabase Auth settings.
4. Create a Netlify site from this repository (build settings come from `netlify.toml`) and set every
   variable in `.env.example` except `LOCAL_AUTH_PASSWORD`. `APP_ORIGIN` = the site URL.
5. Create a **second** Netlify site from the same repository for the worker (Netlify Server). Set
   **Package directory** to `worker` and leave **Base directory** empty. Build settings come from `worker/netlify.toml`. Set `DATABASE_URL`,
   `INTERNAL_JOB_SECRET` (same value as the app site), `APP_MODE`, `LIVE_RESEARCH_ENABLED` and the research keys,
   with the Functions scope. The deploy log must show `Netlify Server detected at netlify/server/index.ts`.
   It is a separate site because the Next.js adapter claims every path on the app site, so a server there
   would receive no requests. Netlify Server is Early Access and needs a credit-based plan.
6. On the app site set `WORKER_ORIGIN` to the worker site's URL and redeploy. Without it, runs use the
   background function instead.
7. Smoke test: open the site, sign in, start a Discover run, watch it reach a terminal state on `/runs`.

Local development does not use the worker site: `npm run dev` runs jobs through `/api/internal/worker`.

Deployment to Netlify, Supabase Auth, live research and Whop delivery have only been built and tested locally
with synthetic data and mocked services. They have not been verified live.

## Data handling rules built into the code

- Private founder CSVs are imported only by the local script into a private workspace; `*.csv` outside `fixtures/demo` is git-ignored.
- Requests to String/Claude contain only public hotel names/locations and retrieved public evidence — never rates, scores or inventory status.
- Retrieved page content is treated as untrusted data; model output is schema-validated and every evidence reference must resolve to stored evidence from the same run.
- Contacts are never invented: an email or LinkedIn URL is kept only if it literally appears in cited evidence.
- Missing observations are "not observed", never "unavailable" or "removed".

## Credits

Built at EEG/HACK (NYU, December 2026). Original code by [jason4835](https://github.com/jason4835).
This copy leaves out the internal customer documents. Nappr is the property of its owner.
