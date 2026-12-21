import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const sync = readFileSync("frontend/src/utils/sync/supabase-local-sync.ts", "utf8");
const pill = readFileSync("frontend/src/components/supabase-sync-status.tsx", "utf8");
const html = readFileSync("frontend/app/+html.tsx", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
test("adaptive sync poll: fast only with pending work or dead realtime", () => {
  assert.equal(app.expo.version, "1.6.19");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
  assert.match(sync, /pending > 0 \|\| isOrthoRealtimeDead\(\) \|\| Date\.now\(\) - lastSyncStartedAt >= 60_000/);
});
test("idle sync pass does no unconditional writes", () => {
  assert.match(sync, /if \(stuck === "1"\) db\.runSync/);
  assert.match(sync, /writeSyncStatusOnce/);
  assert.doesNotMatch(sync, /secureSet\("ortho_supabase_status_v1", interimStatus\)/);
  assert.match(sync, /lastAdminPendingCheckAt > 5 \* 60 \* 1000/);
});
test("pill refresh is one query and skips unchanged re-render", () => {
  assert.match(pill, /lastRefreshSignature/);
  assert.match(pill, /AS blocked_payload/);
  assert.doesNotMatch(pill, /status='blocked_payload'"\)/);
});
test("web database persist debounced with pagehide flush", () => {
  assert.match(html, /setTimeout\(flush,1500\)/);
  assert.match(html, /addEventListener\('pagehide',flush\)/);
});
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const backup = readFileSync("frontend/src/utils/storage/backup.ts", "utf8");
test("note/lab web images persistable, Drive backup only, meta syncs", () => {
  assert.match(page, /persistablePickedImage/);
  assert.match(page, /queueOrthoRecordSync\("patients", patient\.id\)/);
  assert.match(backup, /blob:/);
  assert.match(page, /setImageRun/);
});
