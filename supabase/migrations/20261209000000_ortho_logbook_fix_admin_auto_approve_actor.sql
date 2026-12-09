-- change_events has changed_by / approved_by, not actor_id (foundation
-- migration 20261204165220). The auto-approve path in submit_change_request
-- inserted actor_id, so every admin submit (and every auto-approved audit
-- row) raised 42703 and rolled back: no request, no record, no event.
-- Replace only that INSERT; keep the rest of the 20261207 function intact.
DO $fix$
DECLARE
  v_definition text;
  v_old text := $old$
  insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,payload,version,actor_id)
  values (p_workspace_id,v_id,trim(p_entity_type),trim(p_entity_id),p_operation,coalesce(p_payload,'{}'::jsonb),v_current_version+1,auth.uid())
  returning id into v_event;
$old$;
  v_new text := $new$
  insert into ortho_logbook.change_events(workspace_id,request_id,entity_type,entity_id,operation,payload,version,changed_by,approved_by)
  values (p_workspace_id,v_id,trim(p_entity_type),trim(p_entity_id),p_operation,coalesce(p_payload,'{}'::jsonb),v_current_version+1,auth.uid(),auth.uid())
  returning id into v_event;
$new$;
BEGIN
  v_definition := pg_get_functiondef(
    'ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text)'::regprocedure
  );
  IF position(v_old in v_definition) > 0 THEN
    v_definition := replace(v_definition, v_old, v_new);
    EXECUTE v_definition;
  ELSIF position(v_new in v_definition) > 0 THEN
    -- Already repaired by a direct production hotfix: make the migration
    -- safe to apply later and keep local/remote migration history aligned.
    NULL;
  ELSE
    RAISE EXCEPTION 'Unexpected submit_change_request audit insert; inspect the live function before applying.';
  END IF;
END
$fix$;
