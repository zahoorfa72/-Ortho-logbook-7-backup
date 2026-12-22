// Doctor email notification sender (client queue).
//
// Review save never blocks on email: notify() queues email jobs inside the
// notification record (synced + Drive-backed-up). This module drains the
// queue through the Supabase Edge Function `notify-doctor-email`, which
// holds the Brevo key as a server secret — no key in the app or repo.
// Until that function/secrets are set up, jobs stay "setup_needed" and the
// in-app alert still works; retry runs on foreground and after each send.
import { supabase, ORTHO_SUPABASE_CONFIGURED } from "@/src/lib/supabase";
import { applyEmailAttempt, buildDoctorEmail, type EmailJob } from "@/src/department/dept-logic";
import {
  listDeptRecords, updateDeptRecordPayload, type DeptUser,
} from "@/src/department/dept-store";

let draining = false;

async function invokeEmail(body: Record<string, any>): Promise<{ ok: boolean; setupNeeded?: boolean; error?: string }> {
  if (!ORTHO_SUPABASE_CONFIGURED) return { ok: false, setupNeeded: true, error: "Cloud not configured in this build." };
  try {
    const { data, error } = await supabase.functions.invoke("notify-doctor-email", { body });
    if (error) {
      const message = String((error as any)?.message || error);
      let serverError = "";
      try {
        const ctx = (error as any)?.context;
        if (ctx?.json) serverError = String((await ctx.json())?.error || "");
      } catch {}
      const text = `${message} ${serverError}`;
      const setupNeeded = /not found|404|setup|not configured|BREVO|RESEND|EMAIL_FROM/i.test(text);
      return { ok: false, setupNeeded, error: serverError || message };
    }
    if (data?.ok) return { ok: true };
    return { ok: false, setupNeeded: data?.code === "setup_needed", error: String(data?.error || "Email could not be sent.") };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || "Network error while sending email.") };
  }
}

/** Send every pending/failed email job this phone created. Safe to call often. */
export async function processEmailQueue(user: DeptUser): Promise<{ sent: number; pending: number }> {
  if (draining) return { sent: 0, pending: 0 };
  draining = true;
  let sent = 0;
  let pending = 0;
  try {
    const mine = user.email.trim().toLowerCase();
    for (const record of listDeptRecords("notification")) {
      const jobs: EmailJob[] = Array.isArray(record.payload.emailJobs) ? record.payload.emailJobs : [];
      if (!jobs.some((j) => j.status !== "sent")) continue;
      // Only the sender phone sends, so two phones never duplicate email;
      // the idempotency key also protects against retry duplicates.
      const sender = String(record.payload.senderEmail || "").toLowerCase();
      if (record.payload.systemReminder !== true &&
          String(sender || record.createdByEmail || "").toLowerCase() !== mine) continue;
      const ctx = record.payload.emailContext || {};
      const email = buildDoctorEmail({
        category: record.payload.category || "review",
        title: record.title,
        body: record.payload.body || record.summary,
        patientName: ctx.patientName, mrNo: ctx.mrNo, ward: ctx.ward, bed: ctx.bed,
        diagnosis: ctx.diagnosis, reviewType: ctx.reviewType,
        requestText: ctx.requestText, requesterName: ctx.requesterName || record.payload.senderName,
        urgency: ctx.urgency,
        links: Array.isArray(ctx.links) ? ctx.links : undefined,
      });
      const nextJobs: EmailJob[] = [];
      for (const job of jobs) {
        if (job.status === "sent") { nextJobs.push(job); continue; }
        const result = await invokeEmail({
          to: job.email, toName: job.name,
          subject: email.subject, text: email.text,
          category: record.payload.category || "review",
          idempotencyKey: job.idempotencyKey,
        });
        const updated = applyEmailAttempt(job, { ...result, at: new Date().toISOString() });
        if (updated.status === "sent") sent += 1; else pending += 1;
        nextJobs.push(updated);
      }
      updateDeptRecordPayload(record.id, { ...record.payload, emailJobs: nextJobs }, user);
    }
  } finally {
    draining = false;
  }
  return { sent, pending };
}

/** Admin test email to own login email; clear setup result for the UI. */
export async function sendTestDoctorEmail(user: DeptUser): Promise<{ ok: boolean; message: string }> {
  const result = await invokeEmail({
    test: true,
    to: user.email.trim().toLowerCase(),
    toName: user.name,
    subject: "[Ortho Department] Test email notification",
    text: `Assalam-o-Alaikum ${user.name},\n\nThis is a test. Doctor email notifications are working: review requests will reach the selected doctor by email and in the app (Dept tab → Alerts).\n\nOrthopaedic Department`,
    category: "review",
    idempotencyKey: `ortho-test-${user.email.trim().toLowerCase()}-${Date.now()}`,
  });
  if (result.ok) return { ok: true, message: `Test email sent to ${user.email}. Check inbox/spam.` };
  if (result.setupNeeded) {
    return { ok: false, message: "Email setup needed: deploy notify-doctor-email function and add BREVO_API_KEY + EMAIL_FROM secrets in Supabase. In-app alerts still work." };
  }
  return { ok: false, message: `Test email failed: ${result.error || "unknown error"}` };
}
