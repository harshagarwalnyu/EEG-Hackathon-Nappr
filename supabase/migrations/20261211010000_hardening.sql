-- Hardening after security review.

-- 1. Approval pins the recipient, not just the text: if the contact a draft is addressed to
--    changes (or is removed) after approval, the approval is cleared and a human must re-approve.
create or replace function invalidate_drafts_on_contact_change() returns trigger
language plpgsql as $$
begin
  update outreach_drafts
     set status = 'draft', approved_by = null, approved_at = null, approved_revision = null, updated_at = now()
   where workspace_id = old.workspace_id and contact_id = old.id and status = 'approved';
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create trigger contacts_invalidate_drafts_upd
  before update of name, title, email, linkedin_url, contact_route_url on contacts
  for each row
  when ((old.name, old.title, old.email, old.linkedin_url, old.contact_route_url)
        is distinct from (new.name, new.title, new.email, new.linkedin_url, new.contact_route_url))
  execute function invalidate_drafts_on_contact_change();

create trigger contacts_invalidate_drafts_del
  before delete on contacts
  for each row execute function invalidate_drafts_on_contact_change();

-- 2. One active research/collection job per user, enforced atomically.
create unique index runs_one_active_per_user on runs (workspace_id, requested_by)
  where status in ('queued', 'running') and job_type in ('discover', 'research', 'refresh') and requested_by is not null;

-- 3. The migration ledger is not readable or writable through Supabase's API roles.
alter table if exists schema_migrations enable row level security;
