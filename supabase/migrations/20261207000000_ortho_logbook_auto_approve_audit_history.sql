-- One user action must not produce several admin approval requests.
-- Saving one patient writes several rows: the patient, its implants, the
-- inventory deduction, a patient_history snapshot and inventory_movements.
-- The snapshot and movement rows are append-only audit trails derived from
-- the source rows that still require approval; queueing them as separate
-- approval requests multiplied every staff change into 4-5 requests.
-- Auto-approve only those two derived tables at submit time. The clinical
-- rows (patients, patient_implants, inventory, stock_receipts, ...) keep
-- the existing rule: admins auto-approve, staff/doctor changes stay pending.
-- The auto-approve path below still writes the records row and the
-- change_event, so the audit rows keep flowing to every device.

create or replace function ortho_logbook.submit_change_request(
 p_workspace_id uuid,p_device_id uuid,p_entity_type text,p_entity_id text,
 p_operation text,p_payload jsonb,p_base_version bigint,p_idempotency_key text
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 v_id uuid;
 v_member ortho_logbook.workspace_members%rowtype;
 v_auto_approve boolean := false;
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

 -- Idempotent replay for the same device submission key
 if exists (
  select 1 from ortho_logbook.change_requests
  where workspace_id=p_workspace_id and requested_by=auth.uid()
    and idempotency_key=trim(p_idempotency_key)
 ) then
  select id into v_id from ortho_logbook.change_requests
   where workspace_id=p_workspace_id and requested_by=auth.uid()
    and idempotency_key=trim(p_idempotency_key);
  return v_id;
 end if;

 -- Any active workspace administrator is auto-approved (not only one email).
 -- Audit-history rows are auto-approved for every role: they are derived
 -- from source rows that still need approval, so they must never create
 -- their own approval request.
 v_auto_approve := (v_member.role = 'admin')
   or (trim(p_entity_type) in ('patient_history', 'inventory_movements'));

 insert into ortho_logbook.change_requests(
  workspace_id,requested_by,device_id,entity_type,entity_id,operation,payload,base_version,status,idempotency_key
 ) values(
  p_workspace_id,auth.uid(),p_device_id,trim(p_entity_type),trim(p_entity_id),p_operation,p_payload,
  coalesce(p_base_version,0), case when v_auto_approve then 'approved' else 'pending' end,
  nullif(trim(p_idempotency_key),'')
 ) returning id into v_id;

 if v_auto_approve then
  perform pg_advisory_xact_lock(hashtextextended(p_workspace_id::text||':'||trim(p_entity_type)||':'||trim(p_entity_id),0));
  perform 1 from ortho_logbook.records
   where workspace_id=p_workspace_id and entity_type=trim(p_entity_type) and entity_id=trim(p_entity_id)
   for update;
  select coalesce(max(version),0) into v_current_version from ortho_logbook.records
   where workspace_id=p_workspace_id and entity_type=trim(p_entity_type) and entity_id=trim(p_entity_id);
  if p_operation='delete' then
    insert into ortho_logbook.records(workspace_id,entity_type,entity_id,version,payload,deleted,updated_by,updated_at)
    values (p_workspace_id,trim(p_entity_type),trim(p_entity_id),v_current_version+1,'{}'::jsonb,true,auth.uid(),now())
    on conflict (workspace_id,entity_type,entity_id) do update
      set version=excluded.version, payload=excluded.payload, deleted=true, updated_by=auth.uid(), updated_at=now();
  else
    insert into ortho_logbook.records(workspace_id,entity_type,entity_id,version,payload,deleted,updated_by,updated_at)
    values (p_workspace_id,trim(p_entity_type),trim(p_entity_id),v_current_version+1,p_payload,false,auth.uid(),now())
    on conflict (workspace_id,entity_type,entity_id) do update
      set version=excluded.version, payload=excluded.payload, deleted=false, updated_by=auth.uid(), updated_at=now();
  end if;
  insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,payload,version,actor_id)
  values (p_workspace_id,v_id,trim(p_entity_type),trim(p_entity_id),p_operation,coalesce(p_payload,'{}'::jsonb),v_current_version+1,auth.uid())
  returning id into v_event;
  update ortho_logbook.change_requests set
    status='approved',
    reviewed_by=auth.uid(),
    reviewed_at=now(),
    review_note=case when v_member.role='admin'
      then 'Automatically approved for workspace administrator'
      else 'Automatically approved audit history'
    end
  where id=v_id;
 end if;

 return v_id;
end;
$$;

revoke all on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text) from public,anon;
grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text) to authenticated;
