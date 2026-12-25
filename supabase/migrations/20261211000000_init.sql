-- Nappr Intelligence: initial schema.
-- Conventions: uuid PKs, timestamptz for observations/audit, USD integer cents,
-- service dates as ISO 'YYYY-MM-DD' text in America/New_York, every row carries
-- workspace_id and child references are composite (workspace_id, id) so a row can
-- never point at another workspace's record. Evidence references are jsonb arrays
-- of evidence ids validated in application code against the same workspace.

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  mode text not null check (mode in ('demo', 'private')),
  created_at timestamptz not null default now()
);

create table workspace_members (
  workspace_id uuid not null references workspaces (id) on delete cascade,
  user_id uuid not null,
  email text not null,
  role text not null default 'member' check (role in ('owner', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index workspace_members_user on workspace_members (user_id);
create unique index workspace_members_email on workspace_members (workspace_id, lower(email));

create table sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  code text not null,
  name text not null,
  role text not null check (role in ('supplied_inventory', 'competitor', 'direct', 'research')),
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  permission_state text not null default 'unknown'
    check (permission_state in ('permitted', 'manual_only', 'prohibited', 'unknown')),
  coverage_notes text,
  unique (workspace_id, code),
  unique (workspace_id, id)
);

create table hotels (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  name text not null,
  normalized_name text not null,
  address text,
  normalized_address text,
  latitude double precision,
  longitude double precision,
  market text not null default 'other_nyc'
    check (market in ('midtown', 'penn_station', 'financial_district', 'jfk', 'laguardia', 'other_nyc')),
  brand text,
  property_class real,            -- hotel class (stars); NOT a guest rating
  guest_rating real,
  guest_rating_scale real,
  quality_state text not null default 'review' check (quality_state in ('ok', 'review', 'excluded')),
  quality_reason text,
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  research jsonb,                 -- validated HotelResearch (see src/types/domain.ts)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create index hotels_ws_market on hotels (workspace_id, market);
create index hotels_ws_norm on hotels (workspace_id, normalized_name);

create table runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  job_type text not null
    check (job_type in ('discover', 'research', 'refresh', 'import_competitor', 'import_inventory')),
  requested_by uuid,
  scope jsonb not null default '{}',
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'partial', 'failed')),
  idempotency_key text,
  attempt int not null default 0,
  retry_of uuid,
  lease_expires_at timestamptz,
  provider_mode text,             -- live | fixture | n/a ; what actually executed
  counts jsonb not null default '{}',
  coverage jsonb,
  result jsonb,                   -- { leadIds: [...], hotelIds: [...] }
  error text,                     -- sanitized
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (workspace_id, id)
);
create unique index runs_idempotency on runs (workspace_id, idempotency_key) where idempotency_key is not null;
create index runs_ws_created on runs (workspace_id, created_at desc);
create index runs_status on runs (status, lease_expires_at);

create table run_events (
  id serial primary key,
  workspace_id uuid not null,
  run_id uuid not null,
  at timestamptz not null default now(),
  stage text not null,
  status text not null check (status in ('info', 'ok', 'warn', 'error')),
  message text not null,
  foreign key (workspace_id, run_id) references runs (workspace_id, id) on delete cascade
);
create index run_events_run on run_events (run_id, id);

create table snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  source_id uuid not null,
  scope_key text not null,        -- e.g. 'market:midtown' or 'all'
  snapshot_key text not null,     -- stable identity of one collection (observed_at or file hash)
  observed_at timestamptz not null,
  complete boolean not null default false,  -- complete scan of the scope (needed for "not observed")
  partial boolean not null default false,   -- collection only partly succeeded
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  run_id uuid,
  created_at timestamptz not null default now(),
  unique (workspace_id, source_id, scope_key, snapshot_key),
  unique (workspace_id, id),
  foreign key (workspace_id, source_id) references sources (workspace_id, id) on delete cascade
);

create table evidence (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  source_id uuid,
  run_id uuid,
  hotel_id uuid,
  url text,                       -- null for private / fixture evidence
  title text,
  excerpt text not null,
  observed_at timestamptz not null,
  verification_state text not null default 'provisional'
    check (verification_state in ('sourced', 'provisional', 'unverified')),
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  created_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, source_id) references sources (workspace_id, id) on delete cascade,
  foreign key (workspace_id, run_id) references runs (workspace_id, id) on delete set null (run_id),
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade
);
create index evidence_hotel on evidence (workspace_id, hotel_id);
create index evidence_run on evidence (workspace_id, run_id);

create table listings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  hotel_id uuid,                  -- null while a match is pending review
  source_id uuid not null,
  source_key text not null,       -- external property id or stable derived key
  platform text not null,
  product_type text not null default 'unknown' check (product_type in ('day_room', 'other', 'unknown')),
  source_url text,
  observed_name text not null,
  observed_address text,
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  first_observed_at timestamptz not null,
  last_observed_at timestamptz not null,
  unique (workspace_id, source_id, source_key),
  unique (workspace_id, id),
  foreign key (workspace_id, source_id) references sources (workspace_id, id) on delete cascade,
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete set null (hotel_id)
);
create index listings_hotel on listings (workspace_id, hotel_id);

create table listing_sightings (
  workspace_id uuid not null,
  snapshot_id uuid not null,
  listing_id uuid not null,
  primary key (snapshot_id, listing_id),
  foreign key (workspace_id, snapshot_id) references snapshots (workspace_id, id) on delete cascade,
  foreign key (workspace_id, listing_id) references listings (workspace_id, id) on delete cascade
);

create table rate_observations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  listing_id uuid not null,
  snapshot_id uuid not null,
  run_id uuid,
  service_date text not null check (service_date ~ '^\d{4}-\d{2}-\d{2}$'),  -- local America/New_York
  check_in_utc timestamptz,
  check_out_utc timestamptz,
  room_category text,
  fee_basis text not null default 'unknown' check (fee_basis in ('all_in', 'pre_tax', 'unknown')),
  price_cents int check (price_cents is null or price_cents > 0),
  currency text not null default 'USD',
  availability text not null default 'unknown' check (availability in ('available', 'unavailable', 'unknown')),
  observed_at timestamptz not null,
  fingerprint text not null,
  unique (workspace_id, fingerprint),
  foreign key (workspace_id, listing_id) references listings (workspace_id, id) on delete cascade,
  foreign key (workspace_id, snapshot_id) references snapshots (workspace_id, id) on delete cascade
);
create index rate_obs_listing on rate_observations (workspace_id, listing_id, service_date);
create index rate_obs_snapshot on rate_observations (snapshot_id);

create table match_candidates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  source_id uuid not null,
  source_key text not null,
  listing_id uuid,
  incoming jsonb not null,        -- { name, address, latitude, longitude, platform, sourceUrl }
  candidates jsonb not null,      -- [{ hotelId, score, reasons[] }]
  resolution text not null default 'pending' check (resolution in ('pending', 'matched', 'kept_separate')),
  resolved_hotel_id uuid,
  reviewer uuid,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, source_id, source_key),
  foreign key (workspace_id, source_id) references sources (workspace_id, id) on delete cascade,
  foreign key (workspace_id, listing_id) references listings (workspace_id, id) on delete cascade
);
create index match_candidates_pending on match_candidates (workspace_id, resolution);

create table leads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  hotel_id uuid not null,
  status text not null default 'new' check (status in ('new', 'researching', 'ready', 'contacted', 'dismissed')),
  score real,                     -- null = unscored
  coverage real not null default 0,
  components jsonb not null default '{}',   -- LeadComponents (see src/types/domain.ts)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, hotel_id),
  unique (workspace_id, id),
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade
);
create index leads_ws_status on leads (workspace_id, status);

create table opportunities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  hotel_id uuid not null,
  lead_id uuid not null,
  type text not null check (type in ('new_inventory_candidate', 'aggregator_to_direct_candidate',
    'price_disadvantage', 'time_slot_gap', 'new_competitor_listing')),
  status text not null default 'open' check (status in ('open', 'stale', 'dismissed')),
  label text not null,
  details jsonb not null default '{}',
  evidence_ids jsonb not null default '[]',
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  fingerprint text not null,
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  unique (workspace_id, fingerprint),
  unique (workspace_id, id),
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade,
  foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade
);
create index opportunities_lead on opportunities (workspace_id, lead_id, status);

create table contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  hotel_id uuid not null,
  name text,
  title text,
  email text,
  linkedin_url text,
  contact_route_url text,
  verification_state text not null default 'unverified'
    check (verification_state in ('sourced', 'provisional', 'unverified')),
  evidence_ids jsonb not null default '[]',
  origin text not null default 'research' check (origin in ('research', 'manual')),
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  dedupe_key text not null,       -- lower(name)|lower(title)|route
  checked_at timestamptz not null default now(),
  unique (workspace_id, hotel_id, dedupe_key),
  unique (workspace_id, id),
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade
);

create table outreach_drafts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  lead_id uuid not null,
  contact_id uuid,
  subject text not null,
  body text not null,
  revision int not null default 1,
  status text not null default 'draft' check (status in ('draft', 'approved', 'rejected')),
  evidence_ids jsonb not null default '[]',
  generated_by text not null default 'llm' check (generated_by in ('llm', 'fixture')),
  approved_by uuid,
  approved_at timestamptz,
  approved_revision int,
  last_exported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, lead_id),
  unique (workspace_id, id),
  -- approval always refers to the current revision
  check ((status = 'approved') = (approved_revision is not null and approved_revision = revision)),
  foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);

create table alerts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  run_id uuid,
  hotel_id uuid not null,
  lead_id uuid not null,
  opportunity_id uuid,
  event_type text not null check (event_type in ('new_listing', 'price_change', 'new_time_window',
    'availability_change', 'not_observed')),
  fingerprint text not null,
  summary text not null,
  proposed_action text not null,
  before jsonb,
  after jsonb,
  severity text not null default 'medium' check (severity in ('low', 'medium', 'high')),
  state text not null default 'new' check (state in ('new', 'read', 'dismissed')),
  provenance text not null check (provenance in ('private_partner', 'public', 'synthetic')),
  created_at timestamptz not null default now(),
  unique (workspace_id, fingerprint),
  foreign key (workspace_id, hotel_id) references hotels (workspace_id, id) on delete cascade,
  foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade
);
create index alerts_ws_state on alerts (workspace_id, state, created_at desc);

create table audit_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  actor uuid,
  target_type text not null,
  target_id text,
  action text not null,
  at timestamptz not null default now(),
  metadata jsonb not null default '{}'
);
create index audit_ws_at on audit_events (workspace_id, at desc);

-- Row level security. The application server connects with a privileged role and
-- scopes every query by workspace explicitly; these policies protect the tables
-- from direct access through Supabase's anon/authenticated API roles.
create or replace function is_workspace_member(ws uuid, need_write boolean) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from workspace_members m
    where m.workspace_id = ws and m.user_id = auth.uid()
      and (not need_write or m.role in ('owner', 'member'))
  )
$$;

do $$
declare t text;
begin
  for t in select unnest(array['workspace_members', 'sources', 'hotels', 'runs', 'run_events', 'snapshots',
    'evidence', 'listings', 'listing_sightings', 'rate_observations', 'match_candidates', 'leads',
    'opportunities', 'contacts', 'outreach_drafts', 'alerts', 'audit_events'])
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy member_read on %I for select to authenticated using (is_workspace_member(workspace_id, false))', t);
    -- membership and the audit trail are never writable through the client API
    if t not in ('workspace_members', 'audit_events') then
      execute format('create policy member_write on %I for all to authenticated using (is_workspace_member(workspace_id, true)) with check (is_workspace_member(workspace_id, true))', t);
    end if;
  end loop;
end $$;

alter table workspaces enable row level security;
create policy member_read on workspaces for select to authenticated using (is_workspace_member(id, false));
