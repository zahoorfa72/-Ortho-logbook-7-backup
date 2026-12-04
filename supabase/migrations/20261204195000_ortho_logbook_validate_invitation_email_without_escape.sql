create or replace function ortho_logbook.invite_workspace_member_by_email(
 p_workspace_id uuid,p_email text,p_role text,p_can_edit_patients boolean default false,p_full_app_access boolean default false
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_email text; v_user_id uuid; v_invitation_id uuid; v_at integer;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can invite members'; end if;
 v_email := lower(trim(coalesce(p_email,'')));
 v_at := position('@' in v_email);
 if v_at<=1 or position('@' in substring(v_email from v_at+1))>0
    or position('.' in substring(v_email from v_at+1))<=1
    or right(v_email,1)='.' or v_email ~ '[[:space:]]' then
  raise exception 'A valid email address is required';
 end if;
 if p_role not in ('admin','doctor','staff') then raise exception 'Invalid workspace role'; end if;
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is not null then
  insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
  values(p_workspace_id,v_user_id,p_role,p_can_edit_patients,p_full_app_access,true)
  on conflict(workspace_id,user_id) do update set role=excluded.role,
   can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
  update ortho_logbook.workspace_invitations
   set accepted_user_id=v_user_id,accepted_at=coalesce(accepted_at,now()),active=true
   where workspace_id=p_workspace_id and email=v_email and accepted_at is null;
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
revoke all on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) from public,anon;
grant execute on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) to authenticated;
