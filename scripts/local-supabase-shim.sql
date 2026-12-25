-- Applied ONLY to non-Supabase Postgres (local dev/test) so the same migrations and
-- RLS policies run unchanged. Mimics the pieces of Supabase the schema relies on.
do $$ begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;
create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema public, auth to anon, authenticated;
-- Supabase grants table privileges to these roles by default; RLS is the gate.
alter default privileges in schema public grant all on tables to anon, authenticated;
