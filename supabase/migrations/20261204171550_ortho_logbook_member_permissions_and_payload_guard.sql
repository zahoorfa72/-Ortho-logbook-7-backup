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
 if nullif(trim(p_entity_type),'') is null or nullif(trim(p_entity_id),'') is null then
  raise exception 'Entity type and ID are required';
 end if;
 if p_payload is null or jsonb_typeof(p_payload)<>'object' then raise exception 'Payload must be a JSON object'; end if;
 if octet_length(p_payload::text)>1048576 then raise exception 'Change payload is too large; split it into smaller records'; end if;
 if p_payload ?| array['password_hash','recovery_code','photo_uri','photos_json','media_uri','bill_image','attachments_json','bill_files_json'] then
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
 insert into ortho_logbook.change_requests(workspace_id,requested_by,device_id,entity_type,entity_id,operation,payload,base_version)
 values(p_workspace_id,auth.uid(),p_device_id,trim(p_entity_type),trim(p_entity_id),p_operation,p_payload,greatest(coalesce(p_base_version,0),0))
 returning id into v_id;
 return v_id;
end; $$;

create or replace function ortho_logbook.set_workspace_member_active_by_email(
 p_workspace_id uuid,p_email text,p_active boolean
) returns void language plpgsql security definer set search_path='' as $$
declare v_user_id uuid; v_email text;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
  raise exception 'Only a workspace administrator can change member access';
 end if;
 v_email := lower(trim(coalesce(p_email,'')));
 select id into v_user_id from auth.users where lower(email)=v_email limit 1;
 if v_user_id is null then raise exception 'This user has not registered their cloud account yet'; end if;
 if v_user_id=auth.uid() and not p_active then raise exception 'Administrators cannot disable their own workspace access'; end if;
 update ortho_logbook.workspace_members set active=p_active where workspace_id=p_workspace_id and user_id=v_user_id;
 if not found and p_active then raise exception 'This email is not a member of the workspace'; end if;
end; $$;

revoke all on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint) from public,anon;
revoke all on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) from public,anon;
grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint) to authenticated;
grant execute on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) to authenticated;
