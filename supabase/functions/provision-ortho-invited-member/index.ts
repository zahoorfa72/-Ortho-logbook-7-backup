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

    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Administrator sign-in is required" }, 401);

    const admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Invalid administrator session" }, 401);

    const body = await req.json();
    const workspaceId = String(body.workspace_id || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const displayName = String(body.display_name || "").trim();

    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(workspaceId)) return json({ error: "Invalid workspace" }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "A valid email is required" }, 400);
    if (password.length < 6) return json({ error: "Password must contain at least 6 characters" }, 400);
    if (email === String(authData.user.email || "").toLowerCase()) return json({ error: "An administrator cannot invite their own email" }, 400);

    // Resolve authorization from the actual pending invitation instead of trusting
    // a possibly stale workspace id cached by the mobile client.
    const { data: invitations, error: invitationError } = await admin
      .schema("ortho_logbook")
      .from("workspace_invitations")
      .select("id,workspace_id,email,active,accepted_at")
      .eq("email", email)
      .is("accepted_at", null)
      .eq("active", true)
      .order("created_at", { ascending: false })
      .limit(20);
    if (invitationError) throw invitationError;
    if (!invitations?.length) {
      return json({ error: "No active pending invitation was found for this email. Re-send the invitation and try again." }, 403);
    }

    let authorizedInvitation: any = null;
    for (const candidate of invitations) {
      const { data: membership, error: membershipError } = await admin
        .schema("ortho_logbook")
        .from("workspace_members")
        .select("user_id")
        .eq("workspace_id", candidate.workspace_id)
        .eq("user_id", authData.user.id)
        .eq("role", "admin")
        .eq("active", true)
        .maybeSingle();
      if (membershipError) throw membershipError;
      if (membership) {
        authorizedInvitation = candidate;
        break;
      }
    }
    if (!authorizedInvitation) {
      return json({ error: "The signed-in account is not an active administrator of the workspace that owns this invitation." }, 403);
    }

    let existingUser: any = null;
    for (let page = 1; page <= 20; page += 1) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      existingUser = (data.users || []).find((user) => String(user.email || "").toLowerCase() === email) || null;
      if (existingUser || (data.users || []).length < 1000) break;
    }

    // An existing Auth identity must receive the password the administrator
    // just entered. Previously this branch returned success without changing
    // the password, so the app displayed a successful invitation while the
    // invited user's supplied credentials could never work.
    if (existingUser) {
      const { data: updated, error: updateError } = await admin.auth.admin.updateUserById(existingUser.id, {
        password,
        email_confirm: true,
        user_metadata: {
          ...(existingUser.user_metadata || {}),
          display_name: displayName || existingUser.user_metadata?.display_name || email,
        },
      });
      if (updateError) throw updateError;
      return json({
        ok: true,
        already_exists: true,
        password_updated: true,
        user_id: updated.user?.id || existingUser.id,
        email_confirmed: true,
        approved: false,
        message: "Existing account password updated. Workspace access still requires administrator approval.",
      });
    }

    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { display_name: displayName || email },
    });
    if (createError) throw createError;

    return json({ ok: true, user_id: created.user?.id, email_confirmed: true, approved: false });
  } catch (error) {
    console.error("provision-ortho-invited-member failed:", error);
    return json({ error: error instanceof Error ? error.message : "Could not provision invited account" }, 400);
  }
});
