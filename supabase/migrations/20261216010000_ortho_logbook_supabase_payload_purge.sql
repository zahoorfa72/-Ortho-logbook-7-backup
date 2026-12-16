-- Drive is the permanent copy of all app data. Supabase is the live sync /
-- approval postbox between phones. Once every recently-active device has
-- acknowledged an approved change (sync_cursors) and a 30-day grace period
-- has passed, blank the duplicated payload copies in change_events and
-- change_requests, keeping only metadata (ids, entity, operation, version,
-- actors, timestamps) for idempotency, audit and delete tombstones.
-- Pending requests are never touched. The current-row copy in
-- ortho_logbook.records is intentionally kept in this step: fresh-phone
-- seeding, conflict versions and decline-revert still read it. Removing it
-- needs Drive-first seeding (documented in the PR) and must not be done
-- silently, or new/long-offline phones would lose data.
-- Idempotent: safe to run more than once.

create or replace function ortho_logbook.purge_acked_change_payloads(p_workspace_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_min_acked bigint;
  v_purged integer := 0;
  v_count integer := 0;
begin
  if not ortho_logbook.is_member(p_workspace_id) then
    raise exception 'not a workspace member';
  end if;

  -- Lowest acknowledged event across devices seen in the last 90 days.
  -- A device with no cursor row has acknowledged nothing (0).
  select coalesce(min(coalesce(c.last_event_id, 0)), 0)
    into v_min_acked
    from ortho_logbook.devices d
    left join ortho_logbook.sync_cursors c
      on c.workspace_id = d.workspace_id and c.device_id = d.id
   where d.workspace_id = p_workspace_id
     and d.last_seen_at > now() - interval '90 days';

  if v_min_acked is null or v_min_acked <= 0 then
    return 0;
  end if;

  update ortho_logbook.change_events e
     set payload = '{}'::jsonb
   where e.workspace_id = p_workspace_id
     and e.id <= v_min_acked
     and e.created_at < now() - interval '30 days'
     and e.payload <> '{}'::jsonb;
  get diagnostics v_count = row_count;
  v_purged := v_purged + v_count;

  update ortho_logbook.change_requests r
     set payload = '{}'::jsonb
   where r.workspace_id = p_workspace_id
     and r.status in ('approved', 'declined')
     and r.created_at < now() - interval '30 days'
     and r.payload <> '{}'::jsonb
     and exists (
       select 1 from ortho_logbook.change_events e
        where e.request_id = r.id and e.id <= v_min_acked
     );
  get diagnostics v_count = row_count;
  v_purged := v_purged + v_count;

  -- Declined requests never became events; after the grace period their
  -- payload is not needed for sync (metadata stays for audit).
  update ortho_logbook.change_requests r
     set payload = '{}'::jsonb
   where r.workspace_id = p_workspace_id
     and r.status = 'declined'
     and r.created_at < now() - interval '30 days'
     and r.payload <> '{}'::jsonb;
  get diagnostics v_count = row_count;
  v_purged := v_purged + v_count;

  -- A deleted row must not keep its full payload in the current-row copy.
  update ortho_logbook.records rec
     set payload = '{}'::jsonb
   where rec.workspace_id = p_workspace_id
     and rec.deleted = true
     and rec.payload <> '{}'::jsonb;
  get diagnostics v_count = row_count;
  v_purged := v_purged + v_count;

  return v_purged;
end;
$$;

revoke all on function ortho_logbook.purge_acked_change_payloads(uuid) from public;
grant execute on function ortho_logbook.purge_acked_change_payloads(uuid) to authenticated;
