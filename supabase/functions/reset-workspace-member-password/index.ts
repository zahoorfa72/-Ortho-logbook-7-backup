import { withSupabase } from "npm:@supabase/server";

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    try {
      const body = await req.json();
      const email = String(body?.email || "").trim().toLowerCase();
      const password = String(body?.password || "");
      const workspaceId = String(body?.workspaceId || "");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return Response.json({ error: "A valid member email is required." }, { status: 400 });
      }
      if (password.length < 6 || password.length > 128) {
        return Response.json({ error: "Password must contain 6 to 128 characters." }, { status: 400 });
      }
      if (!workspaceId) {
        return Response.json({ error: "Workspace ID is required." }, { status: 400 });
      }

      const callerId = String(ctx.userClaims?.sub || "");
      if (!callerId) return Response.json({ error: "Authentication required." }, { status: 401 });

      const { data: callerMembership, error: callerError } = await ctx.supabase
        .from("workspace_members")
        .select("workspace_id")
        .eq("workspace_id", workspaceId)
        .eq("user_id", callerId)
        .eq("role", "admin")
        .eq("active", true)
        .maybeSingle();
      if (callerError) throw callerError;
      if (!callerMembership) {
        return Response.json({ error: "Only an active workspace administrator can reset member passwords." }, { status: 403 });
      }

      let targetUser: any = null;
      for (let page = 1; page <= 20; page++) {
        const { data, error } = await ctx.supabaseAdmin.auth.admin.listUsers({ page, perPage: 500 });
        if (error) throw error;
        targetUser = (data.users || []).find((candidate: any) =>
          String(candidate.email || "").toLowerCase() === email
        ) || null;
        if (targetUser || (data.users || []).length < 500) break;
      }
      if (!targetUser) {
        return Response.json({ error: "This member has not created a cloud account yet. Their next cloud signup will use the new local password." }, { status: 404 });
      }

      const { data: targetMembership, error: targetError } = await ctx.supabase
        .from("workspace_members")
        .select("user_id")
        .eq("workspace_id", workspaceId)
        .eq("user_id", targetUser.id)
        .eq("active", true)
        .maybeSingle();
      if (targetError) throw targetError;
      if (!targetMembership) {
        return Response.json({ error: "The target account is not an active member of this workspace." }, { status: 404 });
      }

      const { error: updateError } = await ctx.supabaseAdmin.auth.admin.updateUserById(
        targetUser.id,
        { password },
      );
      if (updateError) throw updateError;

      return Response.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Password reset failed.";
      return Response.json({ error: message }, { status: 400 });
    }
  }),
};
