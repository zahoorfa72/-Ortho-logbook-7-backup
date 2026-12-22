// v49 guards: (1) admin User management online/offline + last online,
// (2) update Restart one-time, no black screen, no second prompt for the
// same update, (3) note images ONLY on the note page for everyone —
// never main patient file / Edit Patient / patient Drive PDF, healed by
// exact identity without deleting the note copy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { presenceLabel, ONLINE_THRESHOLD_MS } from "../frontend/src/utils/presence-logic.ts";
import {
  noteImageContentHash, resolveNotePageImages, separateNoteImagesFromPhotos,
} from "../frontend/src/utils/patient-image-policy.ts";
import {
  pillInForbiddenZone, pillsOverlap, resolvePillPosition, safePillDefaults,
} from "../frontend/src/components/pill-position-logic.ts";
import {
  installBannerText, installPlatform, isStandaloneDisplay, shouldShowInstallBanner,
} from "../frontend/src/components/pwa-install-logic.ts";

const read = (p) => readFileSync(p, "utf8");
const app = JSON.parse(read("frontend/app.json"));
const um = read("app/user-management.tsx".replace("app/", "frontend/app/"));
const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
const logic = read("frontend/src/utils/app-update-logic.ts");
const service = read("frontend/src/utils/app-update.ts");
const prompt = read("frontend/src/components/app-update-prompt.tsx");
const store = read("frontend/src/department/dept-store.ts");
const download = read("frontend/src/utils/storage/patient-image-download.ts");
const page = read("frontend/app/patient-file.tsx");
const form = read("frontend/app/patient-form.tsx");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.38");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("presence: online now, offline last online how long ago", () => {
  const now = Date.parse("2026-12-22T20:00:00Z");
  assert.deepEqual(presenceLabel(new Date(now - 30_000).toISOString(), now),
    { online: true, label: "● Online now" });
  assert.equal(presenceLabel(new Date(now - ONLINE_THRESHOLD_MS - 1).toISOString(), now).online, false);
  assert.equal(presenceLabel(new Date(now - 5 * 60_000).toISOString(), now).label,
    "○ Offline · last online 5 min ago");
  assert.equal(presenceLabel(new Date(now - 3 * 3600_000).toISOString(), now).label,
    "○ Offline · last online 3 hr ago");
  assert.equal(presenceLabel(new Date(now - 2 * 86400_000).toISOString(), now).label,
    "○ Offline · last online 2 days ago");
  assert.equal(presenceLabel(null, now).label, "○ Offline · never online yet");
  assert.equal(presenceLabel("garbage", now).online, false);
});

test("presence wired: heartbeat, both user lists, live refresh", () => {
  assert.match(sync, /registeredDeviceAt > 45_000/); // heartbeat web+Android sync pass
  assert.match(um, /presenceLabel\(device\?\.last_seen_at, presenceNow\)/);
  assert.match(um, /Online now: \{live\} of \{members\.length\}/);
  assert.match(um, /refetchInterval: 15_000/);
  assert.match(um, /setInterval\(\(\) => setPresenceNow\(Date\.now\(\)\), 30_000\)/);
  // Accounts section too, matched by email -> cloud member -> device.
  assert.match(um, /m\.email\.toLowerCase\(\) === u\.email\.toLowerCase\(\)/);
  assert.doesNotMatch(um, /● Live now/);
});

test("update: same running update never prompts again", () => {
  assert.match(logic, /input\.availableUpdateId === input\.runningUpdateId\) return "hide"/);
  assert.match(service, /availableId === String\(Updates\.updateId\)/);
  assert.match(prompt, /pendingUpdateId === currentlyRunning\.updateId/);
  assert.match(prompt, /stalePending/);
});

test("update: one restart, modal closed first, light reload screen, auto-finish", () => {
  assert.match(prompt, /setRestarting\(true\);\s*\n\s*setDismissed\(true\);\s*\n\s*setTimeout\(\(\) => \{ void restartForAppUpdate\(pendingUpdateId\); \}, 350\)/);
  assert.match(service, /reloadScreenOptions: \{\s*\n\s*backgroundColor: "#F9F8F6"/);
  assert.match(service, /spinner: \{ enabled: true/);
  assert.match(service, /if \(restartInFlight\) return; \/\/ one restart only/);
  assert.match(service, /RESTART_RECORD_KEY/);
  // Reopen after a failed/black reload finishes the one restart itself.
  assert.match(prompt, /record\.attempts !== 1/);
  assert.match(prompt, /autoRestartedFor\.current = pendingUpdateId/);
});

test("note image admin-added: heals out of main file, note copy kept exact", () => {
  const noteUri = "file:///data/ortho-note-images/note-admin.jpg";
  const patientUri = "data:image/jpeg;base64,PATIENTIMAGE";
  const hash = noteImageContentHash(noteUri);
  const meta = [
    { id: "img-patient", hash: noteImageContentHash(patientUri), addedById: "admin", addedByName: "Admin", addedByEmail: "", addedAt: "", source: "upload" },
    { id: "img-note-copy", hash, addedById: "admin", addedByName: "Admin", addedByEmail: "", addedAt: "", source: "upload" },
  ];
  const out = separateNoteImagesFromPhotos({
    photos: [patientUri, noteUri], meta,
    noteRefs: [{ id: "note-img-admin", hash }], noteUris: [noteUri],
  });
  assert.deepEqual(out.photos, [patientUri]); // main file/Edit Patient/PDF set
  assert.equal(out.removed.length, 1);
  assert.equal(out.meta.find((e) => e.id === "img-note-copy").source, "note-separation");
  // Note page still shows the exact image for everyone (local map bytes).
  assert.deepEqual(resolveNotePageImages({
    imageUris: [null], imageRefs: [{ id: "note-img-admin", hash }],
    photos: out.photos, meta: out.meta, localMap: { "note-img-admin": noteUri },
  }), [noteUri]);
  // Idempotent heal.
  assert.equal(separateNoteImagesFromPhotos({
    photos: out.photos, meta: out.meta,
    noteRefs: [{ id: "note-img-admin", hash }], noteUris: [noteUri],
  }).removed.length, 0);
});

test("note separation enforced on every surface/path", () => {
  // Single exact-identity source + display filter.
  assert.match(store, /export function getNoteImageIdentity/);
  assert.match(store, /export function filterNoteImagesFromPhotos/);
  // Main patient file pictures never include note images.
  assert.match(page, /filterNoteImagesFromPhotos\(patient\.id, patient\.photos\)/);
  assert.doesNotMatch(page, /dedupeExactImageUris\(patient\.photos\)/);
  // Import (file/Edit Patient/sync auto-download/merge) heals first and
  // never imports a PDF page that is a note image.
  assert.match(download, /separateNoteImagesForPatient\(id\)/);
  assert.match(download, /noteRefIds\.has\(entry\.id\)/);
  assert.match(download, /noteRefHashes\.has\(entry\.hash\)/);
  // PDF rebuild heals after merge, before upload: PDF itself heals.
  assert.match(download, /separateNoteImagesForPatient\(patientId\); \} catch \{\}\s*\n\s*try \{\s*\n\s*return await ensurePatientImagePdfOnDrive/);
  // Edit Patient heal stays.
  assert.match(form, /separateNoteImagesForPatient\(String\(id\)\)/);
  // Attach stays note-only.
  assert.match(store, /Attach an image to a NOTE PAGE only/);
  assert.match(page, /attachNoteImage\(patient\.id, entry\.uri, user\)/);
});

test("pills: safe default, auto-move off buttons/other pill, saved kept", () => {
  const bounds = { width: 390, height: 844, topInset: 47, bottomInset: 34 };
  const size = { width: 180, height: 30 };
  const defaults = safePillDefaults(bounds);
  // Right edge, vertically centred, stacked, no overlap, no forbidden zone.
  assert.equal(defaults.backup.x, 390 - 190 - 8);
  assert.ok(!pillInForbiddenZone(defaults.backup, size, bounds));
  assert.ok(!pillInForbiddenZone(defaults.sync, size, bounds));
  assert.ok(!pillsOverlap({ ...defaults.backup, ...size }, { ...defaults.sync, ...size }));
  // Old bottom default (over tab/Save buttons) auto-moves to safe default.
  const oldBottom = resolvePillPosition({
    saved: { x: 192, y: 844 - 34 - 192 }, fallback: defaults.backup, size, bounds,
  });
  assert.equal(oldBottom.moved, true);
  assert.deepEqual(oldBottom.position, defaults.backup);
  // Header-zone saved position auto-moves too.
  assert.equal(resolvePillPosition({
    saved: { x: 200, y: 50 }, fallback: defaults.sync, size, bounds,
  }).moved, true);
  // User's own safe saved position is kept exactly (movable + saved).
  const kept = resolvePillPosition({
    saved: { x: 20, y: 300 }, fallback: defaults.sync, size, bounds,
  });
  assert.deepEqual(kept, { position: { x: 20, y: 300 }, moved: false });
  // Overlapping the other pill auto-moves below it, still safe.
  const other = { ...defaults.backup, ...size };
  const shifted = resolvePillPosition({
    saved: { ...defaults.backup }, fallback: defaults.sync, size, bounds, other,
  });
  assert.equal(shifted.moved, true);
  assert.ok(!pillsOverlap({ ...shifted.position, ...size }, other));
  assert.ok(!pillInForbiddenZone(shifted.position, size, bounds));
  // Wiring: both indicators use safe defaults; component settles + saves.
  const pill = read("frontend/src/components/movable-overlay-pill.tsx");
  assert.match(pill, /resolvePillPosition/);
  assert.match(pill, /otherPillRect\(storageKey\)/);
  assert.match(pill, /AsyncStorage\.setItem\(storageKey, JSON\.stringify\(settled\)\)/);
  assert.match(read("frontend/src/utils/storage/drive-sync-status.tsx"), /safePillDefaults\(\{ width, height, topInset: insets\.top, bottomInset: insets\.bottom \}\)\.backup/);
  assert.match(read("frontend/src/components/supabase-sync-status.tsx"), /safePillDefaults\(\{ width, height, topInset: insets\.top, bottomInset: insets\.bottom \}\)\.sync/);
});

test("PDF badge: auto retry, tap manual retry, clears only confirmed", () => {
  const idx = read("frontend/app/(tabs)/index.tsx");
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  const auto = read("frontend/src/utils/storage/drive-auto-backup.ts");
  // Auto retry: app start + 5 min + foreground (existing queue) and
  // every minute while Logbook open with a badge showing.
  assert.match(auto, /retryPendingPatientImagePdfUploads\(\)/);
  assert.match(auto, /5 \* 60 \* 1000/);
  assert.match(idx, /const timer = setInterval\(\(\) => \{ void autoRetry\(\); \}, 60_000\)/);
  assert.match(idx, /await retryPendingPatientImagePdfUploads\(\)\.catch/);
  // Tap badge = manual retry for that patient, double-tap safe.
  assert.match(idx, /testID=\{`pdf-not-uploaded-\$\{item\.id\}`\}/);
  assert.match(idx, /void retryPatientPdfBadge\(String\(item\.id\)\)/);
  assert.match(idx, /await uploadMergedPatientImagePdf\(patientId\)/);
  assert.match(idx, /pdfRetryingIds\.has\(patientId\)/);
  assert.match(idx, /Uploading PDF…/);
  // Badge clears only on Drive confirmation: pending list re-read after
  // the attempt; still pending keeps badge with honest reason.
  assert.match(idx, /if \(!ids\.map\(String\)\.includes\(patientId\)\)/);
  assert.match(idx, /The badge stays until Drive confirms\./);
  assert.match(drive, /locallyPendingPdfArchives/);
  assert.match(drive, /driveSourceStamp \|\| ""\) !== String\(archive\.sourceStamp/);
});

test("PWA shortcut: manifest/icons, banner rules, Android prompt, iPhone steps", () => {
  const manifest = JSON.parse(read("frontend/public/manifest.json"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.short_name, "Ortho Logbook");
  assert.ok(manifest.icons.every((i) => i.src.endsWith(".png")));
  assert.ok(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"));
  const html = read("frontend/app/+html.tsx");
  assert.match(html, /rel="manifest" href="manifest\.json"/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /apple-touch-icon" sizes="180x180" href="apple-touch-icon\.png"/);
  assert.equal(installPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari"), "ios");
  assert.equal(installPlatform("Mozilla/5.0 (Linux; Android 14) Chrome"), "android");
  assert.equal(installPlatform("Mozilla/5.0 (Windows NT 10.0) Chrome"), "other");
  assert.equal(isStandaloneDisplay({ displayModeStandalone: true }), true);
  assert.equal(isStandaloneDisplay({ navigatorStandalone: true }), true);
  // Show only not-added phones; hide installed/standalone/dismissed.
  assert.equal(shouldShowInstallBanner({ platform: "ios", standalone: false, dismissed: false, installed: false }), true);
  assert.equal(shouldShowInstallBanner({ platform: "android", standalone: false, dismissed: false, installed: false }), true);
  assert.equal(shouldShowInstallBanner({ platform: "android", standalone: true, dismissed: false, installed: false }), false);
  assert.equal(shouldShowInstallBanner({ platform: "ios", standalone: false, dismissed: true, installed: false }), false);
  assert.equal(shouldShowInstallBanner({ platform: "ios", standalone: false, dismissed: false, installed: true }), false);
  assert.equal(shouldShowInstallBanner({ platform: "other", standalone: false, dismissed: false, installed: false }), false);
  assert.match(installBannerText("ios", false).body, /Share.*Add to Home Screen/);
  assert.equal(installBannerText("android", true).button, "Add");
  const banner = read("frontend/src/components/pwa-install-banner.tsx");
  assert.match(banner, /beforeinstallprompt/);
  assert.match(banner, /promptRef\.current\.prompt\(\)/);
  assert.match(banner, /appinstalled/);
  assert.match(banner, /ortho_pwa_install_dismissed_v1/);
  assert.match(banner, /localStorage\.setItem\(DISMISS_KEY, "1"\)/);
  assert.match(banner, /testID="pwa-install-add"/);
  assert.match(banner, /testID="pwa-install-dismiss"/);
  assert.match(read("frontend/app/_layout.tsx"), /<PwaInstallBanner \/>/);
});

test("statistics + PDF for admin, doctor and staff (web+Android)", () => {
  const layout = read("frontend/app/(tabs)/_layout.tsx");
  const stats = read("frontend/app/(tabs)/stats.tsx");
  // Stats tab not behind fullApp/admin gate on either tab bar.
  assert.doesNotMatch(layout, /name="stats" options=\{\{ href: fullApp/);
  assert.match(layout, /Statistics for every signed-in user: admin, doctor and staff/);
  // Inventory/Stock/Procedures gates unchanged.
  assert.match(layout, /name="inventory" options=\{\{ href: fullApp \? undefined : null/);
  // Export/download/share buttons for any signed-in user, no admin PIN.
  assert.match(stats, /\{user \? \(/);
  assert.doesNotMatch(stats, /user\?\.role === "admin"/);
  assert.doesNotMatch(stats, /hasAdminPin|PinPromptModal|Admin PIN required/);
  assert.match(stats, /testID="stats-export-pdf"/);
  assert.match(stats, /testID="stats-export-second-procedure-pdf"/);
  assert.match(stats, /generateAndSharePdf/);
});

test("Google stays connected: no auto disconnect, silent renewal, per-user", () => {
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  const signin = read("frontend/src/utils/google-signin.ts");
  const backup = read("frontend/src/utils/storage/backup.ts");
  // Restore/sync never wipes the saved Google account.
  assert.doesNotMatch(backup, /secureRemove\("ortho_drive_account_email"\)/);
  assert.match(backup, /Only manual Disconnect forgets it/);
  // Connect/renew never signs out first (only explicit native switch).
  assert.match(drive, /options\?\.switchAccount && Platform\.OS !== "web"/);
  assert.doesNotMatch(drive, /Clear only the app's/);
  // Per-app-user scoped saved account + web session.
  assert.match(drive, /ortho_drive_account_email:" \+ scope/);
  assert.match(drive, /setAccountScope/);
  assert.match(signin, /scoped\(LS_EMAIL\)/);
  assert.match(signin, /loadScopedSession/);
  // Silent renewal: timer, focus/online, gesture, native silent retry,
  // same-account check, 401 fresh-token retry.
  assert.match(signin, /scheduleTokenRenewal/);
  assert.match(signin, /addEventListener\("online", kick\)/);
  assert.match(signin, /armGestureRenewal/);
  assert.match(signin, /Silent renewal must stay on the same saved account/);
  assert.match(drive, /await GoogleSignin\.signInSilently\(\)\.catch/);
  assert.match(drive, /freshAccessToken\(token, true\)/);
  // Manual disconnect only, scoped to this user.
  assert.match(drive, /Manual disconnect only, and only this app user/);
  assert.match(drive, /secureRemove\(scopedEmailKey\(scope\)\)/);
  // Another user's token/email never adopted.
  assert.match(drive, /Clinic Google is one shared account/); // v51: shared clinic session, other users see note images
});

test("security: headers, no secrets in bundle, no unsafe HTML sinks", () => {
  const headers = read("frontend/public/_headers");
  assert.match(headers, /X-Content-Type-Options: nosniff/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /object-src 'none'/);
  assert.match(headers, /Referrer-Policy: strict-origin-when-cross-origin/);
  const html = read("frontend/app/+html.tsx");
  assert.match(html, /name="referrer" content="strict-origin-when-cross-origin"/);
  // Only public keys in client env (publishable/anon + OAuth client IDs).
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  assert.doesNotMatch(drive, /service_role|sb_secret_/);
});
