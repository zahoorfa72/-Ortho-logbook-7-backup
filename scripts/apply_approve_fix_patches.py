from pathlib import Path
n = 0

# 1) database suppress merge
p = Path("frontend/src/db/database.ts")
t = p.read_text()
a = 'function mergeDuplicateInventoryVariants() {\n  try {\n    const rows = db.getAllSync'
b = "function mergeDuplicateInventoryVariants() {\n  try {\n    // Must not emit ortho_sync_outbox rows on every app launch.\n    db.runSync(\"INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')\");\n    const rows = db.getAllSync"
if a in t and "Must not emit ortho_sync_outbox" not in t:
    t = t.replace(a, b, 1)
    n += 1
    print("m1")
a = '    console.warn("[inventory] duplicate merge skipped:", error);\n  }\n}\n\nfunction initializeOrthoSyncOutbox()'
b = '    console.warn("[inventory] duplicate merge skipped:", error);\n  } finally {\n    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(\'ortho_sync_suppressed\',\'0\')"); } catch {}\n  }\n}\n\nfunction initializeOrthoSyncOutbox()'
if a in t and "duplicate merge skipped" in t:
    t = t.replace(a, b, 1)
    n += 1
    print("m2")
a = 'export function repairDatabaseData() {\n  try {\n    db.withTransactionSync(() => {'
b = "export function repairDatabaseData() {\n  try {\n    db.runSync(\"INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')\");\n    db.withTransactionSync(() => {"
if a in t and "repairDatabaseData" in t:
    if "ortho_sync_suppressed','1')" not in t[t.find("export function repairDatabaseData"):t.find("export function repairDatabaseData")+300]:
        t = t.replace(a, b, 1)
        n += 1
        print("r1")
a = '    console.error("[database] repairDatabaseData failed:", e);\n    return false;\n  }\n}'
b = '    console.error("[database] repairDatabaseData failed:", e);\n    return false;\n  } finally {\n    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(\'ortho_sync_suppressed\',\'0\')"); } catch {}\n  }\n}'
if a in t:
    idx = t.find("export function repairDatabaseData")
    if "finally" not in t[idx:idx+900]:
        t = t.replace(a, b, 1)
        n += 1
        print("r2")
p.write_text(t)

# 2) local-sync seed + snapshot
p = Path("frontend/src/utils/sync/supabase-local-sync.ts")
t = p.read_text()
a = '  const seedKey = "seeded:" + workspaceId + ":" + userId + ":" + role + ":" + Number(permissions.can_edit_patients) + ":" + Number(permissions.full_app_access);\n  const marker = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", [seedKey]);\n  if (marker?.value === "done") return;'
b = '''  const seedKey = "seeded:" + workspaceId + ":" + userId;
  const marker = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", [seedKey]);
  if (marker?.value === "done") return;
  const prior = db.getFirstSync<any>(
    "SELECT key FROM ortho_sync_state WHERE key LIKE ? AND value='done' LIMIT 1",
    ["seeded:" + workspaceId + ":" + userId + "%"],
  );
  if (prior?.key) {
    db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [seedKey, "done"]);
    return;
  }'''
if a in t:
    t = t.replace(a, b, 1)
    n += 1
    print("seed")
a = '      const seedKey = "seeded:" + workspaceId + ":" + userId + ":" + liveRole + ":" + Number(livePermissions.can_edit_patients) + ":" + Number(livePermissions.full_app_access);'
b = '      const seedKey = "seeded:" + workspaceId + ":" + userId;'
if a in t:
    t = t.replace(a, b, 1)
    n += 1
    print("seed-write")

if "async function applyWorkspaceRecordsSnapshot" not in t:
    fn = r'''
async function applyWorkspaceRecordsSnapshot(workspaceId: string) {
  const remoteRecords: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from("records")
      .select("entity_type,entity_id,version,payload,deleted")
      .eq("workspace_id", workspaceId)
      .order("entity_type", { ascending: true })
      .order("entity_id", { ascending: true })
      .range(offset, offset + 999);
    if (error) throw error;
    const page = data || [];
    remoteRecords.push(...page);
    if (page.length < 1000) break;
  }
  db.withTransactionSync(() => {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      for (const remote of remoteRecords) {
        const table = String(remote.entity_type || "");
        const config = TABLES[table];
        if (!config) continue;
        const entityIdValue = String(remote.entity_id || "");
        if (remote.deleted === true) {
          const primary = config.key;
          if (primary.length === 1) {
            db.runSync(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(primary[0])}=?`, [entityIdValue]);
          }
          db.runSync("INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)", [table, entityIdValue, Number(remote.version || 0)]);
          continue;
        }
        const payload = cleanPayload(remote.payload || {});
        const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(table)})`);
        const allowed = new Set(columns.map((column: any) => String(column.name)));
        const names = Object.keys(payload).filter((key) => allowed.has(key) && !(config.omit || []).includes(key));
        const primary = config.key;
        if (!names.length || !primary.every((key) => names.includes(key))) continue;
        const values = names.map((key) => payload[key]);
        const conflictTarget = primary.map(quoteIdentifier).join(",");
        const updates = names.filter((key) => !primary.includes(key));
        const updateClause = updates.length
          ? updates.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",")
          : primary.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",");
        const sql = `INSERT INTO ${quoteIdentifier(table)}(${names.map(quoteIdentifier).join(",")}) VALUES(${names.map(() => "?").join(",")}) ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateClause}`;
        try { db.runSync(sql, values); } catch (error) { console.warn("[ortho-supabase-sync] snapshot row skipped:", table, entityIdValue, error); }
        db.runSync("INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)", [table, entityIdValue, Number(remote.version || 0)]);
        db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted')", [table, entityIdValue]);
      }
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    }
  });
}

'''
    marker = "async function runSync(workspaceId: string, deviceId: string, userId: string) {"
    if marker in t:
        t = t.replace(marker, fn + marker, 1)
        n += 1
        print("fn")

if "await pullApprovedChanges(workspaceId, deviceId);" in t:
    if "applyWorkspaceRecordsSnapshot(workspaceId)" not in t[t.find("await pullApprovedChanges(workspaceId, deviceId);"):t.find("await pullApprovedChanges(workspaceId, deviceId);")+220]:
        t = t.replace(
            "await pullApprovedChanges(workspaceId, deviceId);",
            "await pullApprovedChanges(workspaceId, deviceId);\n      try { await applyWorkspaceRecordsSnapshot(workspaceId); } catch (e) { console.warn('[ortho-supabase-sync] records snapshot failed:', e); }",
            1,
        )
        n += 1
        print("call")

old = """export function refreshOrthoCloudSync() {\n  if (runningWorkspace && currentDeviceId) {\n    void runSync(runningWorkspace, currentDeviceId, currentUserId);\n  }\n}"""
new = """export function refreshOrthoCloudSync() {\n  if (runningWorkspace && currentDeviceId) {\n    void runSync(runningWorkspace, currentDeviceId, currentUserId);\n  }\n}\n\nexport async function applyOrthoWorkspaceRecordsSnapshot() {\n  if (!runningWorkspace) return;\n  try {\n    await applyWorkspaceRecordsSnapshot(runningWorkspace);\n  } catch (error) {\n    console.warn(\"[ortho-supabase-sync] manual records snapshot failed:\", error);\n  }\n}"""
if "applyOrthoWorkspaceRecordsSnapshot" not in t and old in t:
    t = t.replace(old, new, 1)
    n += 1
    print("export")
p.write_text(t)

# 3) approval
p = Path("frontend/src/components/supabase-change-approval-alert.tsx")
t = p.read_text()
if "applyOrthoWorkspaceRecordsSnapshot" not in t:
    t = t.replace(
        'import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";',
        'import { refreshOrthoCloudSync, applyOrthoWorkspaceRecordsSnapshot } from "@/src/utils/sync/supabase-local-sync";',
        1,
    )
    if "setTimeout(() => refreshOrthoCloudSync(), 800);" in t:
        t = t.replace(
            "      refreshOrthoCloudSync();\n      setTimeout(() => refreshOrthoCloudSync(), 800);\n      setTimeout(() => refreshOrthoCloudSync(), 2500);\n      await checkRequests();",
            "      refreshOrthoCloudSync();\n      try { await applyOrthoWorkspaceRecordsSnapshot(); } catch {}\n      setTimeout(() => { refreshOrthoCloudSync(); void applyOrthoWorkspaceRecordsSnapshot(); }, 800);\n      setTimeout(() => refreshOrthoCloudSync(), 2500);\n      await checkRequests();",
            1,
        )
        n += 1
        print("ui")
    p.write_text(t)

print("TOTAL", n)
