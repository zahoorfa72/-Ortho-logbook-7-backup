-- Allow the server-side invitation provisioner and member deletion function
-- to read/manage only the workspace membership and invitation rows they need.
grant usage on schema ortho_logbook to service_role;
grant select, delete on table ortho_logbook.workspace_invitations to service_role;
grant select, delete on table ortho_logbook.workspace_members to service_role;

notify pgrst, 'reload schema';
