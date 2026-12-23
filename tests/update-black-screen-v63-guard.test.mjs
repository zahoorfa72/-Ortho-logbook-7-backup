// Guard: black/dark screen on every update (2026-12-23 19:07 screenshot:
// uniform dark screen, white status icons, no spinner, after update).
//
// Root cause: only the manual "Restart now" tap closed the update
// Modal before reloadAsync. The automatic restart (download -> restart,
// pending-on-launch restart, Settings manual check) reloaded with the
// Modal window still open -- decidePrompt forced phase "ready" from
// pendingReady even after the service set phase "idle" -- so the phone
// sat on the Modal's dark backdrop. reloadScreenOptions fade:true
// could also fade through black on the installed 1.6.5 runtime.
//
// Fix contract: a "restarting" phase hides the Modal on every path,
// the service waits for it to unmount before reloadAsync, and the
// reload screen is light with a spinner and no fade.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decidePrompt } from "../frontend/src/utils/app-update-logic.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path) => readFileSync(`${ROOT}${path}`, "utf8");
const SERVICE = read("frontend/src/utils/app-update.ts");
const PROMPT = read("frontend/src/components/app-update-prompt.tsx");
const APP_JSON = JSON.parse(read("frontend/app.json"));

test("restarting phase always hides the prompt Modal", () => {
  assert.equal(
    decidePrompt({
      phase: "restarting",
      availableUpdateId: "new-update",
      runningUpdateId: "old-update",
      now: Date.now(),
    }),
    "hide",
  );
});

test("prompt: restarting wins over pendingReady (the black-screen state)", () => {
  // Exact failing state: update downloaded/pending AND reload starting.
  // Old code forced phase "ready" here, keeping the Modal open.
  assert.match(PROMPT, /update\.phase === "restarting" \? "restarting"/);
  assert.match(PROMPT, /visible = update\.phase !== "restarting"/);
  assert.doesNotMatch(PROMPT, /setRestarting/);
});

test("service hides Modal and waits for unmount before every reload", () => {
  const restartFn = SERVICE.slice(SERVICE.indexOf("export async function restartForAppUpdate"));
  const hideAt = restartFn.indexOf('phase: "restarting"');
  const waitAt = restartFn.indexOf("setTimeout(resolve, 700)");
  const reloadAt = restartFn.indexOf("Updates.reloadAsync({");
  assert.ok(hideAt >= 0 && waitAt > hideAt && reloadAt > waitAt,
    "restarting state, then unmount wait, then reloadAsync");
  // Light reload screen, spinner, no fade through black.
  assert.match(restartFn, /backgroundColor: "#F9F8F6"/);
  assert.match(restartFn, /fade: false/);
  assert.doesNotMatch(restartFn, /fade: true/);
  assert.match(restartFn, /spinner: \{ enabled: true/);
});

test("version 1.6.50, runtime stays pinned 1.6.5", () => {
  assert.equal(APP_JSON.expo.version, "1.6.50");
  assert.equal(APP_JSON.expo.runtimeVersion, "1.6.5");
  assert.equal(APP_JSON.expo.android.versionCode, 78);
});
