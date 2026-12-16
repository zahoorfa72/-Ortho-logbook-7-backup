// Doctor email notifications: review request/reply (and opt-in admission,
// discharge, visit) reach the selected doctor by email AND in the app.
//
// Secrets (Supabase dashboard -> Edge Functions -> Secrets, never in repo):
//   BREVO_API_KEY   Brevo API key (free account at brevo.com, no domain
//                   needed: verify your own email as sender in Brevo)
//   EMAIL_FROM      "Ortho Department <your-verified-email>" using the
//                   sender email verified in Brevo. Can email any doctor.
//   RESEND_API_KEY  optional fallback if Brevo key is not set.
// The caller must be a signed-in active workspace member and the
// recipient must be a member of the same workspace (test mail: self only).
// No patient pictures are accepted or sent; text is size-capped and
// image data is stripped again here.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const clean = (value: unknown, max: number) =>
  String(value || "")
    .replace(/data:image\/[^\s"']+/gi, "")
    .replace(/https?:\/\/\S+\.(png|jpe?g|webp|gif)\S*/gi, "")
    .slice(0, max)
    .trim();

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceKey) return json({ error: "Server authentication is not configured", code: "setup_needed" }, 503);

    const brevoKey = Deno.env.get("BREVO_API_KEY");
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const emailFrom = Deno.env.get("EMAIL_FROM");
    if ((!brevoKey && !resendKey) || !emailFrom) {
      return json({
        error: "Email setup needed: add BREVO_API_KEY and EMAIL_FROM secrets in Supabase Edge Functions.",
        code: "setup_needed",
      }, 503);
    }

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Sign-in is required" }, 401);

    const admin = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid session" }, 401);
    const callerEmail = String(authData.user.email || "").trim().toLowerCase();

    const body = await req.json().catch(() => ({}));
    const to = clean(body.to, 200).toLowerCase();
    const toName = clean(body.toName, 120);
    const subject = clean(body.subject, 200) || "[Ortho Department] Notification";
    const text = clean(body.text, 4000);
    const idempotencyKey = clean(body.idempotencyKey, 200);
    const isTest = body.test === true;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ error: "A valid recipient email is required" }, 400);
    if (!text) return json({ error: "Email text is required" }, 400);
    if (isTest && to !== callerEmail) return json({ error: "Test email can only go to your own email" }, 403);

    // Caller must be an active member; recipient must share a workspace.
    const { data: callerRows, error: callerError } = await admin.schema("ortho_logbook")
      .from("workspace_members").select("workspace_id")
      .eq("user_id", authData.user.id).eq("active", true);
    if (callerError) throw callerError;
    const workspaceIds = (callerRows || []).map((r: any) => r.workspace_id);
    if (!workspaceIds.length) return json({ error: "Only workspace members can send doctor email" }, 403);

    if (!isTest && to !== callerEmail) {
      let recipientMember = false;
      for (let page = 1; page <= 20 && !recipientMember; page += 1) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) throw error;
        const recipient = (data.users || []).find(
          (u: any) => String(u.email || "").trim().toLowerCase() === to,
        );
        if (recipient) {
          const { data: memberRows, error: memberError } = await admin.schema("ortho_logbook")
            .from("workspace_members").select("workspace_id")
            .eq("user_id", recipient.id).eq("active", true)
            .in("workspace_id", workspaceIds);
          if (memberError) throw memberError;
          recipientMember = Boolean(memberRows?.length);
          break;
        }
        if ((data.users || []).length < 1000) break;
      }
      if (!recipientMember) {
        return json({ error: "Recipient is not a member of your workspace" }, 403);
      }
    }

    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#17211b">` +
      text.split("\n").map((line) => line ? `<p style="margin:0 0 10px">${escapeHtml(line)}</p>` : "").join("") +
      `</div>`;

    if (brevoKey) {
      const match = emailFrom.match(/^(.*?)\s*<([^>]+)>$/);
      const senderEmail = (match ? match[2] : emailFrom).trim();
      const senderName = (match ? match[1].trim() : "Ortho Department") || "Ortho Department";
      const brevo = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": brevoKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { name: senderName, email: senderEmail },
          to: [{ email: to, ...(toName ? { name: toName } : {}) }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
      });
      const brevoResult = await brevo.json().catch(() => ({}));
      if (!brevo.ok) {
        return json({ error: `Email provider error: ${clean(brevoResult?.message || brevoResult?.code || brevo.status, 200)}` }, 502);
      }
      return json({ ok: true, id: brevoResult?.messageId || "", provider: "brevo" });
    }

    const resend = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: emailFrom,
        to: [toName ? `${toName.replace(/[<>"]/g, "")} <${to}>` : to],
        subject,
        text,
        html,
      }),
    });
    const result = await resend.json().catch(() => ({}));
    if (!resend.ok) {
      return json({ error: `Email provider error: ${clean(result?.message || result?.name || resend.status, 200)}` }, 502);
    }
    return json({ ok: true, id: result?.id || "" });
  } catch (error) {
    return json({ error: clean((error as any)?.message || "Email could not be sent", 300) }, 500);
  }
});
