create or replace function ortho_logbook.has_forbidden_sync_field(p_value jsonb,p_depth integer default 0)
returns boolean language plpgsql immutable set search_path='' as $$
declare v_key text; v_item jsonb; v_text text; v_normalized text;
begin
 if p_depth>8 then return true; end if;
 if jsonb_typeof(p_value)='object' then
  for v_key,v_item in select key,value from jsonb_each(p_value) loop
   v_normalized := regexp_replace(lower(v_key),'[^a-z0-9]','','g');
   if v_normalized = any(array[
    'photouri','photosjson','mediauri','billimage','attachmentsjson','billfilesjson',
    'password','passwordhash','passphrase','recoverycode','token','accesstoken',
    'refreshtoken','apikey','clientid','clientsecret','secret','credential',
    'credentials','authorization','privatekey'
   ]) or v_normalized like '%password' or v_normalized like '%token'
      or v_normalized like '%secret' or v_normalized like '%apikey' then
    return true;
   end if;
   if jsonb_typeof(v_item) in ('object','array') and ortho_logbook.has_forbidden_sync_field(v_item,p_depth+1) then return true; end if;
   if jsonb_typeof(v_item)='string' then
    v_text := v_item #>> '{}';
    if left(ltrim(v_text),1) in ('{','[') then
     begin
      if ortho_logbook.has_forbidden_sync_field(v_text::jsonb,p_depth+1) then return true; end if;
     exception when others then null;
     end;
    end if;
   end if;
  end loop;
 elsif jsonb_typeof(p_value)='array' then
  for v_item in select value from jsonb_array_elements(p_value) loop
   if ortho_logbook.has_forbidden_sync_field(v_item,p_depth+1) then return true; end if;
  end loop;
 end if;
 return false;
end; $$;

create or replace function ortho_logbook.submit_change_request(
 p_workspace_id uuid,p_device_id uuid,p_entity_type text,p_entity_id text,
 p_operation text,p_payload jsonb,p_base_version bigint default 0
) returns uuid language plpgsql security definer set search_path='' as $$
declare v_id uuid; v_member ortho_logbook.workspace_members%rowtype;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 select * into v_member from ortho_logbook.workspace_members
  where workspace_id=p_workspace_id and user_id=auth.uid() and active for share;
 if not found then raise exception 'Workspace membership required'; end if;
 if p_operation not in ('upsert','delete') then raise exception 'Unsupported operation'; end if;
 if nullif(trim(p_entity_type),'') is null or nullif(trim(p_entity_id),'') is null then raise exception 'Entity type and ID are required'; end if;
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
  select 1 from ortho_logbook.devices d where d.id=p_device_id and d.workspace_id=p_workspace_id and d.user_id=auth.uid()
 ) then raise exception 'Device access denied'; end if;
 insert into ortho_logbook.change_requests(workspace_id,requested_by,device_id,entity_type,entity_id,operation,payload,base_version)
 values(p_workspace_id,auth.uid(),p_device_id,trim(p_entity_type),trim(p_entity_id),p_operation,p_payload,greatest(coalesce(p_base_version,0),0))
 returning id into v_id;
 return v_id;
end; $$;

revoke all on function ortho_logbook.has_forbidden_sync_field(jsonb,integer) from public,anon,authenticated;
revoke all on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint) from public,anon;
grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint) to authenticated;
