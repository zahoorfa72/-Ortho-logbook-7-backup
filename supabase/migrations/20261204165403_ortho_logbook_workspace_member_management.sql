create or replace function ortho_logbook.add_workspace_member(
 p_workspace_id uuid,p_user_id uuid,p_role text,p_can_edit_patients boolean default false,p_full_app_access boolean default false
) returns void language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can add members'; end if;
 if p_role not in ('admin','doctor','staff') then raise exception 'Invalid role'; end if;
 if not exists(select 1 from auth.users where id=p_user_id) then raise exception 'The invited user must first create a Supabase Auth account'; end if;
 insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
 values(p_workspace_id,p_user_id,p_role,p_can_edit_patients,p_full_app_access,true)
 on conflict(workspace_id,user_id) do update set role=excluded.role,can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
end;
$$;
create or replace function ortho_logbook.remove_workspace_member(p_workspace_id uuid,p_user_id uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then raise exception 'Only a workspace administrator can remove members'; end if;
 if p_user_id=auth.uid() then raise exception 'Administrators cannot remove their own account'; end if;
 update ortho_logbook.workspace_members set active=false where workspace_id=p_workspace_id and user_id=p_user_id;
end;
$$;
grant execute on function ortho_logbook.add_workspace_member(uuid,uuid,text,boolean,boolean) to authenticated;
grant execute on function ortho_logbook.remove_workspace_member(uuid,uuid) to authenticated;
