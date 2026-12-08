-- Server-side Ortho invitation provisioning and member management use the
-- Supabase service_role through Edge Functions. Keep its schema/table grants
-- aligned with the live project so provisioning does not fail on private tables.
grant usage on schema ortho_logbook to service_role;
grant all privileges on all tables in schema ortho_logbook to service_role;
grant usage, select on all sequences in schema ortho_logbook to service_role;

notify pgrst, 'reload schema';
