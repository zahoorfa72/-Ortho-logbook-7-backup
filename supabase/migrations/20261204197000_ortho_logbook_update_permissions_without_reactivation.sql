create or replace function ortho_logbook.update_workspace_member_permissions_by_email(
 p_workspace_id uuid,p_email text,p_role text,p_can_edit_patients boolean,p_full_app_access boolean
) returns boolean language plpgsql security definer set search_path='' as $$
declare v_email text; v_user_id uuid; v_active boolean; v_updated boolean := false;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can update member permissions'; end if;
 v_email := lower(trim(coalesce(p_email,'')));
 if p_role not in ('admin','doctor','staff') then raise exception 'Invalid workspace role'; end if;
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is not null then
  update ortho_logbook.workspace_members
   set role=p_role,can_edit_patients=p_can_edit_patients,full_app_access=p_full_app_access
   where workspace_id=p_workspace_id and user_id=v_user_id
   returning active into v_active;
  v_updated := found;
 end if;
 if not v_updated then
  update ortho_logbook.workspace_invitations
   set role=p_role,can_edit_patients=p_can_edit_patients,full_app_access=p_full_app_access
   where workspace_id=p_workspace_id and email=v_email and accepted_at is null
   returning active into v_active;
  v_updated := found;
 end if;
 if not v_updated then raise exception 'This email is not a member or pending invitation in the workspace'; end if;
 return coalesce(v_active,false);
end; $$;
revoke all on function ortho_logbook.update_workspace_member_permissions_by_email(uuid,text,text,boolean,boolean) from public,anon;
grant execute on function ortho_logbook.update_workspace_member_permissions_by_email(uuid,text,text,boolean,boolean) to authenticated;
