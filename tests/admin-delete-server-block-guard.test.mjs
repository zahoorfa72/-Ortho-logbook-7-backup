// Regression guards for admin deletes / other-admin data never reaching
// other phones, and the pill stuck on "Upload pending" forever
// (branch fix/admin-delete-server-block-upload-pending, 2026-12-09).
//
// The user reported, after PR #24 was merged and its migration was
// (reportedly) applied live: patient records do show to users, but an
// admin delete of a patient does not show on other phones; data saved by
// another admin does not show to other users either; and sync always says
// update pending. Three code-proven defects explain all three symptoms
// with one root cause:
//   1. A deterministic server-schema error looped forever. The PR #24
//      actor_id bug makes submit_change_request fail with
//      'column "actor_id" does not exist' (Postgres 42703) while its
//      migration has not actually taken effect on the live project.
//      classifySubmitError matched none of its blocked patterns, so it
//      returned "retry": the admin's add/delete row stayed 'pending',
//      retried on every pass, pendingCount never reached 0, the pill
//      could never clear — and the row never reached any other phone,
//      because the rolled-back submit created no request, no record and
//      no event. Staff adds still worked (they go through the review
//      path, whose columns are correct), which is exactly the asymmetry
//      the user saw. The fix: "does not exist" / 42703 errors become a
//      new "blocked_server" outcome; the row is held back (kept, logged)
//      instead of retried every pass, and runSync re-queues held-back
//      rows every 10 minutes, so the phone heals itself once the server
//      is fixed. The exact server message is logged — it names the
//      missing column, which is the diagnosis.
//   2. The pill counted submitted rows as "Upload pending". Its
//      "Upload pending N" title used the pending+submitted count, and
//      its stale-status override only fired when that combined count
//      was zero — so with rows already submitted (waiting for approval)
//      it kept saying "Upload pending" after the upload had finished.
//      The fix: pending and submitted are counted separately; the title
//      and the override use the pending-only count.
//   3. A delete event whose payload lacks its primary key was silently
//      skipped while the cursor still advanced past it — the delete
//      vanished on the receiving phone with no trace. The upsert branch
//      already reports that case as not-applied (cursor held); the
//      delete branch now does the same.
// A held-back server row must also never resurrect a remotely deleted
// row: 'blocked_server' is included in every supersede/cleanup list
// that already covers pending/submitted rows, so an approved delete or
// snapshot delete supersedes it instead of letting the next retry
// re-submit the deleted row.
//
// Same style as the other guard files: the sync code runs inside React
// Native / Expo, so the pure functions are extracted from source and run
// in Node (transpiled with the repo's TypeScript), and the rest is
// source assertions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));
const ts = require("typescript");
const sync = readFileSync(join(root, "frontend/src/utils/sync/supabase-local-sync.ts"), "utf8");
const pill = readFileSync(join(root, "frontend/src/components/supabase-sync-status.tsx"), "utf8");

function extractFunction(source, fnName) {
  const start = source.indexOf("export function " + fnName + "(");
  assert.notEqual(start, -1, fnName + " not found");
  const bodyStart = source.indexOf("{", start);
  let depth = 0;
  let i = bodyStart;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (!depth) break;
    }
  }
  const fnSrc = source.slice(start, i + 1).replace("export function", "function");
  const js = ts.transpileModule(fnSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  return new Function(js + "\nreturn " + fnName + ";")();
}

const classifySubmitError = extractFunction(sync, "classifySubmitError");
const deriveOrthoSyncStatus = extractFunction(sync, "deriveOrthoSyncStatus");

// 1. A deterministic server-schema error must NOT loop in pending forever.
test("actor_id / does-not-exist submit errors become blocked_server, not retry", () => {
  assert.equal(classifySubmitError('column "actor_id" does not exist'), "blocked_server");
  assert.equal(classifySubmitError('ERROR: 42703 column "actor_id" does not exist'), "blocked_server");
  assert.equal(
    classifySubmitError("function ortho_logbook.submit_change_request(uuid) does not exist"),
    "blocked_server",
  );
  assert.equal(classifySubmitError('relation "ortho_logbook.records" does not exist'), "blocked_server");
});

// 2. The other classifications are unchanged: transient stays retry,
//    device/permission/payload keep their existing outcomes.
test("other submit-error classifications are unchanged", () => {
  assert.equal(classifySubmitError("Network request failed"), "retry");
  assert.equal(classifySubmitError("Device access denied"), "device");
  assert.equal(classifySubmitError("Your workspace role does not allow patient record changes"), "blocked_permission");
  assert.equal(classifySubmitError("Change payload is too large; split it into smaller records"), "blocked_payload");
  assert.equal(classifySubmitError("Unsupported operation"), "blocked_payload");
});

// 3. The status derivation itself is unchanged (pending beats submitted
//    beats connected); the pill fix is about which rows are counted.
test("status derivation from live counts is unchanged", () => {
  assert.equal(deriveOrthoSyncStatus(1, 0), "upload_pending");
  assert.equal(deriveOrthoSyncStatus(0, 1), "waiting_for_approval");
  assert.equal(deriveOrthoSyncStatus(0, 0), "connected");
  assert.equal(deriveOrthoSyncStatus(2, 3), "upload_pending");
});

// 4. A blocked_server row leaves the pending queue, is kept and logged,
//    and is retried at most every 10 minutes so the phone heals itself
//    once the server migration has taken effect live.
test("blocked_server rows leave the queue and are re-queued on a 10-minute cadence", () => {
  assert.match(sync, /if \(outcome === "blocked_server"\) \{/);
  assert.match(sync, /UPDATE ortho_sync_outbox SET status='blocked_server' WHERE id=\?/);
  assert.match(sync, /record held back because the server is broken for it/);
  assert.match(sync, /blocked_server_retry_at/);
  assert.match(sync, /Date\.now\(\) - lastRetryAt >= 10 \* 60 \* 1000/);
  assert.match(sync, /UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_server'/);
});

// 5. A held-back server row must never resurrect a remotely deleted row:
//    every supersede/cleanup list that covers pending/submitted rows must
//    also cover blocked_server rows.
test("blocked_server rows are superseded by remote deletes like pending rows", () => {
  // Incoming approved event: a local blocked_server row for the same
  // entity is treated as a local pending change (conflict + supersede).
  assert.match(
    sync,
    /SELECT id,payload_json FROM ortho_sync_outbox WHERE entity_type=\? AND entity_id=\? AND status IN \('pending','submitted','blocked_server'\)/,
  );
  // Snapshot delete and upsert branches supersede it.
  assert.match(
    sync,
    /UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=\? AND entity_id=\? AND status IN \('pending','submitted','blocked_server'\)/,
  );
  // A submitted row supersedes older held-back rows for the same entity.
  assert.match(
    sync,
    /status IN \('blocked_payload','blocked_permission','blocked_server','declined'\)/,
  );
  // A declined change drops queued rows for the entity, including held-back ones.
  assert.match(
    sync,
    /status IN \('pending','submitted','blocked_permission','blocked_payload','blocked_server','declined'\)/,
  );
  // Inventory quantity preservation treats it as an unsubmitted local change.
  assert.match(
    sync,
    /SELECT id FROM ortho_sync_outbox WHERE status IN \('pending','submitted','blocked_server'\) AND \(/,
  );
});

// 6. A delete event without its primary key must hold the cursor instead
//    of being silently skipped while the cursor advances past it.
test("delete events without a primary key report not-applied", () => {
  const applyFn = sync.slice(sync.indexOf("function applyApprovedEvent("));
  const deleteBranch = applyFn.slice(0, applyFn.indexOf("} else {", applyFn.indexOf('event.operation === "delete"')));
  assert.match(deleteBranch, /if \(!args\.every\(\(value\) => value !== undefined && value !== null\)\) \{\s*\n\s*\/\/ A delete without its primary key/);
  assert.match(deleteBranch, /return false;/);
});

// 7. The pill must show a server block plainly (never hidden like a
//    payload block), and must count pending and submitted separately so
//    "Upload pending" never counts rows already submitted.
test("pill shows server-blocked rows and counts pending separately from submitted", () => {
  assert.match(pill, /status='blocked_server'/);
  assert.match(pill, /blockedServerCount/);
  assert.match(pill, /title = "Server sync blocked " \+ blockedServerCount/);
  assert.match(pill, /status === "upload_pending" && pendingCount === 0/);
  assert.match(pill, /title = "Upload pending " \+ pendingCount/);
  assert.match(pill, /SELECT COUNT\(\*\) AS count FROM ortho_sync_outbox WHERE status='pending'/);
});

// 8. The PR #24 migration must still match the live-candidate function
//    text byte-for-byte: if a later edit changes the old submit function,
//    the migration's position() check would raise and the fix would never
//    apply live — and no other migration may re-introduce actor_id.
test("PR #24 migration still matches the submit function it repairs", () => {
  const migrations = join(root, "supabase/migrations");
  const fix = readFileSync(join(migrations, "20261209000000_ortho_logbook_fix_admin_auto_approve_actor.sql"), "utf8");
  const oldMatch = fix.match(/v_old text := \$old\$(.*?)\$old\$/s);
  assert.ok(oldMatch, "fix migration must carry the expected old text");
  const vOld = oldMatch[1].replace(/^\n/, "").replace(/\n$/, "");
  const current = readFileSync(
    join(migrations, "20261207000000_ortho_logbook_auto_approve_audit_history.sql"),
    "utf8",
  );
  assert.ok(current.includes(vOld), "fix migration v_old must match the 20261207 submit function byte-for-byte");
  const actorFiles = readdirSync(migrations).filter((name) => {
    if (!name.endsWith(".sql")) return false;
    return readFileSync(join(migrations, name), "utf8").includes("actor_id");
  });
  assert.deepEqual(actorFiles.sort(), [
    "20261205200000_ortho_logbook_all_admins_auto_approve.sql",
    "20261207000000_ortho_logbook_auto_approve_audit_history.sql",
    "20261209000000_ortho_logbook_fix_admin_auto_approve_actor.sql",
  ]);
});
