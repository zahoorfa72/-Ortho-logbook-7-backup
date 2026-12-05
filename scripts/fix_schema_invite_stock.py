from pathlib import Path
n = 0

mig = Path("supabase/migrations/20261206023000_ortho_logbook_schema_usage_and_member_grants.sql")
mig.parent.mkdir(parents=True, exist_ok=True)
mig.write_text(r'''-- Fix: permission denied for schema ortho_logbook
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
''')
n += 1
print("migration")

um = Path("frontend/app/user-management.tsx")
t = um.read_text()
if "resolveOrthoWorkspaceId" not in t:
    t = t.replace(
        'import { inviteOrthoLocalUser, setOrthoLocalUserActive, updateOrthoLocalUserPermissions, resetOrthoCloudMemberPassword } from "@/src/auth/supabase-auth";',
        'import { inviteOrthoLocalUser, setOrthoLocalUserActive, updateOrthoLocalUserPermissions, resetOrthoCloudMemberPassword, resolveOrthoWorkspaceId } from "@/src/auth/supabase-auth";',
        1,
    )
    old = '''  useEffect(() => {
    let active = true;
    const loadWorkspace = () => {
      void storage.secureGet("ortho_supabase_workspace_id_v1", "").then((value) => {
        if (active) setCloudWorkspaceId(typeof value === "string" ? value : "");
      });
    };
    loadWorkspace();
    const timer = setInterval(loadWorkspace, 3_000);
    return () => { active = false; clearInterval(timer); };
  }, [user?.id]);'''
    new = '''  useEffect(() => {
    let active = true;
    const loadWorkspace = () => {
      void resolveOrthoWorkspaceId().then((value) => {
        if (active) setCloudWorkspaceId(value || "");
      }).catch(() => {
        if (active) setCloudWorkspaceId("");
      });
    };
    loadWorkspace();
    const timer = setInterval(loadWorkspace, 3_000);
    return () => { active = false; clearInterval(timer); };
  }, [user?.id]);'''
    if old in t:
        t = t.replace(old, new, 1)
        n += 1
        print("um-resolve")
    old_msg = '{!cloudWorkspaceId ? <Text style={styles.meta}>Connect the administrator account to Supabase to see shared members here.</Text> : null}'
    new_msg = '{!cloudWorkspaceId ? <Text style={styles.meta}>Connect the administrator cloud account (Settings → Connect Cloud Account) with the same email used for Supabase. After connecting, workspace members and pending invitations appear here. Create a local user below to invite their email to the cloud workspace.</Text> : null}'
    if old_msg in t:
        t = t.replace(old_msg, new_msg, 1)
        n += 1
        print("um-msg")
    um.write_text(t)

sa = Path("frontend/src/auth/supabase-auth.ts")
t = sa.read_text()
old_inv = '''  const workspaceId = await storage.secureGet(WORKSPACE_KEY, "");
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  await inviteOrthoWorkspaceMemberByEmail({'''
if old_inv in t:
    t = t.replace(old_inv, '''  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  await inviteOrthoWorkspaceMemberByEmail({''', 1)
    n += 1
    print("invite-resolve")
old_upd = '''  const workspaceId = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
  if (!workspaceId) throw new Error("No connected Ortho workspace.");
  const active = await updateOrthoWorkspaceMemberPermissionsByEmail({'''
if old_upd in t:
    t = t.replace(old_upd, '''  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("No connected Ortho workspace. Open Settings → Connect Cloud Account first.");
  const active = await updateOrthoWorkspaceMemberPermissionsByEmail({''', 1)
    n += 1
    print("update-resolve")
for old in [
    '''  const workspaceId = await storage.secureGet(WORKSPACE_KEY, "");
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  await setOrthoWorkspaceMemberActiveByEmail''',
    '''  const workspaceId = await storage.secureGet(WORKSPACE_KEY, "");
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  const { data, error } = await supabase.functions.invoke("reset-workspace-member-password"''',
]:
    if old in t:
        t = t.replace(old, old.replace('await storage.secureGet(WORKSPACE_KEY, "")', 'await resolveOrthoWorkspaceId()'), 1)
        n += 1
        print("auth-resolve-extra")
sa.write_text(t)

dbp = Path("frontend/src/db/database.ts")
db = dbp.read_text()
if "recoverMissingStockReceiptsFromMovements" not in db:
    recover = r'''
function recoverMissingStockReceiptsFromMovements() {
  try {
    const marker = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", ["stock-receipt-recovery-from-movements-v1"]);
    if (marker?.value === "done") return;
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      const purchases = db.getAllSync<any>(
        "SELECT inventory_id, amount, note, created_at, user_id FROM inventory_movements WHERE type='purchase' AND amount > 0 ORDER BY created_at ASC"
      );
      for (const row of purchases) {
        const inventoryId = String(row.inventory_id || "");
        if (!inventoryId) continue;
        const amount = Number(row.amount || 0);
        if (!(amount > 0)) continue;
        const createdAt = String(row.created_at || new Date().toISOString());
        const exists = db.getFirstSync<any>(
          "SELECT id FROM stock_receipts WHERE inventory_id=? AND ABS(quantity-?)<0.0001 AND created_at=? LIMIT 1",
          [inventoryId, amount, createdAt],
        );
        if (exists) continue;
        const inv = db.getFirstSync<any>("SELECT id,name,category_id,category,size,unit,minimum_stock FROM inventory WHERE id=? LIMIT 1", [inventoryId]);
        if (!inv) continue;
        const rid = Math.random().toString(36).slice(2) + Date.now().toString(36);
        db.runSync(
          "INSERT INTO stock_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [rid, inventoryId, rid, inv.category_id || null, String(inv.category || inv.name || ""), String(inv.size || ""), amount, String(inv.unit || "pcs"), Number(inv.minimum_stock || 0), createdAt.slice(0, 10), null, "[]", String(row.note || "Recovered receive entry"), createdAt, row.user_id || null],
        );
      }
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", ["stock-receipt-recovery-from-movements-v1", "done"]);
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    }
  } catch (error) {
    console.warn("[inventory] stock receipt recovery skipped:", error);
  }
}

'''
    if "function mergeDuplicateInventoryVariants()" in db:
        db = db.replace("function mergeDuplicateInventoryVariants()", recover + "function mergeDuplicateInventoryVariants()", 1)
        n += 1
        print("recover-fn")
if "inventory-duplicate-merge-v2-done" not in db:
    old_m = '''function mergeDuplicateInventoryVariants() {
  try {
    // Must not emit ortho_sync_outbox rows on every app launch.
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");'''
    new_m = '''function mergeDuplicateInventoryVariants() {
  try {
    const mergeDone = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", ["inventory-duplicate-merge-v2-done"]);
    if (mergeDone?.value === "done") return;
    // Must not emit ortho_sync_outbox rows on every app launch.
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");'''
    if old_m in db:
        db = db.replace(old_m, new_m, 1)
        old_c = '''  } catch (error) {
    console.warn("[inventory] duplicate merge skipped:", error);
  } finally {
    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  }
}'''
        new_c = '''    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", ["inventory-duplicate-merge-v2-done", "done"]);
  } catch (error) {
    console.warn("[inventory] duplicate merge skipped:", error);
  } finally {
    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  }
}'''
        if old_c in db:
            db = db.replace(old_c, new_c, 1)
            n += 1
            print("merge-once")
if "recoverMissingStockReceiptsFromMovements();" not in db and "try { mergeDuplicateInventoryVariants(); } catch {}" in db:
    db = db.replace(
        "try { mergeDuplicateInventoryVariants(); } catch {}",
        "try { mergeDuplicateInventoryVariants(); } catch {}\n  try { recoverMissingStockReceiptsFromMovements(); } catch {}",
        1,
    )
    n += 1
    print("recover-call")
dbp.write_text(db)
print("TOTAL", n)
