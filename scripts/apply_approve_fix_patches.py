from pathlib import Path
import subprocess
import tempfile

patches = []
patches.append("""--- a/frontend/src/utils/sync/supabase-local-sync.ts
+++ b/frontend/src/utils/sync/supabase-local-sync.ts
@@ -159,9 +159,21 @@
 }
 
 async function seedExistingLocalData(workspaceId: string, userId: string, role: OrthoRole, permissions: SyncPermissions) {
-  const seedKey = \"seeded:\" + workspaceId + \":\" + userId + \":\" + role + \":\" + Number(permissions.can_edit_patients) + \":\" + Number(permissions.full_app_access);
+  // Seed only once per workspace member. Re-seeding on every role/permission
+  // change flooded Approve with hundreds of historical rows on each app launch.
+  const seedKey = \"seeded:\" + workspaceId + \":\" + userId;
   const marker = db.getFirstSync<any>(\"SELECT value FROM ortho_sync_state WHERE key=?\", [seedKey]);
   if (marker?.value === \"done\") return;
+  // Older builds stored role/permission in the seed key. Treat those as done so
+  // we never re-queue the whole database for approval on upgrade/launch.
+  const prior = db.getFirstSync<any>(
+    \"SELECT key FROM ortho_sync_state WHERE key LIKE ? AND value='done' LIMIT 1\",
+    [\"seeded:\" + workspaceId + \":\" + userId + \"%\"],
+  );
+  if (prior?.key) {
+    db.runSync(\"INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)\", [seedKey, \"done\"]);
+    return;
+  }
 
   // Settings live in AsyncStorage. Import only safe, durable preferences into
   // SQLite while triggers are suppressed; the normal comparison below decides
""")
print('partial')
