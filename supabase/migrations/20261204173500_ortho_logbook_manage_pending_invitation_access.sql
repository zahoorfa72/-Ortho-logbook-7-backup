alter table ortho_logbook.workspace_invitations
 add column if not exists active boolean not null default true;

create or replace function ortho_logbook.invite_workspace_member_by_email(
 p_workspace_id uuid,p_email text,p_role text,p_can_edit_patients boolean default false,p_full_app_access boolean default false
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_email text; v_user_id uuid; v_invitation_id uuid;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can invite members'; end if;
 v_email := lower(trim(coalesce(p_email,'')));
 if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'A valid email address is required'; end if;
 if p_role not in ('admin','doctor','staff') then raise exception 'Invalid workspace role'; end if;
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is not null then
  insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
  values(p_workspace_id,v_user_id,p_role,p_can_edit_patients,p_full_app_access,true)
  on conflict(workspace_id,user_id) do update set role=excluded.role,
   can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
  return v_user_id;
 end if;
 insert into ortho_logbook.workspace_invitations(workspace_id,email,role,can_edit_patients,full_app_access,invited_by,active)
 values(p_workspace_id,v_email,p_role,p_can_edit_patients,p_full_app_access,auth.uid(),true)
 on conflict(workspace_id,email) do update set role=excluded.role,
  can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,
  invited_by=excluded.invited_by,created_at=now(),accepted_user_id=null,accepted_at=null,active=true
 returning id into v_invitation_id;
 return v_invitation_id;
end; $$;

create or replace function ortho_logbook.accept_workspace_invitation()
returns uuid language plpgsql security definer set search_path='' as $$
declare v_email text; v_invitation ortho_logbook.workspace_invitations%rowtype;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 select lower(email) into v_email from auth.users where id=auth.uid();
 if v_email is null then raise exception 'Authenticated email not found'; end if;
 select * into v_invitation from ortho_logbook.workspace_invitations
  where email=v_email and accepted_at is null and active=true order by created_at asc limit 1 for update;
 if not found then return null; end if;
 insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
 values(v_invitation.workspace_id,auth.uid(),v_invitation.role,v_invitation.can_edit_patients,v_invitation.full_app_access,true)
 on conflict(workspace_id,user_id) do update set role=excluded.role,
  can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
 update ortho_logbook.workspace_invitations set accepted_user_id=auth.uid(),accepted_at=now() where id=v_invitation.id;
 return v_invitation.workspace_id;
end; $$;

create or replace function ortho_logbook.set_workspace_member_active_by_email(
 p_workspace_id uuid,p_email text,p_active boolean
) returns void language plpgsql security definer set search_path='' as $$
declare v_user_id uuid; v_email text;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can change member access'; end if;
 v_email := lower(trim(coalesce(p_email,'')));
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is null then
  update ortho_logbook.workspace_invitations set active=p_active where workspace_id=p_workspace_id and email=v_email and accepted_at is null;
  if not found and p_active then raise exception 'This email has no pending Ortho invitation'; end if;
  return;
 end if;
 if v_user_id=auth.uid() and not p_active then raise exception 'Administrators cannot disable their own workspace access'; end if;
 update ortho_logbook.workspace_members set active=p_active where workspace_id=p_workspace_id and user_id=v_user_id;
 if not found and p_active then raise exception 'This email is not a member of the workspace'; end if;
end; $$;

revoke all on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) from public,anon;
revoke all on function ortho_logbook.accept_workspace_invitation() from public,anon;
revoke all on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) from public,anon;
grant execute on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) to authenticated;
grant execute on function ortho_logbook.accept_workspace_invitation() to authenticated;
grant execute on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) to authenticated;
