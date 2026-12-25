import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  patientFileLinks, undoneAgeDays, undoneReminderPlan, buildDoctorEmail,
  normalizePrefs, normalizeEmailPrefs, operationNotePageDone,
} from "../frontend/src/department/dept-logic.ts";
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const dept = readFileSync("frontend/app/(tabs)/department.tsx", "utf8");
const index = readFileSync("frontend/app/(tabs)/index.tsx", "utf8");
const email = readFileSync("frontend/src/department/dept-email.ts", "utf8");

test("daily in-app, email 4x/week from day 2, once per day", () => {
  assert.deepEqual(undoneReminderPlan({ agesDays: [0, 1], today: "2026-12-22" }),
    { dueInApp: true, dueEmail: false, overdueCount: 0 });
  // 2026-12-22 is Tuesday: in-app yes, email no (Mon/Wed/Fri/Sun only).
  assert.deepEqual(undoneReminderPlan({ agesDays: [2, 5], today: "2026-12-22" }),
    { dueInApp: true, dueEmail: false, overdueCount: 2 });
  // 2026-12-23 is Wednesday: email due.
  assert.deepEqual(undoneReminderPlan({ agesDays: [2, 5], today: "2026-12-23" }),
    { dueInApp: true, dueEmail: true, overdueCount: 2 });
  assert.deepEqual(undoneReminderPlan({
    agesDays: [5], lastReminderDay: "2026-12-22", today: "2026-12-22" }),
    { dueInApp: false, dueEmail: false, overdueCount: 1 });
  assert.equal(undoneAgeDays("2026-12-20T00:00:00Z", new Date("2026-12-22T01:00:00Z")), 2);
  assert.equal(normalizePrefs(undefined).operation_note, true);
  assert.equal(normalizeEmailPrefs(undefined).operation_note, true);
});

test("multiple direct patient file links in email (web + app per patient)", () => {
  const a = patientFileLinks("pat 1");
  assert.match(a.web, /patient-file\?id=pat%201$/);
  assert.match(a.app, /^frontend:\/\/patient-file\?id=pat%201$/);
  const mail = buildDoctorEmail({
    category: "operation_note", title: "2 operation note(s) undone",
    body: "Undone", links: [
      { label: "Muskan (MR 1293) web", url: a.web },
      { label: "Muskan (MR 1293) app", url: a.app },
      { label: "Wahid (MR 1269) web", url: patientFileLinks("p2").web },
    ],
  });
  assert.match(mail.text, /Open patient file \(app if installed, otherwise web\):/);
  assert.match(mail.text, /Muskan \(MR 1293\) web: https:/);
  assert.match(mail.text, /Wahid \(MR 1269\) web: https:/);
});

test("admin bulk done counts done; digest deterministic; old clears", () => {
  assert.equal(operationNotePageDone({ payload: {
    operationNoteDone: true, adminBulkDone: true, imageUris: [] } }), true);
  assert.equal(operationNotePageDone({ payload: {
    operationNoteDone: true, imageUris: [] } }), false);
  assert.match(store, /deterministicId: `opnote-reminder-\$\{day\}`/);
  assert.match(store, /export function markAllOperationNotesDone/);
  assert.match(store, /export function clearOldNotifications/);
  assert.match(store, /reminderDay.*!== pktDayKey\(\)/);
  // v58: system digest email drains on admin device only (clinic Gmail there)
  assert.match(email, /systemReminder === true/);
  assert.match(email, /isAdmin/);
  assert.match(dept, /dept-opnote-sticky-selected/);
  assert.match(dept, /dept-alerts-clear-old/);
  assert.match(dept, /dept-opnote-link-/);
  assert.match(index, /ensureOperationNoteReminders\(deptUser\)/);
});
