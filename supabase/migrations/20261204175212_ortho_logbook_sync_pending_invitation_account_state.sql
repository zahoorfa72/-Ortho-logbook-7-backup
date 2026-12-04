create or replace function ortho_logbook.set_workspace_member_active_by_email(
 p_workspace_id uuid,p_email text,p_active boolean
) returns void language plpgsql security definer set search_path='' as $$
declare v_user_id uuid; v_email text; v_updated boolean := false;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can change member access'; end if;
 v_email := lower(trim(coalesce(p_email,'')));
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is not null and v_user_id=auth.uid() and not p_active then
  raise exception 'Administrators cannot disable their own workspace access';
 end if;
 if v_user_id is not null then
  update ortho_logbook.workspace_members set active=p_active where workspace_id=p_workspace_id and user_id=v_user_id;
  v_updated := found;
  update ortho_logbook.workspace_invitations set active=p_active
   where workspace_id=p_workspace_id and email=v_email and accepted_at is null;
  if found then v_updated := true; end if;
 else
  update ortho_logbook.workspace_invitations set active=p_active
   where workspace_id=p_workspace_id and email=v_email and accepted_at is null;
  v_updated := found;
 end if;
 if not v_updated and p_active then raise exception 'This email is not a member or pending invitation in the workspace'; end if;
end; $$;
revoke all on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) from public,anon;
grant execute on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) to authenticated;
