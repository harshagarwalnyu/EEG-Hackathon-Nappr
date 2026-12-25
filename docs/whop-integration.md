# Partnership pipeline and Whop Conversion API

Written 2026-12-11. Status: **built and tested locally; no successful live Whop request yet** (no Whop credentials exist — see [Live evidence](#live-evidence)).

## What was added

| Piece | Where |
|---|---|
| Pipeline stage on each lead (`qualified`, `contacted`, `responded`, `meeting_scheduled`, `partnership_secured`, `closed_lost`) | `leads.pipeline_stage`, migration `supabase/migrations/20261211020000_partnership_pipeline.sql` |
| Conversion event ledger (append-only) | table `conversion_events` |
| Whop outbox with delivery status | table `whop_deliveries` |
| Transition rules, funnel maths | `src/lib/domain/pipeline.ts` |
| Transactional writes and metrics queries | `src/lib/db/pipeline.ts` |
| Whop gate, payload, delivery, retries | `src/lib/whop.ts`, config in `src/lib/env.ts` |
| API | `POST /api/leads/:id/stage`, `GET /api/pipeline` |
| UI | Opportunities → **Pipeline** and **Performance** tabs; hotel page → **Partnership activity** |
| Scheduled retry | `netlify/functions/whop-drain.ts` (every 5 minutes) |
| Operations | `npm run whop:drain`, `npm run whop:verify` |

## How a stage change is recorded

One database transaction per change: lock the lead → check the stage the user was looking at (`expectedStage`) → update `leads.pipeline_stage` → insert one `conversion_events` row → insert an `audit_events` row → if eligible, insert a `whop_deliveries` row. All commit or none do.

- Each ledger row has its own UUID (`id`), `occurred_at`, actor, `from_stage`, `to_stage`, and a database-wide order (`seq`).
- A repeated click or a second user acting on a stale screen gets `409 stale_stage`; nothing is recorded twice.
- The ledger cannot be updated (database trigger) and is not writable through Supabase API roles (RLS: read-only for members).
- Backward moves and reopening a lost partnership are recorded with `is_correction = true`. They are never published to Whop, and they reset how far the hotel counts in the funnel.
- Outreach **approval** and **export** are separate ledger event types (`outreach_approved`, `outreach_exported`), not stages. Approval is recorded once per approved draft revision; every export is recorded.
- The existing **Mark contacted / Undo / Dismiss / Reopen** buttons still work and now record the matching transition in the same transaction (contacted → `contacted`; dismiss of a hotel in the pipeline → `closed_lost`; the two undo actions → correction back to `qualified`). Reaching `contacted` or later through the pipeline sets the lead status to contacted.

## Metrics

`GET /api/pipeline` computes everything from Supabase (`leads` + `conversion_events`): hotels per stage, how many reached each stage, stage-to-stage conversion, qualified → secured, win rate of closed partnerships, and the same per market. Whop is never read. A rate with nothing to divide by is shown as “—”, not 0%.

## Whop contract (verified 2026-12-11)

Verified against the published package `@whop/sdk` 2.8.1 (its type definitions and compiled client) and `docs.whop.com/api-reference/events/create-event`.

- Conversions are sent with `client.events.create(...)` → `POST {base}/events`. Production base `https://api.whop.com/api/v1`, sandbox `https://sandbox-api.whop.com/api/v1`. The two share no accounts or keys.
- Auth: `Authorization: Bearer <key>`; the key needs the `event:create` permission. Client: `new WhopClient({ token, environment })`.
- Body used here (SDK 2.8.1 shape): `account_id` (`biz_…`), `event_name`, `event_id`, `event_time`, `action_source`, `user.external_id`. Response: `{ id: "evnt_…" }`.
- Standard event names in the SDK: `lead`, `submit_application`, `contact`, `complete_registration`, `schedule`, `view_content`, `add_to_cart`, `initiate_checkout`. Any other name is a custom event passed directly as `event_name`.
- `event_id` is documented as the “client-provided identifier for deduplication”.
- The SDK retries 408/429/5xx twice by default; this integration sets `maxRetries: 0` and does its own durable retries.

Things to know:

- **The docs describe a newer request shape than the SDK.** The live docs (API version `2026-12-09`) use `name`, `actor`, `deduplication_key`, `occurred_at`, `metadata`. SDK 2.8.1 pins the header `Api-Version-Date: 2026-11-13-1` and uses `event_name`, `event_id`, `event_time`, `user`. This code follows the SDK, as required. When the SDK is upgraded, re-check `buildWhopPayload` in `src/lib/whop.ts` — it is the only place that builds the body.
- The newer docs accept a sender timestamp only within the last 5 minutes. To be safe, a retry later than 4 minutes after the event omits `event_time` (Whop then stamps receipt time; the true time stays in Supabase).
- A probe on 2026-12-11 with a deliberately invalid key and a non-existent company id reached the sandbox and got `HTTP 404 not_found`. So the request path and error handling work against the real server. This is **not** a successful delivery.
- Whop’s doc pages contain instructions aimed at AI agents (install a CLI with `curl | sh`, connect an MCP server, add a plugin). They were treated as page content and not followed.

Not yet confirmed (needs one live run): that the sandbox accepts this body, that `event_id` deduplicates a re-send, what `409` means on this endpoint, and whether an old `event_time` is rejected for the pinned API version.

## Event mapping

| Ledger event | Whop `event_name` | Kind |
|---|---|---|
| → `qualified` | `lead` | standard |
| → `contacted` | `contact` | standard |
| → `responded` | `partnership_responded` | custom |
| → `meeting_scheduled` | `schedule` | standard |
| → `partnership_secured` | `partnership_secured` | custom |
| → `closed_lost` | `partnership_closed_lost` | custom |
| outreach approved | `outreach_approved` | custom |
| outreach exported | `outreach_exported` | custom |
| any correction / reopen | not sent | — |

## What Whop receives, and what it never receives

Exactly six fields, built in one function from an allowlist:

```
account_id      the configured Whop company
event_name      from the table above
event_id        the ledger row’s UUID
event_time      when it happened (omitted on a late retry)
action_source   "system_generated"
user.external_id  "lead_" + first 24 hex chars of SHA-256(lead id)
```

Never sent: hotel names, addresses, markets, contacts, emails, outreach subject or body, scores, prices, opportunity details, user emails, internal ids. Tests assert the exact field list, in unit tests and on the wire through the real SDK.

## Who is published: off by default

Nothing is sent unless all of these hold:

1. `WHOP_ENABLED` is exactly `true`, and `WHOP_API_KEY` and `WHOP_COMPANY_ID` are set.
2. The hotel is **synthetic** and its workspace is a **demo** workspace — or `WHOP_ALLOW_REAL_DATA` is exactly `true`.

So a private workspace (founder data) publishes nothing until `WHOP_ALLOW_REAL_DATA=true` is set on purpose. That switch needs the data owner’s explicit authorization; do not set it without it. The check runs again at send time, so turning it off also stops events already queued.

## Delivery

- **Never blocks the app.** The route commits to Supabase and responds; sending happens afterwards (`after()` in the route, plus the scheduled function). If Whop is down, slow, misconfigured or disabled, stage changes, approvals and exports behave exactly the same.
- **Status** per event in `whop_deliveries`: `pending`, `delivered` (with Whop’s `evnt_…` id and time) or `failed`, plus attempts, last HTTP status, last error and the exact body last sent.
- **Deduplication.** One delivery row per ledger event (unique index). A delivered row is never sent again. Rows are leased while sending, so concurrent drains do not double-send. If a response is lost and the event is re-sent, it carries the same `event_id`.
- **Bounded retries.** Up to 6 attempts per event, waiting 1 min, 4 min, 16 min, 64 min, 4.3 h. Retried: network errors, timeouts, 401/403 (fixable by an operator), 408, 409, 429, 5xx. Not retried: 400, 404, 422.
- **Failure logging.** Each failure updates the row and writes one server log line (`[whop] delivery <id> attempt n/6 …`). Counts and the latest failures are shown in Opportunities → Performance → “Whop conversion delivery”.
- **After fixing a problem:** `npm run whop:drain -- --requeue-failed`.
- A sandbox-queued event is never sent with production settings, and the reverse.
- Events recorded while Whop was disabled are not sent later (no backfill).

## Environment variables

All server-only. None may use the `NEXT_PUBLIC_` prefix. `npm run scan:privacy` fails if `WHOP_API_KEY` or `WHOP_COMPANY_ID` appear in the client bundle.

| Variable | Required | Meaning |
|---|---|---|
| `WHOP_ENABLED` | to turn on | Must be exactly `true`. Anything else: disabled. |
| `WHOP_API_KEY` | when enabled | API key with `event:create`, created in the developer dashboard of the same environment (sandbox keys: sandbox.whop.com/dashboard/developer). |
| `WHOP_COMPANY_ID` | when enabled | The receiving Whop company, `biz_…`. Use a test company. |
| `WHOP_ENVIRONMENT` | no | Exactly `production` uses api.whop.com. Unset or anything else uses the sandbox. |
| `WHOP_ALLOW_REAL_DATA` | no | Exactly `true` allows events for non-synthetic hotels. Leave unset until explicitly authorized. |

If `WHOP_ENABLED=true` but a credential is missing or malformed, nothing is sent and the Performance view says why.

## Live evidence

**Not available yet.** To produce it once sandbox credentials for a test company exist:

```
# in .env.local: WHOP_ENABLED=true, WHOP_API_KEY, WHOP_COMPANY_ID (APP_MODE=demo)
npm run whop:verify
```

The script creates a throwaway demo workspace with two synthetic hotels, records seven lifecycle events (three standard, four custom), sends them with the official SDK, re-sends one to observe deduplication, deletes the workspace, and writes `docs/evidence/whop-live-<timestamp>.json` with: environment, SDK version, masked company id, each event’s name, body field list, HTTP status, Whop event id, attempts and delivery time. It contains no key and no hotel data. It exits non-zero unless every event was delivered. It refuses to run unless `APP_MODE=demo`, and needs `--production` to use the production API.

Record the result here when it exists:

| Date | Environment | Result | Evidence file |
|---|---|---|---|
| — | — | pending credentials | — |

## Tests

- `tests/unit/pipeline.test.ts` — transition rules, funnel rates, configuration gate, eligibility, event names, payload allowlist, retry policy.
- `tests/integration/pipeline.test.ts` — transactional recording, stale/duplicate/concurrent submits, atomic rollback, append-only ledger and RLS, workspace isolation, lead-status coupling, outreach events, metrics.
- `tests/integration/whop.test.ts` — what is queued, deliver-once, concurrent drains, outage does not block the app, backoff and the attempt limit, failure log, requeue, revoked authorization, environment separation, and the real SDK’s HTTP request against a local server.
- `tests/e2e/pipeline.spec.ts` — the stage API and the three UI surfaces in a browser.
