create or replace function ortho_logbook.list_workspace_members(p_workspace_id uuid)
returns table(
 user_id uuid,
 email text,
 display_name text,
 role text,
 can_edit_patients boolean,
 full_app_access boolean,
 active boolean,
 created_at timestamptz
) language sql stable security definer set search_path='' as $$
 select m.user_id,
        coalesce(u.email,''),
        coalesce(nullif(u.raw_user_meta_data->>'display_name',''),nullif(u.raw_user_meta_data->>'full_name',''),coalesce(u.email,'')),
        m.role,m.can_edit_patients,m.full_app_access,m.active,m.created_at
 from ortho_logbook.workspace_members m
 join auth.users u on u.id=m.user_id
 where m.workspace_id=p_workspace_id
   and ortho_logbook.is_admin(p_workspace_id)
 order by m.created_at asc;
$$;
revoke all on function ortho_logbook.list_workspace_members(uuid) from public,anon;
grant execute on function ortho_logbook.list_workspace_members(uuid) to authenticated;
