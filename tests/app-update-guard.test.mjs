// Guards for in-app OTA (only-changes) updates.
//
// User requirement (2026-12-16): no own website; when the admin updates
// the app, users are automatically notified inside the app and download
// only the changes, not a whole new app version. Implementation uses
// expo-updates + EAS Update (Expo hosts the update; no website needed).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path) => readFileSync(`${ROOT}${path}`, "utf8");
const LOGIC = read("frontend/src/utils/app-update-logic.ts");
const SERVICE = read("frontend/src/utils/app-update.ts");
const PROMPT = read("frontend/src/components/app-update-prompt.tsx");
const LAYOUT = read("frontend/app/_layout.tsx");
const SETTINGS = read("frontend/app/settings.tsx");
const APP_JSON = JSON.parse(read("frontend/app.json"));
const EAS_JSON = JSON.parse(read("frontend/eas.json"));
const PACKAGE_JSON = JSON.parse(read("frontend/package.json"));

// Evaluate the pure logic functions from source (strip TS annotations).
function loadLogic() {
  const js = LOGIC
    .replace(/export type AppUpdatePhase =[\s\S]*?;\n/, "")
    .replace(/export type UpdatePromptDecision =[^;]*;\n/, "")
    .replace(/export type AutoUpdateAction =[^;]*;\n/, "")
    .replace(/export type AppUpdateErrorKind =[\s\S]*?;\n/, "")
    .replace(/export type AppUpdateErrorInput = \{[\s\S]*?\};\n/, "")
    .replace(/export type AppUpdateErrorClassification = \{[^}]*\};\n/, "")
    .replace(/: AppUpdateErrorInput/g, "")
    .replace(/: AppUpdateErrorClassification/g, "")
    .replace(/: string \| null \| undefined/g, "")
    .replace(/: number \| null \| undefined/g, "")
    .replace(/: number \| null/g, "")
    .replace(/: number/g, "")
    .replace(/: boolean/g, "")
    .replace(/input: \{[\s\S]*?\}/g, "input")
    .replace(/: UpdatePromptDecision/g, "")
    .replace(/: AutoUpdateAction/g, "")
    .replace(/export /g, "");
  return new Function(
    `${js}; return { shouldAutoCheck, decidePrompt, decideAutoUpdateAction, progressPercent, MAX_AUTO_RESTART_ATTEMPTS };`,
  )();
}

test("no snooze: an old Later can never hide an available update", () => {
  const { decidePrompt, decideAutoUpdateAction } = loadLogic();
  const now = 1_000_000_000_000;
  // Stuck 1.6.23 phone: snoozed an hour ago, still shows + downloads.
  assert.equal(
    decidePrompt({ phase: "available", availableUpdateId: "u1", snoozedUpdateId: "u1", snoozedAt: now - 3600_000, now }),
    "show",
  );
  assert.equal(
    decideAutoUpdateAction({ phase: "available", availableUpdateId: "u1", runningUpdateId: "u0", restartAttempts: 0, automaticEnabled: true, manual: false }),
    "download",
  );
});

test("automatic checks are throttled, first check always runs", () => {
  const { shouldAutoCheck } = loadLogic();
  const now = 1_000_000_000_000;
  assert.equal(shouldAutoCheck(null, now), true);
  assert.equal(shouldAutoCheck(now - 30_000, now), false);
  assert.equal(shouldAutoCheck(now - 61_000, now), true);
  assert.equal(shouldAutoCheck(now - 7 * 60 * 60 * 1000, now), true);
});

test("prompt decision: available shows, downloaded restarts", () => {
  const { decidePrompt } = loadLogic();
  const now = 1_000_000_000_000;
  assert.equal(decidePrompt({ phase: "available", availableUpdateId: "u1", now }), "show");
  assert.equal(
    decidePrompt({
      phase: "available",
      availableUpdateId: "u1",
      snoozedUpdateId: "u1",
      snoozedAt: now - 1000,
      now,
    }),
    "show",
  );
  assert.equal(decidePrompt({ phase: "ready", now }), "restart");
  assert.equal(decidePrompt({ phase: "idle", now }), "hide");
  assert.equal(decidePrompt({ phase: "downloading", availableUpdateId: "u1", now }), "show");
});

test("download progress percent is clamped", () => {
  const { progressPercent } = loadLogic();
  assert.equal(progressPercent(0.456), 46);
  assert.equal(progressPercent(2), 100);
  assert.equal(progressPercent(undefined), null);
});

test("expo-updates installed and configured for manual in-app checks", () => {
  assert.match(PACKAGE_JSON.dependencies["expo-updates"], /^~57\./);
  assert.equal(APP_JSON.expo.updates.checkAutomatically, "ON_LOAD");
  assert.equal(APP_JSON.expo.updates.fallbackToCacheTimeout, 0);
  // Runtime pinned to the installed 1.6.5 APK (2026-12-21): the appVersion
  // policy made every version bump unreachable by older APKs, so Check for
  // updates on 1.6.5 phones could never receive 1.6.6+ JS. Bump this string
  // only together with a native change and a new APK on every phone.
  assert.equal(APP_JSON.expo.runtimeVersion, "1.6.5");
  assert.equal(APP_JSON.expo.updates.requestHeaders["expo-channel-name"], "production");
  assert.ok(APP_JSON.expo.plugins.includes("expo-updates"));
  assert.equal(EAS_JSON.build.production.channel, "production");
  assert.equal(EAS_JSON.build.preview.channel, "preview");
  // Admin linked the real EAS project (2026-12-16): Ortho on
  // @department-of-orthopaedic-1. Project ID is public config, not a secret.
  assert.equal(APP_JSON.expo.owner, "department-of-orthopaedic-1");
  assert.equal(APP_JSON.expo.slug, "ortho");
  assert.equal(APP_JSON.expo.extra?.eas?.projectId, "2b8346dd-e11a-4d00-8d00-e545158f7951");
  assert.equal(APP_JSON.expo.updates.url, "https://u.expo.dev/2b8346dd-e11a-4d00-8d00-e545158f7951");
});

test("in-app notification, only-changes download and restart are wired", () => {
  assert.match(LAYOUT, /<AppUpdatePrompt \/>/);
  assert.match(PROMPT, /New update available/);
  assert.match(PROMPT, /checkForAppUpdate\(false\)/);
  assert.match(SERVICE, /Updates\.checkForUpdateAsync\(\)/);
  assert.match(SERVICE, /Updates\.fetchUpdateAsync\(\)/);
  assert.match(SERVICE, /Updates\.reloadAsync\(\{/);
  assert.match(SETTINGS, /settings-check-for-updates/);
  assert.match(SETTINGS, /Check for updates/);
  // No patient data / Supabase / auth involvement in the update path.
  assert.doesNotMatch(SERVICE + PROMPT, /from ".*supabase|patient-form|db\/database/i);
});
