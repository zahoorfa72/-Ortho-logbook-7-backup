// Regression guards for the round-24 sync-visibility fixes
// (audit ~/workspace/ortho-audit/round24/sync-audit.md, 2026-12-09).
//
// User reports: (a) staff-added patient, admin-approved, shows very late on
// other phones or only after restart; (b) admin-deleted patient does not
// update on other phones; (c) admin's patients are not shown to other users
// at all.
//
// Root causes guarded here:
//   B0 — submit_change_request auto-approve inserted actor_id into
//        change_events, a column that does not exist, so every admin submit
//        (and every auto-approved audit row) rolled back entirely.
//   B1 — receiving phone pulled last, aborted before the pull on any throw,
//        advanced its cursor past silently dropped events, had an unverified
//        realtime channel, and re-downloaded an empty seed snapshot every pass.
//   B2 — the snapshot deleted-branch did not supersede a pending local
//        outbox row, so a deleted patient could be re-submitted/resurrected.
//   B4 — decideAll("approve") marked EVERY local submitted row approved,
//        unfiltered by which requests the batch actually decided.
//
// Deliberately NOT guarded as implemented: B5 (seed never advances the
// cursor) must NOT be "fixed" with a cursor jump — a wrong jump silently
// skips events, which is exactly B1.4. The seed must not call setLocalCursor.
//
// Same source-assertion style as the other guard files: the sync code runs
// inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sync = readFileSync(join(root, "frontend/src/utils/sync/supabase-local-sync.ts"), "utf8");
const realtime = readFileSync(join(root, "frontend/src/utils/sync/supabase-sync.ts"), "utf8");
const alert = readFileSync(join(root, "frontend/src/components/supabase-change-approval-alert.tsx"), "utf8");
const migrationPath = join(root, "supabase/migrations/20261209000000_ortho_logbook_fix_admin_auto_approve_actor.sql");
const migration = readFileSync(migrationPath, "utf8");

const runSync = sync.slice(sync.indexOf("async function runSync"));
const pull = sync.slice(sync.indexOf("async function pullApprovedChanges"));
const approvedEvent = sync.slice(
  sync.indexOf("function applyApprovedEvent"),
  sync.indexOf("async function revertDeclinedChange"),
);
const snapshot = sync.slice(sync.indexOf("async function applyWorkspaceRecordsSnapshot"));
const seed = sync.slice(
  sync.indexOf("async function seedExistingLocalData"),
  sync.indexOf("async function pushPendingChanges"),
);
const decideAll = alert.slice(alert.indexOf("const decideAll"));

// 1. B0 — the new migration replaces the bad actor_id insert with
//    changed_by/approved_by and contains no actor_id insert itself.
test("B0 migration fixes the actor_id insert with changed_by/approved_by", () => {
  assert.ok(existsSync(migrationPath), "new migration file missing");
  assert.match(migration, /DO \$fix\$/);
  assert.match(migration, /insert into ortho_logbook\.change_events\(workspace_id,request_id,entity_type,entity_id,operation,payload,version,changed_by,approved_by\)/);
  assert.match(migration, /values \(p_workspace_id,v_id,trim\(p_entity_type\),trim\(p_entity_id\),p_operation,coalesce\(p_payload,'\{\}'::jsonb\),v_current_version\+1,auth\.uid\(\),auth\.uid\(\)\)/);
  // actor_id legitimately appears in the header comment, in the OLD insert
  // being replaced, and in the guard message — but the NEW insert must not
  // contain it.
  const newBlock = migration.slice(migration.indexOf("$new$"), migration.indexOf("$new$;", migration.indexOf("$new$")));
  assert.doesNotMatch(newBlock, /actor_id/);
  // The fix must refuse to run against a live function that carries neither
  // the expected bad insert nor the already-fixed insert, instead of
  // silently doing nothing. (Hotfix d5d8850 made the migration idempotent:
  // if the production hotfix already repaired the function, it no-ops.)
  assert.match(migration, /ELSIF position\(v_new in v_definition\) > 0 THEN/);
  assert.match(migration, /RAISE EXCEPTION 'Unexpected submit_change_request audit insert; inspect the live function before applying\./);
});

// 1b. B0 — the old migrations are never edited: the bad insert is still in
//     both of them, and only the new migration repairs the live function.
test("B0 old migrations untouched; both still carry the bad insert", () => {
  for (const name of [
    "20261205200000_ortho_logbook_all_admins_auto_approve.sql",
    "20261207000000_ortho_logbook_auto_approve_audit_history.sql",
  ]) {
    const old = readFileSync(join(root, "supabase/migrations", name), "utf8");
    assert.match(old, /insert into ortho_logbook\.change_events\(workspace_id,request_id,entity_type,entity_id,operation,payload,version,actor_id\)/);
  }
});

// 2. B1 P1 — runSync pulls approved changes BEFORE pushing, and a
//    push/refresh failure is caught on its own so it can never skip the
//    already-applied pull.
test("B1 P1 pull runs before push and push failure cannot skip the pull", () => {
  const pullAt = runSync.indexOf("await pullApprovedChanges(workspaceId, deviceId);");
  const pushAt = runSync.indexOf("await pushPendingChanges(workspaceId, deviceId, userId, liveRole, livePermissions, isEmptyCloudBaseline);");
  assert.ok(pullAt > -1, "pull call missing from runSync");
  assert.ok(pushAt > -1, "push call missing from runSync");
  assert.ok(pullAt < pushAt, "pull must run before push in runSync");
  assert.match(runSync, /outbound sync deferred; inbound pull already applied/);
  const refreshAt = runSync.indexOf("await refreshSubmittedRequestStatuses(workspaceId, userId);");
  assert.ok(refreshAt > pushAt, "refresh must stay with the guarded outbound phase");
});

// 3. B1 P2 — applyApprovedEvent reports whether the event landed, and the
//    pull only advances the cursor (local and server) past applied events.
test("B1 P2 applyApprovedEvent returns false when the event was not applied", () => {
  assert.match(approvedEvent, /function applyApprovedEvent\(event: CloudChange, workspaceId: string\): boolean/);
  assert.match(approvedEvent, /if \(!names\.length \|\| !primary\.every\(\(key\) => names\.includes\(key\)\)\) return false;/);
  const afterConflictWarn = approvedEvent.slice(approvedEvent.indexOf("remote row has a local uniqueness conflict"));
  assert.match(afterConflictWarn, /remote row has a local uniqueness conflict:", error\);\s*(?:\/\/[^\n]*\n\s*)*return false;/);
  assert.match(approvedEvent, /return true;\n\}/);
});

test("B1 P2 pull holds the cursor on an unapplied event and stops the page", () => {
  assert.match(pull, /const applied = applyApprovedEvent\(event, workspaceId\);/);
  assert.doesNotMatch(pull, /applyApprovedEvent\(event, workspaceId\);\s*\n\s*setLocalCursor\(workspaceId, event\.id\);/);
  assert.match(pull, /if \(!applied\) \{\s*\n\s*console\.warn\("\[ortho-supabase-sync\] approved event not applied; cursor held at"/);
  assert.match(pull, /if \(heldEvent\) break;/);
  // The server cursor must not be saved past the held event: the break
  // comes before saveOrthoSyncCursor in the page loop.
  assert.ok(pull.indexOf("if (heldEvent) break;") < pull.indexOf("await saveOrthoSyncCursor(workspaceId, deviceId, events[events.length - 1].id);"));
});

// 4. B1 P3 — realtime resubscribe uses a fresh topic, and a dead channel is
//    surfaced instead of silently degrading to the poll.
test("B1 P3 realtime resubscribe uses a fresh topic and marks a dead channel", () => {
  // The topic is created inside subscribeOnce, so every resubscribe gets a
  // new sequence number instead of reusing the removed channel's topic.
  assert.ok(realtime.indexOf("const subscribeOnce") < realtime.indexOf('const topic = "ortho-approved-"'));
  assert.match(realtime, /export function isOrthoRealtimeDead\(\): boolean/);
  assert.match(realtime, /if \(status === "SUBSCRIBED"\) \{\s*\n\s*orthoRealtimeDead = false;/);
  assert.match(realtime, /orthoRealtimeDead = true;\s*\n\s*console\.warn\("\[ortho-supabase-sync\] realtime channel dead \("/);
});

// 5. B1 P3 — an empty seed snapshot for a non-admin backs off the full
//    re-download for 5 minutes instead of starving the pull every pass.
test("B1 P3 empty seed snapshot records a retry timestamp and backs off", () => {
  assert.match(seed, /seed_retry_at:/);
  assert.match(seed, /Date\.now\(\) - seedRetryAt < 5 \* 60 \* 1000/);
  assert.match(seed, /INSERT OR REPLACE INTO ortho_sync_state\(key,value\) VALUES\(\?,\?\)", \[seedRetryKey, String\(Date\.now\(\)\)\]/);
});

// 6. B1 P3 / B5 — the seed must NOT advance the event cursor (a cursor jump
//    would silently skip events, exactly the B1.4 failure).
test("B5 seed does not jump the event cursor", () => {
  assert.doesNotMatch(seed, /setLocalCursor/);
});

// 7. B2 — the snapshot deleted-branch supersedes a pending/submitted local
//    outbox row for the same entity, like the upsert branch already does.
test("B2 snapshot deleted branch supersedes the pending outbox row", () => {
  const deletedStart = snapshot.indexOf("remote.deleted === true");
  assert.ok(deletedStart > -1, "deleted branch missing from snapshot");
  const deletedBranch = snapshot.slice(deletedStart, snapshot.indexOf("continue;", deletedStart));
  // Updated 2026-12-09 (admin-delete-server-block round): a server-held-back
  // row must be superseded too, or its 10-minute retry would re-submit the
  // deleted row and resurrect it.
  assert.match(deletedBranch, /UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=\? AND entity_id=\? AND status IN \('pending','submitted','blocked_server'\)/);
});

// 8. B4 — decideAll only marks outbox rows approved for the requests this
//    batch actually decided, filtered by cloud_request_id.
test("B4 decideAll marks only the decided requests approved, filtered by cloud_request_id", () => {
  assert.doesNotMatch(alert, /UPDATE ortho_sync_outbox SET status='approved' WHERE status='submitted'/);
  assert.match(decideAll, /const decidedIds = \(fresh \?\? requests\)/);
  assert.match(decideAll, /\.filter\(\(item\) => item\.status === "pending" \|\| item\.status === "conflict"\)/);
  assert.match(decideAll, /db\.runSync\("UPDATE ortho_sync_outbox SET status='approved' WHERE cloud_request_id=\? AND status='submitted'", \[id\]\)/);
  // The list is fetched just before deciding, ahead of the batch RPC.
  assert.ok(decideAll.indexOf("await checkRequests()") < decideAll.indexOf("await reviewAllOrthoChanges("));
});
