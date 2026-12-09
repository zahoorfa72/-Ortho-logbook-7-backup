-- Expired pending/approved requests must not prevent an applicant from
-- submitting a fresh owner-approval request after the 24-hour request window.
drop index if exists ortho_logbook.admin_signup_requests_one_open_per_email;
create unique index if not exists admin_signup_requests_one_pending_per_email
  on ortho_logbook.admin_signup_requests(workspace_id,lower(email))
  where status='pending';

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

  update ortho_logbook.admin_signup_requests
    set status='rejected'
  where workspace_id=v_workspace_id
    and lower(email)=v_email
    and status in ('pending','approved')
    and expires_at <= now();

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

notify pgrst, 'reload schema';