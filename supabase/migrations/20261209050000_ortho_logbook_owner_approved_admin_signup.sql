-- First administrator accounts require approval from the creator of the
-- clinic workspace. Email OTP is not sent until this approval is recorded.
-- The creator identity is stored in workspaces.created_by and cannot be
-- changed by ordinary workspace members.

create table if not exists ortho_logbook.admin_signup_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
  email text not null,
  display_name text not null,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','completed')),
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  activated_user_id uuid references auth.users(id),
  activated_at timestamptz
);

create index if not exists admin_signup_requests_owner_status_idx
  on ortho_logbook.admin_signup_requests(workspace_id,status,requested_at desc);
create unique index if not exists admin_signup_requests_one_open_per_email
  on ortho_logbook.admin_signup_requests(workspace_id,lower(email))
  where status in ('pending','approved');

alter table ortho_logbook.admin_signup_requests enable row level security;
revoke all on table ortho_logbook.admin_signup_requests from public, anon, authenticated;
grant usage on schema ortho_logbook to anon, authenticated;

create or replace function ortho_logbook.request_admin_account(
  p_display_name text,
  p_email text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_workspace_id uuid;
  v_email text := lower(trim(coalesce(p_email,'')));
  v_name text := trim(coalesce(p_display_name,''));
  v_request_id uuid;
begin
  if length(v_name) < 2 or length(v_name) > 120 then
    raise exception 'Enter a valid name for the administrator request';
  end if;
  if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'Enter a valid email address';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ortho_admin_signup:' || v_email,0));

  select w.id into v_workspace_id
  from ortho_logbook.workspaces w
  order by w.created_at asc
  limit 1;
  if v_workspace_id is null then
    raise exception 'The clinic workspace has not been initialized by its owner';
  end if;

  if exists (
    select 1 from ortho_logbook.workspace_members m
    join auth.users u on u.id=m.user_id
    where m.workspace_id=v_workspace_id and m.active
      and m.role='admin' and lower(u.email)=v_email
  ) then
    raise exception 'This email is already an active clinic administrator';
  end if;

  select r.id into v_request_id
  from ortho_logbook.admin_signup_requests r
  where r.workspace_id=v_workspace_id
    and lower(r.email)=v_email
    and r.status in ('pending','approved')
    and r.expires_at > now()
  order by r.requested_at desc
  limit 1;

  if v_request_id is not null then
    return v_request_id;
  end if;

  insert into ortho_logbook.admin_signup_requests
    (workspace_id,email,display_name,status,requested_at,expires_at)
  values
    (v_workspace_id,v_email,v_name,'pending',now(),now()+interval '24 hours')
  returning id into v_request_id;

  return v_request_id;
end;
$function$;

create or replace function ortho_logbook.get_admin_account_request(
  p_request_id uuid,
  p_email text
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
  select jsonb_build_object(
    'id',r.id,
    'status',case when r.expires_at <= now() and r.status in ('pending','approved') then 'expired' else r.status end,
    'expires_at',r.expires_at,
    'reviewed_at',r.reviewed_at
  )
  from ortho_logbook.admin_signup_requests r
  where r.id=p_request_id
    and lower(r.email)=lower(trim(coalesce(p_email,'')))
  limit 1;
$function$;

create or replace function ortho_logbook.is_clinic_workspace_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from ortho_logbook.workspaces w
    where w.created_by=(select auth.uid())
  );
$function$;

create or replace function ortho_logbook.list_admin_account_requests()
returns table (
  id uuid,
  email text,
  display_name text,
  status text,
  requested_at timestamptz,
  expires_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null or not ortho_logbook.is_clinic_workspace_owner() then
    raise exception 'Only the clinic workspace owner can review administrator requests';
  end if;
  return query
  select r.id,r.email,r.display_name,
    case when r.expires_at <= now() and r.status in ('pending','approved') then 'expired' else r.status end,
    r.requested_at,r.expires_at
  from ortho_logbook.admin_signup_requests r
  order by r.requested_at desc
  limit 100;
end;
$function$;

create or replace function ortho_logbook.review_admin_account_request(
  p_request_id uuid,
  p_decision text
) returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_request ortho_logbook.admin_signup_requests%rowtype;
begin
  if auth.uid() is null or not ortho_logbook.is_clinic_workspace_owner() then
    raise exception 'Only the clinic workspace owner can approve administrator accounts';
  end if;
  if p_decision not in ('approve','reject') then
    raise exception 'Decision must be approve or reject';
  end if;

  select * into v_request
  from ortho_logbook.admin_signup_requests
  where id=p_request_id
  for update;
  if not found then raise exception 'Administrator request not found'; end if;
  if v_request.status <> 'pending' then
    raise exception 'This request is no longer pending';
  end if;
  if v_request.expires_at <= now() then
    update ortho_logbook.admin_signup_requests
      set status='rejected',reviewed_by=auth.uid(),reviewed_at=now()
      where id=p_request_id;
    return 'expired';
  end if;

  update ortho_logbook.admin_signup_requests
    set status=case when p_decision='approve' then 'approved' else 'rejected' end,
        reviewed_by=auth.uid(),reviewed_at=now()
  where id=p_request_id;

  return case when p_decision='approve' then 'approved' else 'rejected' end;
end;
$function$;

create or replace function ortho_logbook.activate_approved_admin_account(
  p_request_id uuid
) returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_request ortho_logbook.admin_signup_requests%rowtype;
  v_user_id uuid := (select auth.uid());
  v_email text;
begin
  if v_user_id is null then raise exception 'Sign in with the verified Supabase account first'; end if;

  select lower(u.email) into v_email
  from auth.users u
  where u.id=v_user_id and u.email_confirmed_at is not null;

  if v_email is null then
    raise exception 'Verify the email address with its Supabase OTP before activating this administrator account';
  end if;

  select * into v_request
  from ortho_logbook.admin_signup_requests
  where id=p_request_id
  for update;
  if not found then raise exception 'Administrator approval request not found'; end if;
  if lower(v_request.email) <> v_email then
    raise exception 'The verified Supabase email does not match the approved administrator request';
  end if;
  if v_request.status <> 'approved' then
    raise exception 'The clinic workspace owner has not approved this administrator request';
  end if;
  if v_request.expires_at <= now() then
    update ortho_logbook.admin_signup_requests set status='rejected' where id=p_request_id;
    raise exception 'This administrator approval has expired; submit a new request';
  end if;

  if exists (
    select 1 from ortho_logbook.workspace_members m
    where m.user_id=v_user_id and m.active and m.workspace_id<>v_request.workspace_id
  ) then
    raise exception 'This Supabase account already belongs to another active workspace';
  end if;

  insert into ortho_logbook.workspace_members
    (workspace_id,user_id,role,can_edit_patients,full_app_access,active)
  values
    (v_request.workspace_id,v_user_id,'admin',true,true,true)
  on conflict (workspace_id,user_id) do update
    set role='admin',can_edit_patients=true,full_app_access=true,active=true;

  update ortho_logbook.admin_signup_requests
    set status='completed',activated_user_id=v_user_id,activated_at=now()
  where id=p_request_id;

  return v_request.workspace_id;
end;
$function$;

revoke all on function ortho_logbook.request_admin_account(text,text) from public;
revoke all on function ortho_logbook.get_admin_account_request(uuid,text) from public;
revoke all on function ortho_logbook.is_clinic_workspace_owner() from public;
revoke all on function ortho_logbook.list_admin_account_requests() from public,anon;
revoke all on function ortho_logbook.review_admin_account_request(uuid,text) from public,anon;
revoke all on function ortho_logbook.activate_approved_admin_account(uuid) from public,anon;

grant execute on function ortho_logbook.request_admin_account(text,text) to anon,authenticated;
grant execute on function ortho_logbook.get_admin_account_request(uuid,text) to anon,authenticated;
grant execute on function ortho_logbook.is_clinic_workspace_owner() to authenticated;
grant execute on function ortho_logbook.list_admin_account_requests() to authenticated;
grant execute on function ortho_logbook.review_admin_account_request(uuid,text) to authenticated;
grant execute on function ortho_logbook.activate_approved_admin_account(uuid) to authenticated;

notify pgrst, 'reload schema';
