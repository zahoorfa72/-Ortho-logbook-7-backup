-- Batch approve uses force so version drift does not leave approved-but-not-applied.
-- Reinforce admin auto-approve is handled on the phone as a fallback too.

create or replace function ortho_logbook.review_all_pending_change_requests(
 p_workspace_id uuid,p_decision text,p_note text default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 r ortho_logbook.change_requests%rowtype;
 v_result jsonb;
 v_total integer:=0;
 v_approved integer:=0;
 v_declined integer:=0;
 v_conflicts integer:=0;
 v_force boolean := false;
begin
 if auth.uid() is null or not ortho_logbook.is_admin(p_workspace_id) then
  raise exception 'Only workspace administrators can review changes';
 end if;
 if p_decision not in ('approve','decline') then raise exception 'Decision must be approve or decline'; end if;
 v_force := (p_decision = 'approve');
 for r in
  select * from ortho_logbook.change_requests
   where workspace_id=p_workspace_id and status in ('pending','conflict')
   order by created_at,id for update
 loop
  v_total:=v_total+1;
  begin
    v_result:=ortho_logbook.review_change_request(r.id,p_decision,p_note,v_force);
    if v_result->>'status'='approved' then v_approved:=v_approved+1;
    elsif v_result->>'status'='declined' then v_declined:=v_declined+1;
    elsif v_result->>'status'='conflict' then v_conflicts:=v_conflicts+1;
    end if;
  exception when others then
    v_conflicts:=v_conflicts+1;
  end;
 end loop;
 return jsonb_build_object('total',v_total,'approved',v_approved,'declined',v_declined,'conflicts',v_conflicts);
end; $$;

revoke all on function ortho_logbook.review_all_pending_change_requests(uuid,text,text) from public,anon;
grant execute on function ortho_logbook.review_all_pending_change_requests(uuid,text,text) to authenticated;
