-- Only the pre-configured Ortho/Supabase bootstrap owner may create the
-- first workspace administrator on a fresh project. The allowlist is private:
-- ordinary authenticated users cannot read or write it.
create table if not exists ortho_logbook.workspace_bootstrap_owners (
  user_id uuid primary key references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);
alter table ortho_logbook.workspace_bootstrap_owners enable row level security;
revoke all on table ortho_logbook.workspace_bootstrap_owners from public, anon, authenticated;

-- For this already-provisioned project, preserve the original creator as the
-- only bootstrap owner. On a new project the list is intentionally empty and
-- must be provisioned by the Supabase project owner via the SQL dashboard.
insert into ortho_logbook.workspace_bootstrap_owners(user_id)
select w.created_by
from ortho_logbook.workspaces w
order by w.created_at asc
limit 1
on conflict (user_id) do nothing;

create or replace function ortho_logbook.create_workspace(p_name text default 'Ortho Logbook')
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if not exists (
    select 1 from ortho_logbook.workspace_bootstrap_owners o
    where o.user_id=auth.uid()
  ) then
    raise exception 'Only the configured Supabase/clinic bootstrap owner can create the first workspace administrator';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ortho_logbook_single_clinic_workspace', 0));

  if exists (
    select 1 from ortho_logbook.workspace_members
    where user_id=auth.uid() and active
  ) then
    raise exception 'This account already belongs to an active workspace';
  end if;

  if exists (select 1 from ortho_logbook.workspaces) then
    raise exception 'The clinic workspace already exists. Ask its administrator to invite this account.';
  end if;

  insert into ortho_logbook.workspaces(name, created_by)
  values (coalesce(nullif(trim(p_name), ''), 'Ortho Logbook'), auth.uid())
  returning id into v_id;

  insert into ortho_logbook.workspace_members
    (workspace_id,user_id,role,can_edit_patients,full_app_access)
  values (v_id,auth.uid(),'admin',true,true);

  return v_id;
end;
$function$;

revoke all on function ortho_logbook.create_workspace(text) from public, anon;
grant execute on function ortho_logbook.create_workspace(text) to authenticated;

notify pgrst, 'reload schema';