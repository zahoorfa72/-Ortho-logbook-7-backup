-- No ordinary workspace administrator can promote an Auth user or pending
-- invitation to admin. Only the original clinic workspace creator may grant
-- an additional admin role. The owner-approved signup flow is also owner-only.

create or replace function ortho_logbook.add_workspace_member(
 p_workspace_id uuid,
 p_user_id uuid,
 p_role text,
 p_can_edit_patients boolean default false,
 p_full_app_access boolean default false
) returns void
language plpgsql
security definer
set search_path=''
as $function$
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
   raise exception 'Only a workspace administrator can add members';
 end if;
 if p_role not in ('admin','doctor','staff') then
   raise exception 'Invalid role';
 end if;
 if p_role='admin' and not exists (
   select 1 from ortho_logbook.workspaces w
   where w.id=p_workspace_id and w.created_by=auth.uid()
 ) then
   raise exception 'Only the clinic workspace owner can grant administrator access';
 end if;
 if not exists(select 1 from auth.users where id=p_user_id) then
   raise exception 'The invited user must first create a Supabase Auth account';
 end if;
 insert into ortho_logbook.workspace_members
   (workspace_id,user_id,role,can_edit_patients,full_app_access,active)
 values
   (p_workspace_id,p_user_id,p_role,p_can_edit_patients,p_full_app_access,true)
 on conflict(workspace_id,user_id) do update
   set role=excluded.role,
       can_edit_patients=excluded.can_edit_patients,
       full_app_access=excluded.full_app_access,
       active=true;
end;
$function$;

create or replace function ortho_logbook.update_workspace_member_permissions_by_email(
 p_workspace_id uuid,
 p_email text,
 p_role text,
 p_can_edit_patients boolean,
 p_full_app_access boolean
) returns boolean
language plpgsql
security definer
set search_path=''
as $function$
declare
 v_email text;
 v_user_id uuid;
 v_active boolean;
 v_updated boolean := false;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
   raise exception 'Only a workspace administrator can update member permissions';
 end if;
 v_email := lower(trim(coalesce(p_email,'')));
 if p_role not in ('admin','doctor','staff') then
   raise exception 'Invalid workspace role';
 end if;
 if p_role='admin' and not exists (
   select 1 from ortho_logbook.workspaces w
   where w.id=p_workspace_id and w.created_by=auth.uid()
 ) then
   raise exception 'Only the clinic workspace owner can grant administrator access';
 end if;

 select id into v_user_id
 from auth.users where lower(email)=v_email limit 1;

 if v_user_id is not null then
   update ortho_logbook.workspace_members
    set role=p_role,
        can_edit_patients=p_can_edit_patients,
        full_app_access=p_full_app_access
    where workspace_id=p_workspace_id and user_id=v_user_id
    returning active into v_active;
   v_updated := found;
 end if;

 if not v_updated then
   update ortho_logbook.workspace_invitations
    set role=p_role,
        can_edit_patients=p_can_edit_patients,
        full_app_access=p_full_app_access
    where workspace_id=p_workspace_id and email=v_email and accepted_at is null
    returning active into v_active;
   v_updated := found;
 end if;

 if not v_updated then
   raise exception 'This email is not a member or pending invitation in the workspace';
 end if;
 return coalesce(v_active,false);
end;
$function$;

revoke all on function ortho_logbook.add_workspace_member(uuid,uuid,text,boolean,boolean) from public,anon;
revoke all on function ortho_logbook.update_workspace_member_permissions_by_email(uuid,text,text,boolean,boolean) from public,anon;
grant execute on function ortho_logbook.add_workspace_member(uuid,uuid,text,boolean,boolean) to authenticated;
grant execute on function ortho_logbook.update_workspace_member_permissions_by_email(uuid,text,text,boolean,boolean) to authenticated;

notify pgrst, 'reload schema';