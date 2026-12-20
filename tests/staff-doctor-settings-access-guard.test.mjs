// Staff/doctor Settings access (user 2026-12-20): settings gear was
// admin-only and the admin PIN gated everyone, so staff/doctor had no
// Settings, no appearance mode select, no auto-update option and no way
// to connect their Google account.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("settings gear shows for every role, PIN only for admin (Logbook header)", () => {
  const s = read("frontend/app/(tabs)/index.tsx");
  const gear = s.indexOf('testID="settings-button"');
  assert.ok(gear > 0);
  // The gear itself is not wrapped in an admin-only gate.
  assert.doesNotMatch(s.slice(Math.max(0, gear - 300), gear), /user\?\.role === "admin" && \(/);
  assert.match(s, /accessibilityLabel="Settings"/);
  // PIN prompt only when the opener is admin; others go straight in.
  assert.match(s, /if \(user\?\.role === "admin" && \(await hasAdminPin\(\)\)\) setPinPromptFor\("settings"\);\s*\n\s*else router\.push\("\/settings"\);/);
  // Admin-only header options stay admin-only.
  assert.match(s, /user\?\.role === "admin" && \(\s*\n\s*<Pressable testID="patient-select-mode"/);
  assert.match(s, /testID="export-pdf-button"/);
});

test("Department dashboard has a Settings entry for all roles, PIN only for admin", () => {
  const s = read("frontend/app/(tabs)/department.tsx");
  assert.match(s, /testID="dept-settings-button"/);
  assert.match(s, /Appearance, app updates, connect Google account/);
  assert.match(s, /if \(user\?\.role === "admin" && \(await hasAdminPin\(\)\)\) setSettingsPinOpen\(true\);\s*\n\s*else router\.push\("\/settings" as any\);/);
  assert.match(s, /<PinPromptModal[\s\S]*?visible=\{settingsPinOpen\}/);
  // Theme selector stays beside it, same preference as Settings.
  assert.match(s, /testID="theme-selector"/);
  assert.match(s, /setThemePreference\(option\.id\)/);
});

test("non-admin Settings is scrollable with appearance, updates, Google, report — no admin rows", () => {
  const s = read("frontend/app/settings.tsx");
  const start = s.indexOf('if (user?.role !== "admin")');
  const end = s.indexOf("// One Sync & Backup entry only");
  assert.ok(start > 0 && end > start);
  const view = s.slice(start, end);
  assert.match(view, /<ScrollView/);
  for (const part of ["{appearanceCard}", "{automaticUpdatesRow}", "{updateRow}", "{googleRow}", "{reportRow}"]) {
    assert.ok(view.includes(part), part);
  }
  assert.match(view, /administrator-only/);
  for (const adminId of ["settings-branding", "settings-users", "settings-trash", "settings-sync", "settings-pin", "settings-lab-test-ranges", "settings-low-stock-reports"]) {
    assert.ok(!view.includes(adminId), adminId);
  }
  // Rows themselves: labels + destinations.
  assert.match(s, /testID="settings-appearance"/);
  assert.match(s, /THEME_PREFERENCES\.map/);
  assert.match(s, />Automatic updates</);
  assert.match(s, /testID="settings-automatic-updates"/);
  assert.match(s, /Check for updates/);
  assert.match(s, /currentVersionLabel\(\)/);
  assert.match(s, />Connect Google account</);
  assert.match(s, /same clinic Google account the administrator uses · one-time per phone/);
  assert.match(s, /Connected: \$\{googleEmail\}/);
  assert.match(s, /router\.push\("\/google-drive" as any\)/);
  assert.match(s, /router\.push\("\/report-problem" as any\)/);
  // Admin view gets the same automatic-updates switch + Google row.
  const admin = s.slice(end);
  assert.ok(admin.includes("{automaticUpdatesRow}"));
  assert.ok(admin.includes("{googleRow}"));
  assert.ok(admin.includes("{updateRow}"));
});

test("automatic updates preference: default ON, OFF skips auto check, manual bypasses", () => {
  const logic = read("frontend/src/utils/app-update-logic.ts");
  const js = logic
    .replace(/export type AppUpdatePhase =[\s\S]*?;\n/, "")
    .replace(/export type UpdatePromptDecision =[^;]*;\n/, "")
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
    .replace(/export /g, "");
  const { automaticUpdatesEnabled, shouldRunAutomaticUpdateCheck } = new Function(
    `${js}; return { automaticUpdatesEnabled, shouldRunAutomaticUpdateCheck };`,
  )();
  assert.equal(automaticUpdatesEnabled(null), true);
  assert.equal(automaticUpdatesEnabled("true"), true);
  assert.equal(automaticUpdatesEnabled("false"), false);
  const now = 1_000_000_000_000;
  assert.equal(shouldRunAutomaticUpdateCheck(false, null, now), false);
  assert.equal(shouldRunAutomaticUpdateCheck(true, null, now), true);
  assert.equal(shouldRunAutomaticUpdateCheck(true, now - 60_000, now), false);

  const svc = read("frontend/src/utils/app-update.ts");
  assert.match(svc, /ortho_automatic_updates_enabled_v1/);
  assert.match(svc, /if \(!manual && !\(await getAutomaticUpdatesEnabled\(\)\)\) return state;/);
  assert.match(svc, /export async function setAutomaticUpdatesEnabled/);
  // Settings switch persists through the service; manual check stays manual.
  const settings = read("frontend/app/settings.tsx");
  assert.match(settings, /void setAutomaticUpdatesEnabled\(value\)/);
  assert.match(settings, /checkForAppUpdate\(true\)/);
  assert.match(settings, /native changes still need a new APK/);
});

test("Google Drive screen has no admin gate and Connect shows for staff/doctor", () => {
  const s = read("frontend/app/google-drive.tsx");
  assert.doesNotMatch(s, /role === "admin"|role !== "admin"|Administrator only/);
  assert.match(s, /Connect Google account/);
  assert.match(s, /connectGoogleAccount\(\)/);
});

test("appearance Auto never sends null, version 1.6.4/33", () => {
  const t = read("frontend/src/theme.tsx");
  assert.match(t, /scheme \?\? "unspecified"/);
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.4");
  assert.equal(app.android.versionCode, 33);
});
