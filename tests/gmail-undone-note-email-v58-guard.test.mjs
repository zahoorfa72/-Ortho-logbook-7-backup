import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildDoctorEmail, emailStatusLabel, undoneReminderPlan } from "../frontend/src/department/dept-logic.ts";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// User 2026-12-23: "Yes gmail already set in app with low stock alert" —
// undone operation note doctor email must use that same Gmail API path,
// not Brevo/Supabase secrets.
test("doctor email sends via the low-stock Gmail API path, no Brevo", () => {
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  assert.match(drive, /export async function sendGmailApiMessage/);
  assert.match(drive, /gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/send/);
  assert.match(drive, /getGoogleGmailAccessToken\(\)/); // same token as low-stock
  const lowStock = read("frontend/src/utils/low-stock-auto-report.ts");
  assert.match(lowStock, /getGoogleGmailAccessToken/);
  assert.match(lowStock, /gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/send/);
  const client = read("frontend/src/department/dept-email.ts");
  assert.match(client, /sendGmailApiMessage/);
  assert.doesNotMatch(client, /notify-doctor-email|BREVO|functions\.invoke/);
});

test("undone digest email: admin device sends, no popup on app open", () => {
  const client = read("frontend/src/department/dept-email.ts");
  // System reminder drains on admin device (clinic Gmail there), not doctor.
  assert.match(client, /systemReminder === true\s*\?\s*isAdmin/);
  // No Google connected -> jobs stay pending, chooser never launched.
  assert.match(client, /restoreGoogleAccountSilently/);
  assert.match(client, /hasGmailSendScopeGranted/);
  assert.match(client, /gmailConsentDeclinedRecently/);
  // Test email is the explicit grant-once tap and drains the queue after.
  assert.match(client, /sendTestDoctorEmail[\s\S]*processEmailQueue/);
});

test("undone plan + email content: day 2 email, multiple direct links", () => {
  assert.deepEqual(
    undoneReminderPlan({ agesDays: [3, 2], lastReminderDay: "", today: "2026-12-23" }),
    { dueInApp: true, dueEmail: true, overdueCount: 2 },
  );
  assert.equal(undoneReminderPlan({ agesDays: [1], lastReminderDay: "", today: "2026-12-23" }).dueEmail, false);
  const email = buildDoctorEmail({
    category: "operation_note", title: "2 operation note(s) undone",
    body: "A (MR 1) — operation note undone 3 day(s)\nB (MR 2) — operation note undone 2 day(s)",
    links: [
      { label: "A (MR 1) web", url: "https://orthopaedic-department-sasims.pages.dev/patient-file?id=a" },
      { label: "B (MR 2) web", url: "https://orthopaedic-department-sasims.pages.dev/patient-file?id=b" },
    ],
  });
  assert.match(email.text, /patient-file\?id=a/);
  assert.match(email.text, /patient-file\?id=b/);
  assert.equal(
    emailStatusLabel([{ status: "setup_needed" }]),
    "Email pending - connect clinic Google Gmail",
  );
  assert.equal(JSON.parse(read("frontend/app.json")).expo.version, "1.6.45");
});
