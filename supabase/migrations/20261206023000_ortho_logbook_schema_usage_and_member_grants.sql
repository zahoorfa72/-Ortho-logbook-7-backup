-- Fix: permission denied for schema ortho_logbook
grant usage on schema ortho_logbook to authenticated, service_role;
grant select, insert, update, delete on all tables in schema ortho_logbook to authenticated;
grant usage, select on all sequences in schema ortho_logbook to authenticated;
grant execute on all functions in schema ortho_logbook to authenticated;
alter default privileges in schema ortho_logbook grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema ortho_logbook grant usage, select on sequences to authenticated;
alter default privileges in schema ortho_logbook grant execute on functions to authenticated;
do $$ begin execute 'grant execute on function ortho_logbook.list_workspace_members(uuid) to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.invite_workspace_member_by_email(uuid,text,text,boolean,boolean) to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.update_workspace_member_permissions_by_email(uuid,text,text,boolean,boolean) to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.set_workspace_member_active_by_email(uuid,text,boolean) to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.accept_workspace_invitation() to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.review_all_pending_change_requests(uuid,text,text) to authenticated'; exception when undefined_function then null; end $$;
do $$ begin execute 'grant execute on function ortho_logbook.submit_change_request(uuid,uuid,text,text,text,jsonb,bigint,text) to authenticated'; exception when undefined_function then null; end $$;
