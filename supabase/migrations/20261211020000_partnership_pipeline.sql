-- Partnership lifecycle: pipeline stage on the lead, an append-only conversion event
-- ledger, and an outbox for optional delivery to Whop's Conversion API.
-- Supabase is the source of truth for every metric; Whop only ever receives a copy.

-- 1. One partnership per lead (one lead per hotel), so the stage lives on the lead.
--    null = not in the pipeline yet.
alter table leads
  add column pipeline_stage text
    check (pipeline_stage in ('qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured', 'closed_lost')),
  add column pipeline_stage_at timestamptz;
create index leads_ws_pipeline on leads (workspace_id, pipeline_stage) where pipeline_stage is not null;

-- 2. Ledger. id is the unique event identifier (also the deduplication id sent to Whop).
--    Stage changes, outreach approval and outreach export are separate event types.
create table conversion_events (
  id uuid primary key default gen_random_uuid(),
  seq bigserial not null,                    -- total order within the database
  workspace_id uuid not null,
  lead_id uuid not null,
  hotel_id uuid not null,
  event_type text not null check (event_type in ('stage_changed', 'outreach_approved', 'outreach_exported')),
  from_stage text check (from_stage in ('qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured', 'closed_lost')),
  to_stage text check (to_stage in ('qualified', 'contacted', 'responded', 'meeting_scheduled', 'partnership_secured', 'closed_lost')),
  is_correction boolean not null default false,  -- backward move or reopen: recorded, never published
  actor uuid,
  occurred_at timestamptz not null default now(),
  dedupe_key text,                           -- e.g. approval of one draft revision is recorded once
  metadata jsonb not null default '{}',      -- ids and revision numbers only; never names, contacts or draft text
  unique (workspace_id, id),
  check ((event_type = 'stage_changed') = (to_stage is not null)),
  check (from_stage is distinct from to_stage or to_stage is null),
  foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade
);
create unique index conversion_events_dedupe on conversion_events (workspace_id, dedupe_key) where dedupe_key is not null;
create index conversion_events_lead on conversion_events (workspace_id, lead_id, seq);
create index conversion_events_ws_seq on conversion_events (workspace_id, seq);

-- Recorded facts are never rewritten (rows still go away with their workspace/hotel).
create or replace function conversion_events_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'conversion_events is append-only';
end $$;
create trigger conversion_events_no_update before update on conversion_events
  for each row execute function conversion_events_immutable();

-- 3. Whop outbox: at most one delivery per ledger event. Written in the same transaction
--    as the event; sent later, so a Whop outage can never fail or delay a stage change.
create table whop_deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  event_id uuid not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,                  -- lease held by the drain that is sending it
  environment text not null check (environment in ('sandbox', 'production')),
  payload jsonb,                             -- exact body of the last request sent
  whop_event_id text,
  last_status_code int,
  last_error text,                           -- sanitized, truncated
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id),
  foreign key (workspace_id, event_id) references conversion_events (workspace_id, id) on delete cascade
);
create index whop_deliveries_due on whop_deliveries (next_attempt_at) where status = 'pending';
create index whop_deliveries_ws on whop_deliveries (workspace_id, status);

-- 4. RLS: members can read both; neither is writable through Supabase's API roles
--    (same treatment as audit_events).
alter table conversion_events enable row level security;
create policy member_read on conversion_events for select to authenticated using (is_workspace_member(workspace_id, false));
alter table whop_deliveries enable row level security;
create policy member_read on whop_deliveries for select to authenticated using (is_workspace_member(workspace_id, false));
