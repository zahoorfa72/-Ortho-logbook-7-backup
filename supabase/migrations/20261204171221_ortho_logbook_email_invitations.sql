create table if not exists ortho_logbook.workspace_invitations (
 id uuid primary key default gen_random_uuid(),
 workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 email text not null,
 role text not null check(role in ('admin','doctor','staff')),
 can_edit_patients boolean not null default false,
 full_app_access boolean not null default false,
 invited_by uuid not null references auth.users(id) on delete restrict,
 accepted_user_id uuid references auth.users(id) on delete set null,
 created_at timestamptz not null default now(),
 accepted_at timestamptz,
 unique(workspace_id,email)
);
alter table ortho_logbook.workspace_invitations enable row level security;
revoke all on ortho_logbook.workspace_invitations from public,anon,authenticated;
grant select on ortho_logbook.workspace_invitations to authenticated;
create policy "workspace admins read invitations"
 on ortho_logbook.workspace_invitations for select to authenticated
 using(ortho_logbook.is_admin(workspace_id));

create or replace function ortho_logbook.invite_workspace_member_by_email(
 p_workspace_id uuid,p_email text,p_role text,p_can_edit_patients boolean default false,p_full_app_access boolean default false
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_email text; v_user_id uuid; v_invitation_id uuid;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
  raise exception 'Only a workspace administrator can invite members';
 end if;
 v_email := lower(trim(coalesce(p_email,'')));
 if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
  raise exception 'A valid email address is required';
 end if;
 if p_role not in ('admin','doctor','staff') then raise exception 'Invalid workspace role'; end if;
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is not null then
  insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
  values(p_workspace_id,v_user_id,p_role,p_can_edit_patients,p_full_app_access,true)
  on conflict(workspace_id,user_id) do update set role=excluded.role,
   can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
  return v_user_id;
 end if;
 insert into ortho_logbook.workspace_invitations(workspace_id,email,role,can_edit_patients,full_app_access,invited_by)
 values(p_workspace_id,v_email,p_role,p_can_edit_patients,p_full_app_access,auth.uid())
 on conflict(workspace_id,email) do update set role=excluded.role,
  can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,
  invited_by=excluded.invited_by,created_at=now(),accepted_user_id=null,accepted_at=null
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
  where email=v_email and accepted_at is null order by created_at asc limit 1 for update;
 if not found then return null; end if;
 insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access,active)
 values(v_invitation.workspace_id,auth.uid(),v_invitation.role,v_invitation.can_edit_patients,v_invitation.full_app_access,true)
 on conflict(workspace_id,user_id) do update set role=excluded.role,
  can_edit_patients=excluded.can_edit_patients,full_app_access=excluded.full_app_access,active=true;
 update ortho_logbook.workspace_invitations set accepted_user_id=auth.uid(),accepted_at=now() where id=v_invitation.id;
 return v_invitation.workspace_id;
end; $$;

revoke all on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) from public,anon;
revoke all on function ortho_logbook.accept_workspace_invitation() from public,anon;
grant execute on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) to authenticated;
grant execute on function ortho_logbook.accept_workspace_invitation() to authenticated;
