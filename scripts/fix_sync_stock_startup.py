from pathlib import Path

n = 0

mig = Path("supabase/migrations/20261206010000_ortho_logbook_force_batch_approve_and_admin_auto.sql")
mig.parent.mkdir(parents=True, exist_ok=True)
mig.write_text(r'''-- Batch approve uses force so version drift does not leave approved-but-not-applied.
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
''')
n += 1
print("migration")

sls = Path("frontend/src/utils/sync/supabase-local-sync.ts")
s = sls.read_text()

old_conflict = '''  if (localPending && !ownRequest) {
    db.runSync(
      "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at) VALUES(?,?,?,?,?,?)",
      [event.entity_type, event.entity_id, String(localPending.payload_json || "{}"), JSON.stringify(event.payload || {}), event.version, new Date().toISOString()],
    );
    db.runSync(
      "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
      [event.entity_type, event.entity_id, event.version],
    );
    return;
  }'''

new_conflict = '''  if (localPending && !ownRequest) {
    // Approved cloud data wins so staff edits appear after admin approval.
    try {
      db.runSync(
        "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at,resolved_at) VALUES(?,?,?,?,?,?,?)",
        [event.entity_type, event.entity_id, String(localPending.payload_json || "{}"), JSON.stringify(event.payload || {}), event.version, new Date().toISOString(), new Date().toISOString()],
      );
    } catch {
      db.runSync(
        "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at) VALUES(?,?,?,?,?,?)",
        [event.entity_type, event.entity_id, String(localPending.payload_json || "{}"), JSON.stringify(event.payload || {}), event.version, new Date().toISOString()],
      );
    }
    db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE id=?", [localPending.id]);
  }'''

if old_conflict in s:
    s = s.replace(old_conflict, new_conflict, 1)
    n += 1
    print("prefer-approved")
elif "Approved cloud data wins" in s:
    print("prefer-approved already")
else:
    print("WARN prefer-approved")

old_push = '''      const requestId = await submitOrthoChange({
        workspaceId,
        deviceId,
        entityType: item.entity_type,
        entityId: item.entity_id,
        operation: item.operation,
        payload: cleanPayload(JSON.parse(String(item.payload_json || "{}"))),
        baseVersion: Number(versionRow?.version || 0),
        idempotencyKey: String(deviceId) + ":" + String(item.id),
      });
      if (runningWorkspace !== workspaceId) return;
      const { data: requestState, error: requestStateError } = await supabase
        .from("change_requests")
        .select("status")
        .eq("id", requestId)
        .maybeSingle();
      if (requestStateError) throw requestStateError;
      const serverStatus = String(requestState?.status || "pending");
      const localStatus = ["approved", "declined", "conflict"].includes(serverStatus) ? serverStatus : "submitted";'''

new_push = '''      const requestId = await submitOrthoChange({
        workspaceId,
        deviceId,
        entityType: item.entity_type,
        entityId: item.entity_id,
        operation: item.operation,
        payload: cleanPayload(JSON.parse(String(item.payload_json || "{}"))),
        baseVersion: Number(versionRow?.version || 0),
        idempotencyKey: String(deviceId) + ":" + String(item.id),
      });
      if (runningWorkspace !== workspaceId) return;
      let { data: requestState, error: requestStateError } = await supabase
        .from("change_requests")
        .select("status")
        .eq("id", requestId)
        .maybeSingle();
      if (requestStateError) throw requestStateError;
      if (role === "admin" && String(requestState?.status || "") === "pending") {
        try {
          await reviewOrthoChange(String(requestId), "approve", "Auto-approved admin change on device");
          requestState = { status: "approved" };
        } catch (approveError) {
          console.warn("[ortho-supabase-sync] admin self-approve fallback failed:", approveError);
        }
      }
      const serverStatus = String(requestState?.status || "pending");
      const localStatus = ["approved", "declined", "conflict"].includes(serverStatus) ? serverStatus : "submitted";'''

if old_push in s:
    s = s.replace(old_push, new_push, 1)
    n += 1
    print("admin-self-approve-push")
elif "admin self-approve fallback" in s:
    print("admin-self-approve-push already")
else:
    print("WARN admin-self-approve-push")

old_imp = '''import {
  pullApprovedOrthoChanges,
  saveOrthoSyncCursor,
  submitOrthoChange,
  registerOrthoDevice,
  subscribeToOrthoApprovedChanges,
  type CloudChange,
  type OrthoRole,
} from "@/src/utils/sync/supabase-sync";'''
new_imp = '''import {
  pullApprovedOrthoChanges,
  saveOrthoSyncCursor,
  submitOrthoChange,
  reviewOrthoChange,
  registerOrthoDevice,
  subscribeToOrthoApprovedChanges,
  type CloudChange,
  type OrthoRole,
} from "@/src/utils/sync/supabase-sync";'''
if old_imp in s:
    s = s.replace(old_imp, new_imp, 1)
    n += 1
    print("import-review")
elif "reviewOrthoChange," in s[:3000]:
    print("import-review already")
else:
    print("WARN import-review")

old_run = '''      const liveRole = membership.role as OrthoRole;
      const livePermissions: SyncPermissions = {
        can_edit_patients: Boolean(membership.can_edit_patients),
        full_app_access: Boolean(membership.full_app_access),
      };'''
new_run = '''      const liveRole = membership.role as OrthoRole;
      const livePermissions: SyncPermissions = {
        can_edit_patients: Boolean(membership.can_edit_patients),
        full_app_access: Boolean(membership.full_app_access),
      };
      if (liveRole === "admin") {
        try {
          const { data: ownPending } = await supabase
            .from("change_requests")
            .select("id")
            .eq("workspace_id", workspaceId)
            .eq("requested_by", userId)
            .in("status", ["pending", "conflict"])
            .limit(200);
          for (const row of ownPending || []) {
            try {
              await reviewOrthoChange(String(row.id), "approve", "Auto-approved leftover admin request");
            } catch {}
          }
        } catch (error) {
          console.warn("[ortho-supabase-sync] could not clear admin self-pending:", error);
        }
      }'''
if old_run in s:
    s = s.replace(old_run, new_run, 1)
    n += 1
    print("clear-admin-pending")
elif "Auto-approved leftover admin request" in s:
    print("clear-admin-pending already")
else:
    print("WARN clear-admin-pending")

sls.write_text(s)

c_path = Path("frontend/src/api/client.ts")
c = c_path.read_text()
old_del = '''      const receipt=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!receipt) throw new Error("Receiving entry not found.");'''
new_del = '''      const receipt=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!receipt){
        removeCachedRowsById([rid], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        return {success:true,alreadyGone:true} as any;
      }'''
if old_del in c:
    c = c.replace(old_del, new_del, 1)
    n += 1
    print("soft-delete-receipt")
else:
    print("WARN soft-delete-receipt")

old_batch = '''      if(!rows.length)throw new Error("Receiving entry not found.");
      const addedDate=String(body?.addedDate||body?.added_date||"").trim();'''
new_batch = '''      if(!rows.length){
        removeCachedRowsById([batchId], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        return {success:true,alreadyGone:true,updatedRows:0} as any;
      }
      const addedDate=String(body?.addedDate||body?.added_date||"").trim();'''
if old_batch in c:
    c = c.replace(old_batch, new_batch, 1)
    n += 1
    print("soft-batch")
else:
    print("WARN soft-batch")

old_put = '''      const existing=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!existing) throw new Error("Receiving entry not found.");
      const quantity=Math.max(0,Number(body?.quantity)||0);'''
new_put = '''      const existing=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!existing){
        removeCachedRowsById([rid], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        throw new Error("Receiving entry was already removed or replaced by sync. Refresh Stock and try again.");
      }
      const quantity=Math.max(0,Number(body?.quantity)||0);'''
if old_put in c:
    c = c.replace(old_put, new_put, 1)
    n += 1
    print("soft-put")
else:
    print("WARN soft-put")
c_path.write_text(c)

db_path = Path("frontend/src/db/database.ts")
db = db_path.read_text()
if "mergeDuplicateInventoryVariants" not in db:
    insert_fn = '''
function mergeDuplicateInventoryVariants() {
  try {
    const rows = db.getAllSync<any>("SELECT id,name,category,category_id,size,unit,quantity,minimum_stock FROM inventory ORDER BY id");
    const norm = (v: any) => String(v ?? "").trim().replace(/\\s+/g, " ").toLowerCase();
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const key = [norm(row.category_id || row.category || row.name), norm(row.size), norm(row.unit || "pcs")].join("|");
      const list = groups.get(key) || [];
      list.push(row);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const keep = list[0];
      let qty = Number(keep.quantity || 0);
      let minStock = Number(keep.minimum_stock || 0);
      for (const dup of list.slice(1)) {
        qty += Number(dup.quantity || 0);
        minStock = Math.max(minStock, Number(dup.minimum_stock || 0));
        db.runSync("UPDATE stock_receipts SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("UPDATE inventory_movements SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("UPDATE patient_implants SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("DELETE FROM inventory WHERE id=?", [dup.id]);
      }
      db.runSync("UPDATE inventory SET quantity=?, minimum_stock=? WHERE id=?", [qty, minStock, keep.id]);
    }
  } catch (error) {
    console.warn("[inventory] duplicate merge skipped:", error);
  }
}

'''
    marker = "function initializeOrthoSyncOutbox()"
    if marker in db:
        db = db.replace(marker, insert_fn + marker, 1)
        n += 1
        print("merge-fn")
    else:
        print("WARN merge-fn")
if "mergeDuplicateInventoryVariants();" not in db:
    call_marker = "initializeOrthoSyncOutbox();"
    if call_marker in db:
        db = db.replace(call_marker, call_marker + "\n  try { mergeDuplicateInventoryVariants(); } catch {}", 1)
        n += 1
        print("merge-call")
db_path.write_text(db)

sca = Path("frontend/src/components/supabase-change-approval-alert.tsx")
if sca.exists():
    t = sca.read_text()
    old = '''      const result = await reviewAllOrthoChanges(workspaceId, decision, "Reviewed as one batch in Ortho Logbook");
      setActionError(result.conflicts > 0
        ? `${result.approved} approved; ${result.conflicts} version conflicts need separate review.`
        : "");
      refreshOrthoCloudSync();
      await checkRequests();'''
    new = '''      const result = await reviewAllOrthoChanges(workspaceId, decision, "Reviewed as one batch in Ortho Logbook");
      setActionError(result.conflicts > 0
        ? `${result.approved} approved; ${result.conflicts} version conflicts need separate review.`
        : result.approved > 0
          ? `Applied ${result.approved} approved change(s).`
          : "");
      refreshOrthoCloudSync();
      setTimeout(() => refreshOrthoCloudSync(), 800);
      setTimeout(() => refreshOrthoCloudSync(), 2500);
      await checkRequests();'''
    if old in t:
        t = t.replace(old, new, 1)
        n += 1
        print("approval-refresh")
        sca.write_text(t)
    else:
        print("WARN approval-refresh")

layout = Path("frontend/app/_layout.tsx")
if layout.exists():
    t = layout.read_text()
    if "repairDatabaseData();" in t and "InteractionManager.runAfterInteractions(() => { try { repairDatabaseData(); } catch {} })" not in t:
        if "InteractionManager" not in t:
            t = t.replace(
                'import { AppState, KeyboardAvoidingView, LogBox, Platform, Pressable, Text, View } from "react-native";',
                'import { AppState, InteractionManager, KeyboardAvoidingView, LogBox, Platform, Pressable, Text, View } from "react-native";',
                1,
            )
        t = t.replace(
            "repairDatabaseData();",
            "InteractionManager.runAfterInteractions(() => { try { repairDatabaseData(); } catch {} });",
            1,
        )
        n += 1
        print("defer-repair")
        layout.write_text(t)

print("TOTAL", n)
