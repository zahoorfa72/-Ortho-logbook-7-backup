-- Require explicit administrator approval before an invited account can access a workspace.
alter table ortho_logbook.workspace_invitations
  add column if not exists approved boolean not null default false;

create or replace function ortho_logbook.invite_workspace_member_by_email(
  p_workspace_id uuid,
  p_email text,
  p_role text,
  p_can_edit_patients boolean default false,
  p_full_app_access boolean default false
) returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_email text;
  v_invitation_id uuid;
  v_at integer;
begin
  if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
    raise exception 'Only a workspace administrator can invite members';
  end if;
  v_email := lower(trim(coalesce(p_email,'')));
  v_at := position('@' in v_email);
  if v_at <= 1
     or position('@' in substring(v_email from v_at+1)) > 0
     or position('.' in substring(v_email from v_at+1)) <= 1
     or right(v_email,1) = '.'
     or v_email ~ '[[:space:]]' then
    raise exception 'A valid email address is required';
  end if;
  if p_role not in ('doctor','staff') then
    raise exception 'Only doctor and staff accounts can be invited';
  end if;

  insert into ortho_logbook.workspace_invitations(
    workspace_id,email,role,can_edit_patients,full_app_access,invited_by,active,approved,accepted_user_id,accepted_at,created_at
  )
  values(
    p_workspace_id,v_email,p_role,coalesce(p_can_edit_patients,false),
    coalesce(p_full_app_access,false),auth.uid(),true,false,null,null,now()
  )
  on conflict(workspace_id,email) do update set
    role=excluded.role,
    can_edit_patients=excluded.can_edit_patients,
    full_app_access=excluded.full_app_access,
    invited_by=excluded.invited_by,
    active=true,
    approved=false,
    accepted_user_id=null,
    accepted_at=null,
    created_at=now()
  returning id into v_invitation_id;

  return v_invitation_id;
end;
$function$;

create or replace function ortho_logbook.approve_workspace_invitation(p_invitation_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_invitation ortho_logbook.workspace_invitations%rowtype;
  v_user_id uuid;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  select * into v_invitation
  from ortho_logbook.workspace_invitations
  where id=p_invitation_id
  for update;
  if not found then raise exception 'Invitation not found'; end if;
  if not ortho_logbook.is_admin(v_invitation.workspace_id) then
    raise exception 'Only a workspace administrator can approve members';
  end if;
  if not v_invitation.active then raise exception 'This invitation is paused'; end if;
  if v_invitation.accepted_at is not null then return v_invitation.accepted_user_id; end if;

  select id into v_user_id from auth.users
  where lower(email)=lower(v_invitation.email) limit 1;
  if v_user_id is null then raise exception 'The member has not completed account setup yet'; end if;

  insert into ortho_logbook.workspace_members(
    workspace_id,user_id,role,can_edit_patients,full_app_access,active
  )
  values(
    v_invitation.workspace_id,v_user_id,v_invitation.role,
    v_invitation.can_edit_patients,v_invitation.full_app_access,true
  )
  on conflict(workspace_id,user_id) do update set
    role=excluded.role,
    can_edit_patients=excluded.can_edit_patients,
    full_app_access=excluded.full_app_access,
    active=true;

  update ortho_logbook.workspace_invitations
  set approved=true,accepted_user_id=v_user_id,accepted_at=now()
  where id=p_invitation_id;
  return v_user_id;
end;
$function$;

-- Older app versions must not be able to grant themselves access by accepting an invite.
create or replace function ortho_logbook.accept_workspace_invitation()
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  -- Compatibility no-op: only approve_workspace_invitation may create membership.
  return null;
end;
$function$;

revoke all on function ortho_logbook.approve_workspace_invitation(uuid) from public, anon;
grant execute on function ortho_logbook.approve_workspace_invitation(uuid) to authenticated;
revoke all on function ortho_logbook.accept_workspace_invitation() from public, anon;
grant execute on function ortho_logbook.accept_workspace_invitation() to authenticated;
revoke all on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) from public, anon;
grant execute on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) to authenticated;

notify pgrst, 'reload schema';
