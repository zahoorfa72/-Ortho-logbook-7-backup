alter table ortho_logbook.change_requests drop constraint if exists change_requests_status_check;
alter table ortho_logbook.change_requests add constraint change_requests_status_check check(status in ('pending','conflict','approved','declined'));
drop function if exists ortho_logbook.review_change_request(uuid,text,text);
create function ortho_logbook.review_change_request(
 p_request_id uuid,p_decision text,p_note text default null,p_force boolean default false
) returns jsonb language plpgsql security definer set search_path='' as $$
declare r ortho_logbook.change_requests%rowtype; v_version bigint; v_event bigint; v_current_version bigint;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 select * into r from ortho_logbook.change_requests where id=p_request_id for update;
 if not found then raise exception 'Change request not found'; end if;
 if not ortho_logbook.is_admin(r.workspace_id) then raise exception 'Only workspace administrators can review changes'; end if;
 if r.status not in ('pending','conflict') then raise exception 'Change request has already been reviewed'; end if;
 if p_decision not in ('approve','decline') then raise exception 'Decision must be approve or decline'; end if;
 if p_decision='decline' then
  update ortho_logbook.change_requests set status='declined',reviewed_by=auth.uid(),reviewed_at=now(),review_note=p_note where id=p_request_id;
  return jsonb_build_object('status','declined','request_id',p_request_id);
 end if;
 select version into v_current_version from ortho_logbook.records
  where workspace_id=r.workspace_id and entity_type=r.entity_type and entity_id=r.entity_id for update;
 v_current_version := coalesce(v_current_version,0);
 if v_current_version<>r.base_version and not p_force then
  update ortho_logbook.change_requests set status='conflict',reviewed_by=null,reviewed_at=null,
   review_note='Version conflict: request based on version '||r.base_version||', current version is '||v_current_version
   where id=p_request_id;
  return jsonb_build_object('status','conflict','request_id',p_request_id,'base_version',r.base_version,'current_version',v_current_version);
 end if;
 v_version := v_current_version+1;
 insert into ortho_logbook.records(workspace_id,entity_type,entity_id,payload,version,deleted,updated_by,last_change_request_id)
 values(r.workspace_id,r.entity_type,r.entity_id,r.payload,v_version,r.operation='delete',r.requested_by,r.id)
 on conflict(workspace_id,entity_type,entity_id) do update set payload=excluded.payload,version=excluded.version,
  deleted=excluded.deleted,updated_by=excluded.updated_by,updated_at=now(),last_change_request_id=excluded.last_change_request_id;
 update ortho_logbook.change_requests set status='approved',reviewed_by=auth.uid(),reviewed_at=now(),review_note=p_note where id=p_request_id;
 insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,version,payload,changed_by,approved_by)
 values(r.workspace_id,r.id,r.entity_type,r.entity_id,r.operation,v_version,r.payload,r.requested_by,auth.uid()) returning id into v_event;
 return jsonb_build_object('status','approved','request_id',p_request_id,'event_id',v_event,'version',v_version);
end; $$;
grant execute on function ortho_logbook.review_change_request(uuid,text,text,boolean) to authenticated;
