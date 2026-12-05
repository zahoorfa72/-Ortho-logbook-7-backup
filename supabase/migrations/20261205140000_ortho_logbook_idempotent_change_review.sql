-- Make repeat approval/decline calls safe after a client timeout.
-- Completed requests are terminal and return their committed result instead of
-- raising "Change request has already been reviewed". Conflict requests remain
-- reviewable through the existing p_force path.
CREATE OR REPLACE FUNCTION ortho_logbook.review_change_request(
  p_request_id uuid,
  p_decision text,
  p_note text DEFAULT NULL::text,
  p_force boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  r ortho_logbook.change_requests%rowtype;
  v_version bigint;
  v_event bigint;
  v_current_version bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT * INTO r
  FROM ortho_logbook.change_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Change request not found';
  END IF;

  IF NOT ortho_logbook.is_admin(r.workspace_id) THEN
    RAISE EXCEPTION 'Only workspace administrators can review changes';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'decline') THEN
    RAISE EXCEPTION 'Decision must be approve or decline';
  END IF;

  -- The phone may retry after a timeout even though the first decision committed.
  -- Return the existing result and never create another event or reverse a decision.
  IF r.status IN ('approved', 'declined') THEN
    SELECT e.id, e.version
      INTO v_event, v_version
      FROM ortho_logbook.change_events e
     WHERE e.request_id = p_request_id;

    RETURN jsonb_build_object(
      'status', r.status,
      'request_id', p_request_id,
      'event_id', v_event,
      'version', v_version,
      'already_reviewed', true
    );
  END IF;

  -- Conflicts remain reviewable by an administrator using the existing force option.
  IF r.status NOT IN ('pending', 'conflict') THEN
    RAISE EXCEPTION 'Change request cannot be reviewed from status %', r.status;
  END IF;

  IF p_decision = 'decline' THEN
    UPDATE ortho_logbook.change_requests
       SET status = 'declined',
           reviewed_by = auth.uid(),
           reviewed_at = now(),
           review_note = p_note
     WHERE id = p_request_id;

    RETURN jsonb_build_object('status', 'declined', 'request_id', p_request_id);
  END IF;

  SELECT version
    INTO v_current_version
    FROM ortho_logbook.records
   WHERE workspace_id = r.workspace_id
     AND entity_type = r.entity_type
     AND entity_id = r.entity_id
   FOR UPDATE;

  v_current_version := coalesce(v_current_version, 0);

  IF v_current_version <> r.base_version AND NOT p_force THEN
    UPDATE ortho_logbook.change_requests
       SET status = 'conflict',
           reviewed_by = NULL,
           reviewed_at = NULL,
           review_note = 'Version conflict: request based on version ' || r.base_version ||
             ', current version is ' || v_current_version
     WHERE id = p_request_id;

    RETURN jsonb_build_object(
      'status', 'conflict',
      'request_id', p_request_id,
      'base_version', r.base_version,
      'current_version', v_current_version
    );
  END IF;

  v_version := v_current_version + 1;

  INSERT INTO ortho_logbook.records(
    workspace_id, entity_type, entity_id, payload, version, deleted,
    updated_by, last_change_request_id
  )
  VALUES (
    r.workspace_id, r.entity_type, r.entity_id, r.payload, v_version,
    r.operation = 'delete', r.requested_by, r.id
  )
  ON CONFLICT (workspace_id, entity_type, entity_id)
  DO UPDATE SET
    payload = EXCLUDED.payload,
    version = EXCLUDED.version,
    deleted = EXCLUDED.deleted,
    updated_by = EXCLUDED.updated_by,
    updated_at = now(),
    last_change_request_id = EXCLUDED.last_change_request_id;

  UPDATE ortho_logbook.change_requests
     SET status = 'approved',
         reviewed_by = auth.uid(),
         reviewed_at = now(),
         review_note = p_note
   WHERE id = p_request_id;

  INSERT INTO ortho_logbook.change_events(
    workspace_id, request_id, entity_type, entity_id, operation,
    version, payload, changed_by, approved_by
  )
  VALUES (
    r.workspace_id, r.id, r.entity_type, r.entity_id, r.operation,
    v_version, r.payload, auth.uid()::uuid, auth.uid()
  )
  RETURNING id INTO v_event;

  RETURN jsonb_build_object(
    'status', 'approved',
    'request_id', p_request_id,
    'event_id', v_event,
    'version', v_version
  );
END;
$function$;
