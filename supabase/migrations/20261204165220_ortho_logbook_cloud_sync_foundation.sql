-- Ortho Logbook cloud sync foundation. All data stays in ortho_logbook.
create extension if not exists pgcrypto;

create table if not exists ortho_logbook.workspaces (
 id uuid primary key default gen_random_uuid(), name text not null default 'Ortho Logbook',
 created_by uuid not null references auth.users(id) on delete restrict, created_at timestamptz not null default now()
);
create table if not exists ortho_logbook.workspace_members (
 workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 role text not null check(role in ('admin','doctor','staff')),
 can_edit_patients boolean not null default false, full_app_access boolean not null default false,
 active boolean not null default true, created_at timestamptz not null default now(),
 primary key(workspace_id,user_id)
);
create index if not exists ortho_members_user_idx on ortho_logbook.workspace_members(user_id,active);
create table if not exists ortho_logbook.devices (
 id uuid primary key default gen_random_uuid(), workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade, device_label text not null default 'Mobile device',
 last_seen_at timestamptz not null default now(), created_at timestamptz not null default now()
);
create index if not exists ortho_devices_member_idx on ortho_logbook.devices(workspace_id,user_id);
create table if not exists ortho_logbook.change_requests (
 id uuid primary key default gen_random_uuid(), workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 requested_by uuid not null references auth.users(id) on delete restrict, device_id uuid,
 entity_type text not null, entity_id text not null, operation text not null check(operation in ('upsert','delete')),
 payload jsonb not null default '{}'::jsonb check(jsonb_typeof(payload)='object'),
 base_version bigint not null default 0, status text not null default 'pending' check(status in ('pending','approved','declined')),
 reviewed_by uuid references auth.users(id), reviewed_at timestamptz, review_note text, created_at timestamptz not null default now()
);
create index if not exists ortho_requests_review_idx on ortho_logbook.change_requests(workspace_id,status,created_at);
create table if not exists ortho_logbook.records (
 workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 entity_type text not null, entity_id text not null, payload jsonb not null check(jsonb_typeof(payload)='object'),
 version bigint not null default 1, deleted boolean not null default false,
 updated_by uuid not null references auth.users(id), updated_at timestamptz not null default now(),
 last_change_request_id uuid references ortho_logbook.change_requests(id),
 primary key(workspace_id,entity_type,entity_id)
);
create index if not exists ortho_records_updated_idx on ortho_logbook.records(workspace_id,updated_at);
create table if not exists ortho_logbook.change_events (
 id bigint generated always as identity primary key, workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 request_id uuid not null unique references ortho_logbook.change_requests(id) on delete restrict,
 entity_type text not null, entity_id text not null, operation text not null, version bigint not null,
 payload jsonb not null, changed_by uuid not null references auth.users(id), approved_by uuid not null references auth.users(id),
 created_at timestamptz not null default now()
);
create index if not exists ortho_events_cursor_idx on ortho_logbook.change_events(workspace_id,id);
create table if not exists ortho_logbook.sync_cursors (
 workspace_id uuid not null references ortho_logbook.workspaces(id) on delete cascade,
 device_id uuid not null references ortho_logbook.devices(id) on delete cascade,
 last_event_id bigint not null default 0, updated_at timestamptz not null default now(), primary key(workspace_id,device_id)
);

alter table ortho_logbook.workspaces enable row level security;
alter table ortho_logbook.workspace_members enable row level security;
alter table ortho_logbook.devices enable row level security;
alter table ortho_logbook.change_requests enable row level security;
alter table ortho_logbook.records enable row level security;
alter table ortho_logbook.change_events enable row level security;
alter table ortho_logbook.sync_cursors enable row level security;

create or replace function ortho_logbook.is_member(p_workspace_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from ortho_logbook.workspace_members m where m.workspace_id=p_workspace_id and m.user_id=(select auth.uid()) and m.active);
$$;
create or replace function ortho_logbook.is_admin(p_workspace_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from ortho_logbook.workspace_members m where m.workspace_id=p_workspace_id and m.user_id=(select auth.uid()) and m.active and m.role='admin');
$$;
revoke all on function ortho_logbook.is_member(uuid) from public;
revoke all on function ortho_logbook.is_admin(uuid) from public;

create policy "members read own workspaces" on ortho_logbook.workspaces for select to authenticated using(ortho_logbook.is_member(id));
create policy "members read workspace membership" on ortho_logbook.workspace_members for select to authenticated using(ortho_logbook.is_member(workspace_id));
create policy "members read devices" on ortho_logbook.devices for select to authenticated using(ortho_logbook.is_member(workspace_id));
create policy "members register own device" on ortho_logbook.devices for insert to authenticated with check(user_id=(select auth.uid()) and ortho_logbook.is_member(workspace_id));
create policy "members update own device" on ortho_logbook.devices for update to authenticated using(user_id=(select auth.uid()) and ortho_logbook.is_member(workspace_id)) with check(user_id=(select auth.uid()) and ortho_logbook.is_member(workspace_id));
create policy "members read own requests and admins read all" on ortho_logbook.change_requests for select to authenticated using(requested_by=(select auth.uid()) or ortho_logbook.is_admin(workspace_id));
create policy "members read approved records" on ortho_logbook.records for select to authenticated using(ortho_logbook.is_member(workspace_id));
create policy "members read approved events" on ortho_logbook.change_events for select to authenticated using(ortho_logbook.is_member(workspace_id));
create policy "members read own sync cursor" on ortho_logbook.sync_cursors for select to authenticated using(exists(select 1 from ortho_logbook.devices d where d.id=device_id and d.user_id=(select auth.uid()) and d.workspace_id=sync_cursors.workspace_id));

create or replace function ortho_logbook.create_workspace(p_name text default 'Ortho Logbook') returns uuid
language plpgsql security definer set search_path='' as $$
declare v_id uuid;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 if exists(select 1 from ortho_logbook.workspace_members where user_id=auth.uid() and active) then raise exception 'This account already belongs to an active workspace'; end if;
 insert into ortho_logbook.workspaces(name,created_by) values(coalesce(nullif(trim(p_name),''),'Ortho Logbook'),auth.uid()) returning id into v_id;
 insert into ortho_logbook.workspace_members(workspace_id,user_id,role,can_edit_patients,full_app_access) values(v_id,auth.uid(),'admin',true,true);
 return v_id;
end; $$;

create or replace function ortho_logbook.submit_change_request(p_workspace_id uuid,p_device_id uuid,p_entity_type text,p_entity_id text,p_operation text,p_payload jsonb,p_base_version bigint default 0)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid;
begin
 if auth.uid() is null or not ortho_logbook.is_member(p_workspace_id) then raise exception 'Workspace membership required'; end if;
 if p_operation not in ('upsert','delete') then raise exception 'Unsupported operation'; end if;
 if nullif(trim(p_entity_type),'') is null or nullif(trim(p_entity_id),'') is null then raise exception 'Entity type and ID are required'; end if;
 if p_payload is null or jsonb_typeof(p_payload)<>'object' then raise exception 'Payload must be a JSON object'; end if;
 if p_device_id is not null and not exists(select 1 from ortho_logbook.devices d where d.id=p_device_id and d.workspace_id=p_workspace_id and d.user_id=auth.uid()) then raise exception 'Device access denied'; end if;
 insert into ortho_logbook.change_requests(workspace_id,requested_by,device_id,entity_type,entity_id,operation,payload,base_version)
 values(p_workspace_id,auth.uid(),p_device_id,trim(p_entity_type),trim(p_entity_id),p_operation,p_payload,greatest(coalesce(p_base_version,0),0)) returning id into v_id;
 return v_id;
end; $$;

create or replace function ortho_logbook.review_change_request(p_request_id uuid,p_decision text,p_note text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r ortho_logbook.change_requests%rowtype; v_version bigint; v_event bigint;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 select * into r from ortho_logbook.change_requests where id=p_request_id for update;
 if not found then raise exception 'Change request not found'; end if;
 if not ortho_logbook.is_admin(r.workspace_id) then raise exception 'Only workspace administrators can review changes'; end if;
 if r.status<>'pending' then raise exception 'Change request has already been reviewed'; end if;
 if p_decision not in ('approve','decline') then raise exception 'Decision must be approve or decline'; end if;
 if p_decision='decline' then
  update ortho_logbook.change_requests set status='declined',reviewed_by=auth.uid(),reviewed_at=now(),review_note=p_note where id=p_request_id;
  return jsonb_build_object('status','declined','request_id',p_request_id);
 end if;
 select coalesce(max(version),0)+1 into v_version from ortho_logbook.records where workspace_id=r.workspace_id and entity_type=r.entity_type and entity_id=r.entity_id;
 insert into ortho_logbook.records(workspace_id,entity_type,entity_id,payload,version,deleted,updated_by,last_change_request_id)
 values(r.workspace_id,r.entity_type,r.entity_id,r.payload,v_version,r.operation='delete',r.requested_by,r.id)
 on conflict(workspace_id,entity_type,entity_id) do update set payload=excluded.payload,version=excluded.version,deleted=excluded.deleted,updated_by=excluded.updated_by,updated_at=now(),last_change_request_id=excluded.last_change_request_id
 returning version into v_version;
 update ortho_logbook.change_requests set status='approved',reviewed_by=auth.uid(),reviewed_at=now(),review_note=p_note where id=p_request_id;
 insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,version,payload,changed_by,approved_by)
 values(r.workspace_id,r.id,r.entity_type,r.entity_id,r.operation,v_version,r.payload,r.requested_by,auth.uid()) returning id into v_event;
 return jsonb_build_object('status','approved','request_id',p_request_id,'event_id',v_event,'version',v_version);
end; $$;

create or replace function ortho_logbook.get_changes(p_workspace_id uuid,p_after_event_id bigint default 0,p_limit integer default 500)
returns setof ortho_logbook.change_events language sql stable security definer set search_path='' as $$
 select e.* from ortho_logbook.change_events e where e.workspace_id=p_workspace_id and e.id>greatest(coalesce(p_after_event_id,0),0)
 and ortho_logbook.is_member(p_workspace_id) order by e.id asc limit least(greatest(coalesce(p_limit,500),1),1000);
$$;
create or replace function ortho_logbook.save_sync_cursor(p_workspace_id uuid,p_device_id uuid,p_event_id bigint) returns void
language plpgsql security definer set search_path='' as $$
begin
 if not exists(select 1 from ortho_logbook.devices d where d.id=p_device_id and d.workspace_id=p_workspace_id and d.user_id=auth.uid()) or not ortho_logbook.is_member(p_workspace_id) then raise exception 'Device/workspace access denied'; end if;
 insert into ortho_logbook.sync_cursors(workspace_id,device_id,last_event_id) values(p_workspace_id,p_device_id,greatest(coalesce(p_event_id,0),0))
 on conflict(workspace_id,device_id) do update set last_event_id=greatest(ortho_logbook.sync_cursors.last_event_id,excluded.last_event_id),updated_at=now();
end; $$;

revoke all on all tables in schema ortho_logbook from anon,authenticated,public;
revoke all on all sequences in schema ortho_logbook from anon,authenticated,public;
grant usage on schema ortho_logbook to authenticated;
grant select on all tables in schema ortho_logbook to authenticated;
grant insert,update on ortho_logbook.devices to authenticated;
grant usage,select on all sequences in schema ortho_logbook to authenticated;
grant execute on function ortho_logbook.create_workspace(text) to authenticated;
grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint) to authenticated;
grant execute on function ortho_logbook.review_change_request(uuid,text,text) to authenticated;
grant execute on function ortho_logbook.get_changes(uuid,bigint,integer) to authenticated;
grant execute on function ortho_logbook.save_sync_cursor(uuid,uuid,bigint) to authenticated;
alter default privileges for role postgres in schema ortho_logbook revoke all on tables from anon,authenticated,public;
alter default privileges for role postgres in schema ortho_logbook revoke all on sequences from anon,authenticated,public;
alter default privileges for role postgres in schema ortho_logbook revoke execute on functions from public;

do $$
begin
 if exists(select 1 from pg_publication where pubname='supabase_realtime') then
  if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='ortho_logbook' and tablename='change_requests') then alter publication supabase_realtime add table ortho_logbook.change_requests; end if;
  if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='ortho_logbook' and tablename='change_events') then alter publication supabase_realtime add table ortho_logbook.change_events; end if;
 end if;
end $$;
