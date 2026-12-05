alter table ortho_logbook.change_requests
  add column if not exists idempotency_key text;

create unique index if not exists change_requests_idempotency_unique
  on ortho_logbook.change_requests(workspace_id, requested_by, idempotency_key)
  where idempotency_key is not null;

create or replace function ortho_logbook.submit_change_request(
 p_workspace_id uuid,p_device_id uuid,p_entity_type text,p_entity_id text,
 p_operation text,p_payload jsonb,p_base_version bigint,p_idempotency_key text
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 v_id uuid;
 v_member ortho_logbook.workspace_members%rowtype;
 v_is_primary_admin boolean := false;
 v_current_version bigint := 0;
 v_event bigint;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 select * into v_member from ortho_logbook.workspace_members
  where workspace_id=p_workspace_id and user_id=auth.uid() and active for share;
 if not found then raise exception 'Workspace membership required'; end if;
 if p_operation not in ('upsert','delete') then raise exception 'Unsupported operation'; end if;
 if nullif(trim(p_entity_type),'') is null or nullif(trim(p_entity_id),'') is null then
  raise exception 'Entity type and ID are required';
 end if;
 if p_entity_type not in (
  'patients','procedures','inventory_categories','inventory','patient_implants','patient_custom_fields',
  'implant_records','expenses','deleted_records','patient_history','inventory_movements',
  'inventory_purchase_receipts','stock_receipts','inventory_yearly_requirements',
  'ortho_intelligence_records','ortho_intelligence_revisions','ortho_knowledge_articles',
  'ortho_intelligence_settings','ortho_sync_settings'
 ) then raise exception 'Unsupported Ortho Logbook record type'; end if;
 if p_payload is null or jsonb_typeof(p_payload)<>'object' then raise exception 'Payload must be a JSON object'; end if;
 if octet_length(p_payload::text)>1048576 then raise exception 'Change payload is too large; split it into smaller records'; end if;
 if ortho_logbook.has_forbidden_sync_field(p_payload,0) then
  raise exception 'Private credentials and local image/file paths cannot be synced';
 end if;
 if v_member.role<>'admin' then
  if p_entity_type in ('patients','patient_history','patient_implants','ortho_intelligence_records')
     and not v_member.can_edit_patients then
   raise exception 'Your workspace role does not allow patient record changes';
  end if;
  if not v_member.full_app_access and p_entity_type not in ('patients','patient_history','patient_implants','ortho_intelligence_records') then
   raise exception 'Your workspace role is limited to patient records';
  end if;
 end if;
 if p_entity_type='ortho_sync_settings' and coalesce(p_payload->>'key','') ~* '(token|password|secret|api[_-]?key|client[_-]?id|account_email|oauth)' then
  raise exception 'Sensitive app settings cannot be synced';
 end if;
 if p_device_id is not null and not exists(
  select 1 from ortho_logbook.devices d
  where d.id=p_device_id and d.workspace_id=p_workspace_id and d.user_id=auth.uid()
 ) then raise exception 'Device access denied'; end if;
 if nullif(trim(coalesce(p_idempotency_key,'')),'') is null then
  raise exception 'A stable submission key is required';
 end if;

 insert into ortho_logbook.change_requests(
  workspace_id,requested_by,device_id,entity_type,entity_id,operation,payload,base_version,idempotency_key
 ) values(
  p_workspace_id,auth.uid(),p_device_id,trim(p_entity_type),trim(p_entity_id),p_operation,p_payload,
  greatest(coalesce(p_base_version,0),0),trim(p_idempotency_key)
 ) on conflict(workspace_id,requested_by,idempotency_key)
   where idempotency_key is not null do nothing
 returning id into v_id;

 if v_id is null then
  select id into v_id from ortho_logbook.change_requests
   where workspace_id=p_workspace_id and requested_by=auth.uid()
    and idempotency_key=trim(p_idempotency_key);
  return v_id;
 end if;

 select exists(
  select 1 from auth.users u
   where u.id=auth.uid() and lower(coalesce(u.email,''))='zahoorfa71@gmail.com'
 ) and v_member.role='admin' into v_is_primary_admin;

 if v_is_primary_admin then
  perform pg_advisory_xact_lock(hashtextextended(p_workspace_id::text||':'||trim(p_entity_type)||':'||trim(p_entity_id),0));
  perform 1 from ortho_logbook.records
   where workspace_id=p_workspace_id and entity_type=trim(p_entity_type) and entity_id=trim(p_entity_id)
   for update;
  select coalesce(max(version),0) into v_current_version from ortho_logbook.records
   where workspace_id=p_workspace_id and entity_type=trim(p_entity_type) and entity_id=trim(p_entity_id);
  if v_current_version<>greatest(coalesce(p_base_version,0),0) then
   update ortho_logbook.change_requests set status='conflict',
    review_note='Version conflict: request base version '||greatest(coalesce(p_base_version,0),0)||', current version '||v_current_version
    where id=v_id;
   return v_id;
  end if;
  v_current_version:=v_current_version+1;
  insert into ortho_logbook.records(workspace_id,entity_type,entity_id,payload,version,deleted,updated_by,last_change_request_id)
  values(p_workspace_id,trim(p_entity_type),trim(p_entity_id),p_payload,v_current_version,p_operation='delete',auth.uid(),v_id)
  on conflict(workspace_id,entity_type,entity_id) do update set payload=excluded.payload,
   version=excluded.version,deleted=excluded.deleted,updated_by=excluded.updated_by,
   updated_at=now(),last_change_request_id=excluded.last_change_request_id;
  update ortho_logbook.change_requests set status='approved',reviewed_by=auth.uid(),
   reviewed_at=now(),review_note='Automatically approved for primary workspace administrator'
   where id=v_id;
  insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,version,payload,changed_by,approved_by)
  values(p_workspace_id,v_id,trim(p_entity_type),trim(p_entity_id),p_operation,v_current_version,p_payload,auth.uid(),auth.uid())
  returning id into v_event;
 end if;
 return v_id;
end; $$;

revoke all on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text) from public,anon;
grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text) to authenticated;

create or replace function ortho_logbook.review_all_pending_change_requests(
 p_workspace_id uuid,p_decision text,p_note text default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 r ortho_logbook.change_requests%rowtype;
 v_result jsonb;
 v_total integer:=0;
 v_approved integer:=0;
 v_declined integer:=0;
 v_conflicts integer:=0;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
  raise exception 'Only workspace administrators can review changes';
 end if;
 if p_decision not in ('approve','decline') then raise exception 'Decision must be approve or decline'; end if;
 for r in
  select * from ortho_logbook.change_requests
   where workspace_id=p_workspace_id and status='pending'
   order by created_at,id for update
 loop
  v_total:=v_total+1;
  v_result:=ortho_logbook.review_change_request(r.id,p_decision,p_note,false);
  if v_result->>'status'='approved' then v_approved:=v_approved+1;
  elsif v_result->>'status'='declined' then v_declined:=v_declined+1;
  elsif v_result->>'status'='conflict' then v_conflicts:=v_conflicts+1;
  end if;
 end loop;
 return jsonb_build_object('total',v_total,'approved',v_approved,'declined',v_declined,'conflicts',v_conflicts);
end; $$;

revoke all on function ortho_logbook.review_all_pending_change_requests(uuid,text,text) from public,anon;
grant execute on function ortho_logbook.review_all_pending_change_requests(uuid,text,text) to authenticated;
