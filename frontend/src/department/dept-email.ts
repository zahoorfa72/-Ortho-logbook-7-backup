// Doctor email notification sender (client queue).
//
// Review / undone-operation-note save never blocks on email: notify()
// queues email jobs inside the notification record (synced + Drive
// backed up). This module drains the queue through the Gmail API from
// the connected Google account — the exact same Gmail path the
// low-stock alert email already uses (sendGmailApiMessage), so the
// clinic Google set up for low-stock email is the sender and no
// Brevo / Supabase secret is needed. In-app alert always works;
// retry runs on foreground (Logbook / Dept open) and after each send.
//
// Who sends: a review email is sent by the sender's device; the
// system undone-note digest is sent only by an admin device, because
// that is where the clinic Google + Gmail permission (low-stock
// setup) lives — a doctor opening the app first creates the digest,
// the email goes out when admin next opens the app. Automatic drain
// never pops a Google chooser/consent on app open: with no Google
// connected, or consent cancelled in the last day, jobs stay pending
// untouched until the clinic Google is connected / test email tapped.
import { applyEmailAttempt, buildDoctorEmail, patientFileLinks, patientSmartLinks, undoneEmailDueAt, type EmailJob } from "@/src/department/dept-logic";
import {
  getPendingNoteSettings, listDeptRecords, updateDeptRecordPayload, type DeptUser,
} from "@/src/department/dept-store";
import {
  getConnectedGoogleAccount, gmailConsentDeclinedRecently,
  hasGmailSendScopeGranted, restoreGoogleAccountSilently,
  sendGmailApiMessage,
} from "@/src/utils/storage/google-drive";

let draining = false;

async function invokeEmail(body: {
  to: string; toName?: string; subject: string; text: string; html?: string;
}): Promise<{ ok: boolean; setupNeeded?: boolean; error?: string }> {
  try {
    await sendGmailApiMessage({ to: body.to, subject: body.subject, text: body.text, html: body.html });
    return { ok: true };
  } catch (e: any) {
    const error = String(e?.message || "Gmail could not send the email.");
    const setupNeeded = /permission was not granted|not connected|access token|consent/i.test(error);
    return { ok: false, setupNeeded, error };
  }
}

/** Send every pending/failed email job this device is responsible for.
 * Safe to call often; never shows a Google popup on app open. */
export type EmailQueueStatus = {
  sent: number; failed: number; pending: number;
  last: { to: string; status: string; error: string; at: string; title: string }[];
};
/** Admin view: email success / fail / pending counts + last results. */
export function emailQueueStatus(): EmailQueueStatus {
  const out: EmailQueueStatus = { sent: 0, failed: 0, pending: 0, last: [] };
  for (const record of listDeptRecords("notification")) {
    const jobs: EmailJob[] = Array.isArray(record.payload.emailJobs) ? record.payload.emailJobs : [];
    for (const job of jobs) {
      if (job.status === "sent") out.sent += 1;
      else if (job.status === "failed" || job.status === "setup_needed") out.failed += 1;
      else out.pending += 1;
      out.last.push({ to: job.email, status: job.status, error: String(job.lastError || ""),
        at: String(job.sentAt || ""), title: record.title });
    }
  }
  out.last = out.last.slice(-8).reverse();
  return out;
}

export async function processEmailQueue(user: DeptUser, opts?: { manual?: boolean }): Promise<{ sent: number; pending: number; failed: number }> {
  if (draining) return { sent: 0, pending: 0, failed: 0 };
  draining = true;
  let sent = 0;
  let pending = 0;
  let failed = 0;
  try {
    const mine = user.email.trim().toLowerCase();
    const isAdmin = String(user.role || "").trim().toLowerCase() === "admin";
    // Collect this device's unsent jobs first, so Google is only
    // touched when there is real email to send.
    const work: { record: ReturnType<typeof listDeptRecords>[number]; jobs: EmailJob[] }[] = [];
    for (const record of listDeptRecords("notification")) {
      const jobs: EmailJob[] = Array.isArray(record.payload.emailJobs) ? record.payload.emailJobs : [];
      if (!jobs.some((j) => j.status !== "sent")) continue;
      // Only the sender phone sends a review email, so two phones
      // never duplicate it. The system undone-note digest is sent by
      // an admin device only (clinic Gmail / low-stock setup there);
      // on a doctor device it stays pending for admin, never prompts.
      const sender = String(record.payload.senderEmail || "").toLowerCase();
      // Admin manual "Send pending emails now" sends every queued job
      // from the clinic Gmail; automatic drain keeps sender-only rule
      // so two phones never duplicate a review email.
      const mineToSend = opts?.manual && isAdmin ? true
        : record.payload.systemReminder === true
          ? isAdmin
          : String(sender || record.createdByEmail || "").toLowerCase() === mine;
      if (!mineToSend) { pending += jobs.filter((j) => j.status !== "sent").length; continue; }
      // Automatic undone-note email: Mon/Wed/Fri/Sun 21:00 PKT only,
      // same PKT day only. A queued digest must never drain on app
      // open on another day/time (that sent it daily). Admin manual
      // send (opts.manual / manualUndoneEmail) is explicit, anytime.
      if (!opts?.manual && record.payload.systemReminder === true
        && record.payload.category === "operation_note"
        && record.payload.manualUndoneEmail !== true
        && !undoneEmailDueAt(new Date(), String(record.payload.reminderDay || ""), getPendingNoteSettings())) {
        pending += jobs.filter((j) => j.status !== "sent").length; continue;
      }
      work.push({ record, jobs });
    }
    if (!work.length) return { sent, pending, failed };
    // No Google connected on this device: leave every job pending
    // exactly as-is. Opening the app must never launch the Google
    // account chooser just to retry email.
    const connected = getConnectedGoogleAccount() || await restoreGoogleAccountSilently();
    if (!connected) {
      return { sent, failed, pending: pending + work.reduce((n, w) => n + w.jobs.filter((j) => j.status !== "sent").length, 0) };
    }
    // Gmail permission not granted yet and consent was cancelled
    // recently: do not re-prompt on every open. The explicit
    // "Send test email to me" tap (admin) grants it once.
    if (!opts?.manual && !hasGmailSendScopeGranted() && await gmailConsentDeclinedRecently()) {
      return { sent, failed, pending: pending + work.reduce((n, w) => n + w.jobs.filter((j) => j.status !== "sent").length, 0) };
    }
    for (const { record, jobs } of work) {
      const ctx = record.payload.emailContext || {};
      const email = buildDoctorEmail({
        category: record.payload.category || "review",
        title: record.title,
        body: ctx.emailBody || record.payload.body || record.summary,
        patientName: ctx.patientName, mrNo: ctx.mrNo, ward: ctx.ward, bed: ctx.bed,
        diagnosis: ctx.diagnosis, reviewType: ctx.reviewType,
        requestText: ctx.requestText, requesterName: ctx.requesterName || record.payload.senderName,
        urgency: ctx.urgency,
        links: Array.isArray(record.payload.patientLinks) && record.payload.patientLinks.length
          ? patientSmartLinks(record.payload.patientLinks)
          : record.patientId
            ? [{ label: "Open patient file", url: patientFileLinks(record.patientId).smart }]
            : Array.isArray(ctx.links) ? ctx.links : undefined,
      });
      const nextJobs: EmailJob[] = [];
      for (const job of jobs) {
        if (job.status === "sent") { nextJobs.push(job); continue; }
        const result = await invokeEmail({
          to: job.email, toName: job.name,
          subject: email.subject, text: email.text, html: email.html,
        });
        const updated = applyEmailAttempt(job, { ...result, at: new Date().toISOString() });
        if (updated.status === "sent") sent += 1; else { pending += 1; failed += 1; }
        nextJobs.push(updated);
      }
      updateDeptRecordPayload(record.id, { ...record.payload, emailJobs: nextJobs }, user);
    }
  } finally {
    draining = false;
  }
  return { sent, pending, failed };
}

/** Admin test email to own login email, sent via the same Gmail API
 * as low-stock email; this explicit tap may ask Gmail permission once. */
export async function sendTestDoctorEmail(user: DeptUser): Promise<{ ok: boolean; message: string }> {
  const result = await invokeEmail({
    to: user.email.trim().toLowerCase(),
    toName: user.name,
    subject: "[Ortho Department] Test email notification",
    text: `Assalam-o-Alaikum ${user.name},\n\nThis is a test. Doctor email notifications are working: review requests and undone operation note reminders will reach doctors by email (sent from the connected clinic Google account, same Gmail as low-stock alerts) and in the app (Dept tab → Alerts).\n\nOrthopaedic Department`,
  });
  if (result.ok) {
    // Permission is granted now: drain any queued undone/review email.
    void processEmailQueue(user).catch(() => {});
    return { ok: true, message: `Test email sent to ${user.email} via Gmail. Check inbox/spam.` };
  }
  if (result.setupNeeded) {
    return { ok: false, message: `Gmail setup needed on this device: connect the clinic Google account (same as low-stock email) in Settings and allow Gmail sending once, then tap test again. In-app alerts still work. (${result.error || "not granted"})` };
  }
  return { ok: false, message: `Test email failed: ${result.error || "unknown error"}` };
}
