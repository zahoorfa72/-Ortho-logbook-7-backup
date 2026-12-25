import assert from "node:assert"; import fs from "node:fs";
const logic = await import("../frontend/src/department/dept-logic.ts");
const d = logic.normalizePendingNoteSettings({});
assert.strictEqual(d.mobileBarEnabled, true);
assert.strictEqual(d.mobileBarHour1, 13, "default 1pm");
assert.strictEqual(d.mobileBarHour2, 20, "default 8pm");
// PKT = UTC+5: 1pm PKT = 08:00Z, 8pm PKT = 15:00Z
assert.ok(logic.mobileBarSlotDue(d, new Date("2026-12-26T08:00:00Z")), "1pm PKT due");
assert.ok(logic.mobileBarSlotDue(d, new Date("2026-12-26T15:30:00Z")), "8pm PKT due");
assert.strictEqual(logic.mobileBarSlotDue(d, new Date("2026-12-26T07:59:00Z")), null, "12:59pm no");
assert.strictEqual(logic.mobileBarSlotDue(d, new Date("2026-12-26T16:00:00Z")), null, "9pm no (email hour, not bar)");
assert.strictEqual(logic.mobileBarSlotDue({ ...d, mobileBarEnabled: false }, new Date("2026-12-26T08:00:00Z")), null, "admin off");
const custom = logic.normalizePendingNoteSettings({ mobileBarHour1: 11, mobileBarHour2: 19, mobileBarCaption: "Hi {doctor}: {count} pending {patients}" });
assert.ok(logic.mobileBarSlotDue(custom, new Date("2026-12-26T06:00:00Z")), "admin 11am PKT");
assert.strictEqual(
  logic.renderMobileBarCaption(custom.mobileBarCaption, { doctor: "Rizwan", count: 2, patients: ["Ali (MR 1)", "Bibi (MR 2)"] }),
  "Hi Rizwan: 2 pending Ali (MR 1), Bibi (MR 2)");
assert.ok(logic.renderMobileBarCaption("{count} {patients}", { doctor: "X", count: 7, patients: ["a","b","c","d","e","f","g"] }).includes("+2 more"));
// next slot instant is in future and lands on PKT hour
const next = logic.nextPktHourInstant(13, new Date("2026-12-26T09:00:00Z")); // 2pm PKT
assert.strictEqual(next.toISOString(), "2026-12-27T08:00:00.000Z");
// wiring: native schedule, cancel at zero, manual dedupe, admin UI
const bar = fs.readFileSync(new URL("../frontend/src/utils/operation-note-bar.ts", import.meta.url), "utf8");
for (const s of ["expo-notifications", "cancelScheduledNotificationAsync", "opnote-bar-1", "opnote-bar-2",
  "needs-new-apk", "unseenManualMobileBarIds", "MOBILE_BAR_CHANNEL"]) assert.ok(bar.includes(s), s);
const store = fs.readFileSync(new URL("../frontend/src/department/dept-store.ts", import.meta.url), "utf8");
for (const s of ["sendManualMobileBarNotifications", "listManualMobileBarForUser", "mobile_bar_notification",
  "Only admin can send notification manually"]) assert.ok(store.includes(s), s);
const ui = fs.readFileSync(new URL("../frontend/app/(tabs)/department.tsx", import.meta.url), "utf8");
for (const s of ["Mobile notification bar setup (admin)", "Send notification now",
  "Caption for this send only", "Allow notification bar alerts", "All pending doctors",
  "Specific doctors"]) assert.ok(ui.includes(s), s);
const pop = fs.readFileSync(new URL("../frontend/src/components/pending-notes-popup.tsx", import.meta.url), "utf8");
for (const s of ["syncMobileBarAlerts", "listManualMobileBarForUser", "markManualMobileBarShown"]) assert.ok(pop.includes(s), s);
const app = JSON.parse(fs.readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));
assert.strictEqual(app.expo.version, "1.6.86");
assert.ok(app.expo.plugins.includes("expo-notifications"), "plugin for new APK");
assert.ok(app.expo.android.permissions.includes("android.permission.POST_NOTIFICATIONS"));
const pkg = JSON.parse(fs.readFileSync(new URL("../frontend/package.json", import.meta.url), "utf8"));
assert.ok(pkg.dependencies["expo-notifications"], "dependency");
console.log("mobile-bar-notifications-v92 guard pass");
