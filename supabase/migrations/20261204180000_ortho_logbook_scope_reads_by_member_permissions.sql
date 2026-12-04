create or replace function ortho_logbook.can_access_entity(p_workspace_id uuid,p_entity_type text)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
  select 1 from ortho_logbook.workspace_members m
  where m.workspace_id=p_workspace_id and m.user_id=auth.uid() and m.active
    and (
      m.role='admin'
      or m.full_app_access
      or p_entity_type in ('patients','patient_history','patient_implants','ortho_intelligence_records')
    )
 );
$$;
revoke all on function ortho_logbook.can_access_entity(uuid,text) from public,anon;
grant execute on function ortho_logbook.can_access_entity(uuid,text) to authenticated;

drop policy if exists "members read approved records" on ortho_logbook.records;
create policy "members read permitted records" on ortho_logbook.records
 for select to authenticated
 using (ortho_logbook.can_access_entity(workspace_id,entity_type));

drop policy if exists "members read approved events" on ortho_logbook.change_events;
create policy "members read permitted events" on ortho_logbook.change_events
 for select to authenticated
 using (ortho_logbook.can_access_entity(workspace_id,entity_type));

create or replace function ortho_logbook.get_changes(
 p_workspace_id uuid,p_after_event_id bigint default 0,p_limit integer default 500
) returns setof ortho_logbook.change_events
 language sql stable security definer set search_path='' as $$
 select e.* from ortho_logbook.change_events e
 where e.workspace_id=p_workspace_id
   and e.id>greatest(coalesce(p_after_event_id,0),0)
   and ortho_logbook.can_access_entity(p_workspace_id,e.entity_type)
 order by e.id asc
 limit least(greatest(coalesce(p_limit,500),1),1000);
$$;
revoke all on function ortho_logbook.get_changes(uuid,bigint,integer) from public,anon;
grant execute on function ortho_logbook.get_changes(uuid,bigint,integer) to authenticated;
