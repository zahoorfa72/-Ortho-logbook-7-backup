import assert from "node:assert";
import fs from "node:fs";

// Notifications: popup refreshes every 20s; sync must not cancel +
// reschedule 28 alerts each time, and concurrent syncs must serialize.
const bar = fs.readFileSync("frontend/src/utils/operation-note-bar.ts", "utf8");
assert(bar.includes("syncChain"), "mobile-bar sync serialized (no cancel/schedule race)");
assert(bar.includes("lastSyncSignature"), "unchanged alert signature skips reschedule");
assert(bar.includes("getPermissionsAsync"), "permission checked before scheduling");

// Voice: optional probe, never the throwing requireNativeModule.
const voice = fs.readFileSync("frontend/src/components/VoiceNoteButton.tsx", "utf8");
assert(voice.includes('requireOptionalNativeModule("OrthoVoice")'), "voice optional probe");
assert(!voice.includes('requireNativeModule("OrthoVoice")'), "voice never throws on old APK");

// Google: auto-retry/renewal timers cancelled on sign-out + scope change.
const g = fs.readFileSync("frontend/src/utils/google-signin.ts", "utf8");
assert(g.includes("cancelGoogleTimers"), "google timers cancellable");
assert((g.match(/cancelGoogleTimers\(\)/g) || []).length >= 3, "cancel on signOut and scope change");
assert(g.includes("autoRetryTimer"), "auto-retry timer tracked for cancellation");

const app = JSON.parse(fs.readFileSync("frontend/app.json", "utf8")).expo;
assert.equal(app.version, "1.6.86");
console.log("v94 stability/google/notifications guard pass");
