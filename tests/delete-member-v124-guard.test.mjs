// 1.8.3: User management Delete failed "Edge Function returned a non-2xx
// status code". History FKs (records.updated_by, change_events) block
// auth hard-delete for any doctor who saved a record. Fix: membership +
// devices removed, hard-delete tried, else tombstone ban + freed email,
// patient data untouched; app shows the real function error.
import fs from "node:fs";
const fn = fs.readFileSync(new URL("../supabase/functions/delete-workspace-member/index.ts", import.meta.url), "utf8");
const auth = fs.readFileSync(new URL("../frontend/src/auth/supabase-auth.ts", import.meta.url), "utf8");
const app = JSON.parse(fs.readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));
const checks = [
  ["version 1.8.3", app.expo.version === "1.8.3" && app.expo.runtimeVersion === "1.8.3"],
  ["admin-only caller check", fn.includes('eq("role", "admin")') && fn.includes("Only an active workspace administrator")],
  ["self-delete blocked", fn.includes("You cannot delete your own administrator account")],
  ["membership deleted", fn.includes('from("workspace_members")') && fn.includes(".delete().eq(\"workspace_id\", workspaceId).eq(\"user_id\", authUser.id)")],
  ["devices deleted", fn.includes('from("devices")')],
  ["hard delete tried", fn.includes("admin.auth.admin.deleteUser(authUser.id)")],
  ["tombstone ban fallback", fn.includes('ban_duration: "876000h"') && fn.includes("@deleted.invalid")],
  ["no patient records touched", !fn.includes('from("records")') && !fn.includes('from("change_events")')],
  ["real error surfaced in app", auth.includes("error as any).context?.json()")],
];
let fail = 0;
for (const [n, ok] of checks) { console.log(ok ? "PASS" : "FAIL", n); if (!ok) fail++; }
if (fail) process.exit(1);
console.log("ALL PASS v124");
