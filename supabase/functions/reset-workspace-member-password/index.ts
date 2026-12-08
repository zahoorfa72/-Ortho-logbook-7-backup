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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceKey) return json({ error: "Server authentication is not configured" }, 500);
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Administrator sign-in is required" }, 401);

    const admin = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid administrator session" }, 401);

    const body = await req.json();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const workspaceId = String(body.workspaceId || body.workspace_id || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "A valid member email is required" }, 400);
    if (password.length < 6 || password.length > 128) return json({ error: "Password must contain 6 to 128 characters" }, 400);
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(workspaceId)) return json({ error: "A valid workspace ID is required" }, 400);

    const { data: callerMembership, error: callerError } = await admin
      .schema("ortho_logbook").from("workspace_members")
      .select("user_id").eq("workspace_id", workspaceId).eq("user_id", authData.user.id)
      .eq("role", "admin").eq("active", true).maybeSingle();
    if (callerError || !callerMembership) return json({ error: "Only an active workspace administrator can manage member passwords" }, 403);

    const { data: invitation, error: invitationError } = await admin
      .schema("ortho_logbook").from("workspace_invitations")
      .select("id,email,active,accepted_at").eq("workspace_id", workspaceId).ilike("email", email)
      .is("accepted_at", null).eq("active", true).maybeSingle();
    if (invitationError) throw invitationError;

    let targetUser: any = null;
    for (let page = 1; page <= 20; page += 1) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      targetUser = (data.users || []).find((candidate) => String(candidate.email || "").toLowerCase() === email) || null;
      if (targetUser || (data.users || []).length < 1000) break;
    }

    if (targetUser) {
      const { data: targetMembership, error: targetMembershipError } = await admin
        .schema("ortho_logbook").from("workspace_members")
        .select("user_id").eq("workspace_id", workspaceId).eq("user_id", targetUser.id).maybeSingle();
      if (targetMembershipError) throw targetMembershipError;
      if (!targetMembership && !invitation) return json({ error: "The target account is not a member or pending invite in this workspace" }, 404);
      const { error: updateError } = await admin.auth.admin.updateUserById(targetUser.id, {
        password,
        email_confirm: true,
        user_metadata: {
          ...(targetUser.user_metadata || {}),
          display_name: targetUser.user_metadata?.display_name || email,
        },
      });
      if (updateError) throw updateError;
      return json({ ok: true, created: false, reset: true });
    }

    if (!invitation) return json({ error: "No active pending invitation exists for this email" }, 404);
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { display_name: email },
    });
    if (createError) throw createError;
    return json({ ok: true, created: true, user_id: created.user?.id, email_confirmed: true, approved: false });
  } catch (error) {
    console.error("reset-workspace-member-password failed:", error);
    return json({ error: error instanceof Error ? error.message : "Password setup failed" }, 400);
  }
});
