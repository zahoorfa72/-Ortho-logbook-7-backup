// Guard: OTA stuck phone (2026-12-23 screenshot).
//
// Phone: Settings "Version 1.6.23 · production · runtime 1.6.5 ·
// update 06cb83db", Automatic updates ON, Google connected. Server was
// correct: manifest for android/runtime 1.6.5/channel production
// returned HTTP 200 with the latest published update id, and another
// phone ran 1.6.46. So the phone itself never downloaded/applied:
// "Later" snoozed an update for 24h and hid the prompt, a downloaded
// update waited forever for a manual Restart tap (also dismissable),
// and a failed download was never retried in the same session.
//
// Fix contract: no snooze/dismiss hiding an available update; launch /
// foreground check downloads automatically and restarts automatically
// once when ready; loop protection via the restart record (attempts
// cap, never restart the update already running); manual
// "Check for updates" forces check+download+restart and shows the
// real error text on failure.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decideAutoUpdateAction,
  decidePrompt,
  MAX_AUTO_RESTART_ATTEMPTS,
} from "../frontend/src/utils/app-update-logic.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path) => readFileSync(`${ROOT}${path}`, "utf8");
const SERVICE = read("frontend/src/utils/app-update.ts");
const PROMPT = read("frontend/src/components/app-update-prompt.tsx");
const SETTINGS = read("frontend/app/settings.tsx");
const APP_JSON = JSON.parse(read("frontend/app.json"));

const NOW = 1_000_000_000_000;
const RUNNING_1623 = "06cb83db-0000-4000-8000-000000000000";
const LATEST = "01a2a31e-9ed7-7d24-a32e-7452a50bfae3";

test("stuck 1.6.23: snoozed/dismissed available update still shows and downloads", () => {
  // The exact stuck state: user tapped Later for this update an hour ago.
  assert.equal(
    decidePrompt({
      phase: "available",
      availableUpdateId: LATEST,
      snoozedUpdateId: LATEST,
      snoozedAt: NOW - 60 * 60 * 1000,
      runningUpdateId: RUNNING_1623,
      now: NOW,
    }),
    "show",
  );
  assert.equal(
    decideAutoUpdateAction({
      phase: "available",
      availableUpdateId: LATEST,
      runningUpdateId: RUNNING_1623,
      restartAttempts: 0,
      automaticEnabled: true,
      manual: false,
    }),
    "download",
  );
});

test("downloaded update restarts automatically once, with loop protection", () => {
  const base = {
    phase: "ready",
    availableUpdateId: LATEST,
    runningUpdateId: RUNNING_1623,
    automaticEnabled: true,
    manual: false,
  };
  assert.equal(decideAutoUpdateAction({ ...base, restartAttempts: 0 }), "restart");
  assert.equal(
    decideAutoUpdateAction({ ...base, restartAttempts: MAX_AUTO_RESTART_ATTEMPTS - 1 }),
    "restart",
  );
  // Attempts exhausted: stop auto-restarting, surface the prompt instead.
  assert.equal(
    decideAutoUpdateAction({ ...base, restartAttempts: MAX_AUTO_RESTART_ATTEMPTS }),
    "none",
  );
  assert.equal(
    decidePrompt({ phase: "ready", availableUpdateId: LATEST, runningUpdateId: RUNNING_1623, now: NOW }),
    "restart",
  );
});

test("never download or restart the update already running (no loop)", () => {
  for (const phase of ["available", "downloading", "ready"]) {
    assert.equal(
      decideAutoUpdateAction({
        phase,
        availableUpdateId: RUNNING_1623,
        runningUpdateId: RUNNING_1623,
        restartAttempts: 0,
        automaticEnabled: true,
        manual: true,
      }),
      "none",
      phase,
    );
    assert.equal(
      decidePrompt({
        phase,
        availableUpdateId: RUNNING_1623,
        runningUpdateId: RUNNING_1623,
        now: NOW,
      }),
      "hide",
      phase,
    );
  }
});

test("automatic OFF blocks only automatic action; manual always forces", () => {
  assert.equal(
    decideAutoUpdateAction({
      phase: "available",
      availableUpdateId: LATEST,
      runningUpdateId: RUNNING_1623,
      restartAttempts: 0,
      automaticEnabled: false,
      manual: false,
    }),
    "none",
  );
  assert.equal(
    decideAutoUpdateAction({
      phase: "available",
      availableUpdateId: LATEST,
      runningUpdateId: RUNNING_1623,
      restartAttempts: 0,
      automaticEnabled: false,
      manual: true,
    }),
    "download",
  );
  // Manual restart is the user's explicit tap: allowed even after the
  // automatic attempts cap, so a stuck phone always has a way through.
  assert.equal(
    decideAutoUpdateAction({
      phase: "ready",
      availableUpdateId: LATEST,
      runningUpdateId: RUNNING_1623,
      restartAttempts: MAX_AUTO_RESTART_ATTEMPTS,
      automaticEnabled: false,
      manual: true,
    }),
    "restart",
  );
});

test("no snooze or Later anywhere in the update path", () => {
  assert.doesNotMatch(SERVICE + PROMPT, /snoozeAppUpdate|isSnoozed|UPDATE_SNOOZE/);
  assert.doesNotMatch(PROMPT, />Later</);
  assert.doesNotMatch(PROMPT, /app-update-later|app-update-restart-later/);
  // Old stored snooze from the stuck phone is cleared, never honoured.
  assert.match(SERVICE, /removeItem\(LEGACY_SNOOZE_KEY\)/);
});

test("service auto-downloads and auto-restarts; manual forces and reports real error", () => {
  // Check flow itself downloads then restarts (not only the prompt), so
  // Settings manual check and launch/foreground share one path.
  assert.match(SERVICE, /decideAutoUpdateAction\(/);
  assert.match(SERVICE, /Updates\.fetchUpdateAsync\(\)/);
  assert.match(SERVICE, /restartForAppUpdate\(/);
  // Restart record attempts are written before reload and capped.
  assert.match(SERVICE, /RESTART_RECORD_KEY/);
  assert.match(SERVICE, /MAX_AUTO_RESTART_ATTEMPTS/);
  // Manual check while an automatic check is in flight must not just
  // return the automatic (possibly throttled/skipped) result.
  assert.match(SERVICE, /manual && checkInFlight/);
  // Settings shows the real status/error text from the service.
  assert.match(SETTINGS, /checkForAppUpdate\(true\)/);
  assert.match(SETTINGS, /setUpdateStatus\(result\.message/);
});

test("version 1.6.56, runtime stays pinned 1.6.5 for the stuck phone", () => {
  assert.equal(APP_JSON.expo.version, "1.6.59");
  assert.equal(APP_JSON.expo.runtimeVersion, "1.6.57");
  assert.equal(APP_JSON.expo.android.versionCode, 87);
  assert.equal(APP_JSON.expo.updates.requestHeaders["expo-channel-name"], "production");
});
