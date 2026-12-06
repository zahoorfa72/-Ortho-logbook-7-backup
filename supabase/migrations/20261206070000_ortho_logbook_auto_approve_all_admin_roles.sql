-- Any active workspace administrator must bypass the staff approval queue.
-- Preserve the currently deployed payload validation, idempotency, and version logic;
-- replace only the legacy hard-coded primary-admin email check.
DO $migration$
DECLARE
  v_definition text;
  v_old text := $old$
 select exists(
  select 1 from auth.users u
   where u.id=auth.uid() and lower(coalesce(u.email,''))='zahoorfa71@gmail.com'
 ) and v_member.role='admin' into v_is_primary_admin;
$old$;
BEGIN
  v_definition := pg_get_functiondef(
    'ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text)'::regprocedure
  );
  IF position(v_old in v_definition) > 0 THEN
    v_definition := replace(
      v_definition,
      v_old,
      ' select v_member.role=''admin'' into v_is_primary_admin;'
    );
    v_definition := replace(
      v_definition,
      'Automatically approved for primary workspace administrator',
      'Automatically approved for workspace administrator'
    );
    EXECUTE v_definition;
  ELSIF position('select v_member.role=''admin'' into v_is_primary_admin;' in v_definition) = 0
    AND position('v_is_primary_admin := (v_member.role = ''admin'');' in v_definition) = 0 THEN
    RAISE EXCEPTION 'Expected admin bypass logic was not found; no function was changed.';
  END IF;
END
$migration$;
