-- Digital orthopaedic department: dept_records sync entity.
--
-- The app stores department data (admissions, reusable QR pool, discharge
-- DC cards, lab reports, doctor visit notes, pen+type follow-ups, cardiac /
-- anesthesia / physician review requests, dosage chart, notifications) as
-- rows in the local dept_records table and syncs them like every other
-- record type. This migration:
--   1. adds 'dept_records' to the submit_change_request entity allowlist;
--   2. treats it as a patient-record entity for member permissions (staff
--      with patient-edit permission may write department records);
--   3. auto-approves dept_records for every role, like audit history:
--      visit notes and review requests must notify other doctors without
--      waiting for an admin approval round-trip. Rows are append-only
--      clinical entries or state updates owned by their author.
-- No image bytes ever sync: lab report images stay with patient pictures
-- in the Drive PDF only. Idempotent: safe to apply more than once, and a
-- no-op for parts already applied by a direct production hotfix.
DO $dept$
DECLARE
  v_definition text;
BEGIN
  v_definition := pg_get_functiondef(
    'ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text)'::regprocedure
  );

  IF position('''dept_records''' in v_definition) = 0 THEN
    -- 1. Entity allowlist.
    v_definition := replace(
      v_definition,
      '''ortho_intelligence_settings'',''ortho_sync_settings''',
      '''ortho_intelligence_settings'',''dept_records'',''ortho_sync_settings'''
    );
    -- 2. Patient-record permission lists (both occurrences).
    v_definition := replace(
      v_definition,
      '''patients'',''patient_history'',''patient_implants'',''ortho_intelligence_records''',
      '''patients'',''patient_history'',''patient_implants'',''ortho_intelligence_records'',''dept_records'''
    );
    -- 3. Auto-approve department records like audit history.
    v_definition := replace(
      v_definition,
      'trim(p_entity_type) in (''patient_history'', ''inventory_movements'')',
      'trim(p_entity_type) in (''patient_history'', ''inventory_movements'', ''dept_records'')'
    );
    IF position('''dept_records''' in v_definition) = 0 THEN
      RAISE EXCEPTION 'Unexpected submit_change_request shape; inspect the live function before applying the digital department migration.';
    END IF;
    EXECUTE v_definition;
  END IF;
END
$dept$;

-- Read side: patient-record members (no full app access) must also be able
-- to receive dept_records, or doctor notifications never reach their phones.
create or replace function ortho_logbook.can_access_entity(p_workspace_id uuid,p_entity_type text)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
  select 1 from ortho_logbook.workspace_members m
  where m.workspace_id=p_workspace_id and m.user_id=auth.uid() and m.active
    and (
      m.role='admin'
      or m.full_app_access
      or p_entity_type in ('patients','patient_history','patient_implants','ortho_intelligence_records','dept_records')
    )
 );
$$;
revoke all on function ortho_logbook.can_access_entity(uuid,text) from public,anon;
grant execute on function ortho_logbook.can_access_entity(uuid,text) to authenticated;
