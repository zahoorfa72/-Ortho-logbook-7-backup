import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyEmailAttempt, buildDoctorEmail, emailIdempotencyKey,
  emailJobsForNotification, emailStatusLabel, normalizeEmailPrefs,
  resolveDoctorRecipient,
} from "../frontend/src/department/dept-logic.ts";

const users = [
  { name: "Zahoor", email: "zahoor@example.com", role: "admin" },
  { name: "Ab Rehman", email: "ab.rehman@example.com", role: "doctor" },
  { name: "Other Doctor", email: "other@example.com", role: "doctor" },
  { name: "Staff Nurse", email: "nurse@example.com", role: "staff" },
];

// Screenshot example: "Dr ab rehman" resolves, email job only for him.
const recipient = resolveDoctorRecipient({ doctorName: "Dr ab rehman", doctorEmail: "" }, users);
assert.equal(recipient.email, "ab.rehman@example.com");
const jobs = emailJobsForNotification({
  notificationId: "notif-1", category: "review",
  audience: { type: "user", email: recipient.email, name: recipient.name },
  senderEmail: "zahoor@example.com", users, emailPrefsByEmail: {},
});
assert.equal(jobs.length, 1);
assert.equal(jobs[0].email, "ab.rehman@example.com");
assert.equal(jobs[0].status, "pending");
assert.equal(jobs[0].idempotencyKey, emailIdempotencyKey("notif-1", "ab.rehman@example.com"));

// Toggle off = in-app only, no email job.
assert.equal(emailJobsForNotification({
  notificationId: "notif-2", category: "review",
  audience: { type: "user", email: "ab.rehman@example.com" },
  senderEmail: "zahoor@example.com", users,
  emailPrefsByEmail: { "ab.rehman@example.com": { visit: false, review: false, admission: false, discharge: false } },
}).length, 0);

// Defaults: review email on, bulk categories off until opted in.
assert.deepEqual(normalizeEmailPrefs(undefined), { visit: false, review: true, admission: false, discharge: false, operation_note: true });
assert.equal(emailJobsForNotification({
  notificationId: "n3", category: "admission", audience: { type: "all_doctors" },
  senderEmail: "zahoor@example.com", users, emailPrefsByEmail: {},
}).length, 0);
const optedIn = emailJobsForNotification({
  notificationId: "n4", category: "admission", audience: { type: "all_doctors" },
  senderEmail: "zahoor@example.com", users,
  emailPrefsByEmail: { "ab.rehman@example.com": { visit: false, review: true, admission: true, discharge: false } },
});
assert.deepEqual(optedIn.map((j) => j.email), ["ab.rehman@example.com"]); // sender + staff excluded

// Status transitions; sent is final; retry keeps same idempotency key.
let job = jobs[0];
job = applyEmailAttempt(job, { ok: false, setupNeeded: true, error: "setup" });
assert.equal(job.status, "setup_needed");
assert.equal(emailStatusLabel([job]), "Email failed - check setup");
job = applyEmailAttempt(job, { ok: true, at: "2026-12-16T05:00:00Z" });
assert.equal(job.status, "sent");
assert.equal(job.attempts, 2);
assert.equal(job.idempotencyKey, jobs[0].idempotencyKey);
assert.equal(applyEmailAttempt(job, { ok: false }).status, "sent");
assert.equal(emailStatusLabel([job]), "Email sent");
assert.equal(emailStatusLabel(jobs), "Email pending");
assert.equal(emailStatusLabel([]), "In-app alert only (email off for this doctor)");

// Email content: patient/MR/ward/diagnosis/review/requester, NO images.
const email = buildDoctorEmail({
  category: "review", title: "Cardiac review requested",
  body: "Zahoor requested Cardiac review for Irshad S/O Mashooque (MR 1700).",
  patientName: "Irshad S/O Mashooque", mrNo: "1700", ward: "Ortho ward mail", bed: "2",
  diagnosis: "Rt septic knee", reviewType: "Cardiac review",
  requestText: "Do cardiac review data:image/jpeg;base64,AAAA https://x.example/a.jpg",
  requesterName: "Zahoor",
});
assert.match(email.subject, /Irshad S\/O Mashooque.*MR 1700/);
assert.match(email.text, /Ward\/Bed: Ortho ward mail · Bed 2/);
assert.match(email.text, /Diagnosis: Rt septic knee/);
assert.match(email.text, /Dept tab → Alerts/);
assert.doesNotMatch(email.text + email.subject, /data:image|base64|\.jpg/);

// Server function: secrets from env only, membership check, idempotency.
const fn = readFileSync(new URL("../supabase/functions/notify-doctor-email/index.ts", import.meta.url), "utf8");
assert.match(fn, /BREVO_API_KEY/);
assert.match(fn, /api.brevo.com/);
assert.match(fn, /EMAIL_FROM/);
assert.match(fn, /Idempotency-Key/);
assert.match(fn, /workspace_members/);
assert.match(fn, /setup_needed/);
assert.doesNotMatch(fn, /re_[A-Za-z0-9]{10,}/); // no real Resend key in repo

// Client queue: never blocks save, retries, status stored in notification.
const client = readFileSync(new URL("../frontend/src/department/dept-email.ts", import.meta.url), "utf8");
assert.match(client, /notify-doctor-email/);
assert.match(client, /processEmailQueue/);
const store = readFileSync(new URL("../frontend/src/department/dept-store.ts", import.meta.url), "utf8");
assert.match(store, /emailJobs/);
assert.match(store, /emailNotificationId/);

console.log("department email notification guard: ok");
