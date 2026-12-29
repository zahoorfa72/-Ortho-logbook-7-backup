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
    const workspaceId = String(body.workspaceId || body.workspace_id || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "A valid member email is required" }, 400);
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(workspaceId)) return json({ error: "A valid workspace ID is required" }, 400);
    if (email === String(authData.user.email || "").toLowerCase()) return json({ error: "You cannot delete your own administrator account" }, 400);

    const { data: caller, error: callerError } = await admin.schema("ortho_logbook").from("workspace_members")
      .select("user_id").eq("workspace_id", workspaceId).eq("user_id", authData.user.id)
      .eq("role", "admin").eq("active", true).maybeSingle();
    if (callerError) throw callerError;
    if (!caller) return json({ error: "Only an active workspace administrator can delete members" }, 403);

    const { error: invitationDeleteError } = await admin.schema("ortho_logbook").from("workspace_invitations")
      .delete().eq("workspace_id", workspaceId).eq("email", email);
    if (invitationDeleteError) throw invitationDeleteError;

    const { data: target, error: targetError } = await admin.schema("ortho_logbook").from("workspace_members")
      .select("user_id").eq("workspace_id", workspaceId);
    if (targetError) throw targetError;

    let authUser: any = null;
    for (let page = 1; page <= 20; page += 1) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      authUser = (data.users || []).find((candidate) => String(candidate.email || "").toLowerCase() === email) || null;
      if (authUser || (data.users || []).length < 1000) break;
    }

    const targetMember = authUser ? (target || []).find((m: any) => m.user_id === authUser.id) : null;
    if (authUser && targetMember) {
      const { error } = await admin.schema("ortho_logbook").from("workspace_members")
        .delete().eq("workspace_id", workspaceId).eq("user_id", authUser.id);
      if (error) throw error;
    }
    if (authUser) {
      // Remove this workspace's device rows so the deleted user disappears
      // everywhere, including a retry after an earlier partial delete.
      // Patient records/history are never touched.
      const { error: deviceError } = await admin.schema("ortho_logbook").from("devices")
        .delete().eq("workspace_id", workspaceId).eq("user_id", authUser.id);
      if (deviceError) throw deviceError;
    }

    let authDeleted = false;
    let authDisabled = false;
    if (authUser) {
      const { data: remaining, error: remainingError } = await admin.schema("ortho_logbook").from("workspace_members")
        .select("workspace_id").eq("user_id", authUser.id);
      if (remainingError) throw remainingError;
      if (!remaining?.length) {
        const { error: deleteAuthError } = await admin.auth.admin.deleteUser(authUser.id);
        if (!deleteAuthError) {
          authDeleted = true;
        } else {
          // History rows (records.updated_by, change_events, invitations)
          // reference auth.users with no cascade, so a doctor who ever
          // saved a record cannot be hard-deleted without deleting or
          // rewriting patient history. Tombstone instead: ban forever,
          // free the email for a future re-add, clear profile metadata.
          // The membership is already gone, so the user is out of the app.
          console.warn("auth hard-delete blocked, tombstoning:", deleteAuthError.message);
          const { error: banError } = await admin.auth.admin.updateUserById(authUser.id, {
            email: `deleted-${authUser.id}@deleted.invalid`,
            email_confirm: true,
            password: crypto.randomUUID() + crypto.randomUUID(),
            ban_duration: "876000h",
            user_metadata: { deleted: true },
            app_metadata: { deleted: true },
          });
          if (banError) throw banError;
          authDisabled = true;
        }
      }
    }

    return json({ ok: true, invitation_deleted: true, membership_deleted: Boolean(targetMember), auth_user_deleted: authDeleted, auth_user_disabled: authDisabled });
  } catch (error) {
    console.error("delete-workspace-member failed:", error);
    return json({ error: error instanceof Error ? error.message : "Could not delete workspace member" }, 400);
  }
});
