-- Consolidate duplicate Ortho Logbook workspaces into the workspace with the clinic patient records.
-- Preserve all unique records, request/event history, devices, cursors, invitations and members.
DO $merge$
DECLARE
  v_primary uuid;
  v_source record;
  v_conflicts integer;
BEGIN
  SELECT w.id
    INTO v_primary
  FROM ortho_logbook.workspaces w
  LEFT JOIN ortho_logbook.records r ON r.workspace_id = w.id
  GROUP BY w.id, w.created_at
  ORDER BY
    count(*) FILTER (WHERE r.entity_type = 'patients' AND NOT r.deleted) DESC,
    count(r.entity_id) DESC,
    w.created_at ASC
  LIMIT 1;

  -- A brand-new Supabase project has no workspace yet. That is a valid
  -- first-install state; only consolidate when at least one workspace exists.
  IF v_primary IS NULL THEN
    RAISE NOTICE 'No Ortho Logbook workspace exists yet; skipping consolidation on fresh install.';
  ELSE
  FOR v_source IN
    SELECT id FROM ortho_logbook.workspaces WHERE id <> v_primary ORDER BY created_at
  LOOP
    -- Do not discard a conflicting patient/history/inventory record.
    SELECT count(*) INTO v_conflicts
    FROM ortho_logbook.records s
    JOIN ortho_logbook.records p
      ON p.workspace_id = v_primary
     AND p.entity_type = s.entity_type
     AND p.entity_id = s.entity_id
    WHERE s.workspace_id = v_source.id
      AND (
        s.payload IS DISTINCT FROM p.payload
        OR s.deleted IS DISTINCT FROM p.deleted
        OR s.version IS DISTINCT FROM p.version
      );
    IF v_conflicts > 0 THEN
      RAISE EXCEPTION 'Workspace % has % conflicting records. Merge stopped without deleting data.', v_source.id, v_conflicts;
    END IF;

    IF EXISTS (
      SELECT 1 FROM ortho_logbook.workspace_invitations si
      JOIN ortho_logbook.workspace_invitations pi
        ON pi.workspace_id = v_primary AND lower(pi.email) = lower(si.email)
      WHERE si.workspace_id = v_source.id
    ) THEN
      RAISE EXCEPTION 'Workspace % has duplicate invitation emails. Merge stopped without deleting data.', v_source.id;
    END IF;

    IF EXISTS (
      SELECT 1 FROM ortho_logbook.sync_cursors sc
      JOIN ortho_logbook.sync_cursors pc
        ON pc.workspace_id = v_primary AND pc.device_id = sc.device_id
      WHERE sc.workspace_id = v_source.id
    ) THEN
      RAISE EXCEPTION 'Workspace % has overlapping sync cursors. Merge stopped without deleting data.', v_source.id;
    END IF;

    -- One identical history record existed in both workspaces; keep the canonical copy.
    DELETE FROM ortho_logbook.records s
    USING ortho_logbook.records p
    WHERE s.workspace_id = v_source.id
      AND p.workspace_id = v_primary
      AND p.entity_type = s.entity_type
      AND p.entity_id = s.entity_id
      AND p.payload = s.payload
      AND p.deleted = s.deleted
      AND p.version = s.version;

    UPDATE ortho_logbook.records
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    UPDATE ortho_logbook.change_requests
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    UPDATE ortho_logbook.change_events
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    UPDATE ortho_logbook.devices
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    UPDATE ortho_logbook.sync_cursors
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    UPDATE ortho_logbook.workspace_invitations
       SET workspace_id = v_primary
     WHERE workspace_id = v_source.id;

    INSERT INTO ortho_logbook.workspace_members
      (workspace_id, user_id, role, can_edit_patients, full_app_access, active, created_at)
    SELECT v_primary, user_id, role, can_edit_patients, full_app_access, active, created_at
    FROM ortho_logbook.workspace_members
    WHERE workspace_id = v_source.id
    ON CONFLICT (workspace_id, user_id) DO UPDATE
      SET role = CASE
            WHEN ortho_logbook.workspace_members.role = 'admin' OR EXCLUDED.role = 'admin' THEN 'admin'
            WHEN ortho_logbook.workspace_members.role = 'doctor' OR EXCLUDED.role = 'doctor' THEN 'doctor'
            ELSE 'staff'
          END,
          can_edit_patients = ortho_logbook.workspace_members.can_edit_patients OR EXCLUDED.can_edit_patients,
          full_app_access = ortho_logbook.workspace_members.full_app_access OR EXCLUDED.full_app_access,
          active = ortho_logbook.workspace_members.active OR EXCLUDED.active;

    DELETE FROM ortho_logbook.workspaces WHERE id = v_source.id;
  END LOOP;

  IF (SELECT count(*) FROM ortho_logbook.workspaces) <> 1 THEN
    RAISE EXCEPTION 'Workspace consolidation did not result in exactly one workspace.';
  END IF;
  END IF;
END
$merge$;

-- This installation is a single-clinic app: a second administrator must be invited
-- into the existing workspace, not create a separate workspace for the same clinic.
CREATE OR REPLACE FUNCTION ortho_logbook.create_workspace(p_name text DEFAULT 'Ortho Logbook')
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ortho_logbook_single_clinic_workspace', 0));

  IF EXISTS (
    SELECT 1 FROM ortho_logbook.workspace_members
    WHERE user_id = auth.uid() AND active
  ) THEN
    RAISE EXCEPTION 'This account already belongs to an active workspace';
  END IF;

  IF EXISTS (SELECT 1 FROM ortho_logbook.workspaces) THEN
    RAISE EXCEPTION 'The clinic workspace already exists. Ask its administrator to invite this account.';
  END IF;

  INSERT INTO ortho_logbook.workspaces(name, created_by)
  VALUES (coalesce(nullif(trim(p_name), ''), 'Ortho Logbook'), auth.uid())
  RETURNING id INTO v_id;

  INSERT INTO ortho_logbook.workspace_members
    (workspace_id, user_id, role, can_edit_patients, full_app_access)
  VALUES (v_id, auth.uid(), 'admin', true, true);

  RETURN v_id;
END;
$function$;
