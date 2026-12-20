-- User rule 2026-12-21: all requests approve, do not ask again.
-- Every active workspace member (admin/doctor/staff) gets full access and
-- submit_change_request auto-approves every active member's change.
update ortho_logbook.workspace_members
  set can_edit_patients = true, full_app_access = true
  where active;
update ortho_logbook.workspace_invitations
  set can_edit_patients = true, full_app_access = true
  where active;

do $$
declare
  v_def text;
begin
  v_def := pg_get_functiondef(
    'ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text)'::regprocedure
  );
  -- Remove the role permission raises: active members may submit all types.
  v_def := replace(v_def,
    'raise exception ''Your workspace role does not allow patient record changes'';',
    'null;');
  v_def := replace(v_def,
    'raise exception ''Your workspace role is limited to patient records'';',
    'null;');
  -- Auto-approve every active member, not only administrators.
  v_def := replace(v_def,
    'v_is_primary_admin := (v_member.role = ''admin'');',
    'v_is_primary_admin := true; -- all requests auto-approved (user rule 2026-12-21)');
  if v_def not like '%all requests auto-approved%' then
    raise exception 'Unexpected submit_change_request shape; inspect live function.';
  end if;
  execute v_def;
end $$;
