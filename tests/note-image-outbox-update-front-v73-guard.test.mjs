import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const drive = read("frontend/src/utils/storage/google-drive.ts");
const auto = read("frontend/src/utils/storage/drive-auto-backup.ts");
const dept = read("frontend/src/department/dept-store.ts");
const prompt = read("frontend/src/components/app-update-prompt.tsx");
const layout = read("frontend/src/full-layout.tsx");
const update = read("frontend/src/utils/app-update.ts");

// Note image upload is a persistent outbox, not only patient-file open/save.
assert.match(drive, /note_image_upload_pending_v1/, "persistent note-image pending queue");
assert.match(drive, /export function queueNoteImageUpload/, "queue on upload attempt");
assert.match(drive, /export function retryPendingNoteImageUploads/, "background retry sweep");
assert.match(dept, /listPatientIdsWithLocalNoteImages/, "discover already-stuck local note images");
assert.match(auto, /retryPendingNoteImageUploads/, "sweep runs with Drive backup engine");
assert.match(auto, /AppState|tokenRenewed/, "sweep retries on foreground/token renewal");

// Update notification front on open: prompt mounts immediately, first
// launch check bypasses throttle and runs ~1s, auto-downloads, ready
// modal front with Close app now (installs on reopen).
assert.doesNotMatch(layout, /deferredReady \? <DeferredAppUpdatePrompt/, "update prompt not deferred 12s");
assert.match(prompt, /1000/, "launch check about 1s");
assert.doesNotMatch(prompt, /8000/, "no 8s launch delay");
assert.match(update, /bypassThrottle/, "first launch check bypasses 60s throttle");
assert.match(prompt, /Close app now/, "ready front modal");
console.log("note-image-outbox-update-front-v73 guard: PASS");
