from pathlib import Path
n = 0

p = Path("frontend/src/auth/supabase-auth.ts")
t = p.read_text()

if "export async function resolveOrthoWorkspaceId" not in t:
    insert_after = 'const WORKSPACE_KEY = "ortho_supabase_workspace_id_v1";'
    helper = '''
const WORKSPACE_KEY = "ortho_supabase_workspace_id_v1";

/** Resolve workspace id from secure storage or the live Supabase membership. */
export async function resolveOrthoWorkspaceId(): Promise<string> {
  try {
    const cached = String(await storage.secureGet(WORKSPACE_KEY, "") || "").trim();
    if (cached) return cached;
  } catch {}
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData.session?.user?.id;
    if (!userId) return "";
    const { data: membership } = await supabase
      .from("workspace_members")
      .select("workspace_id")
      .eq("user_id", userId)
      .eq("active", true)
      .limit(1)
      .maybeSingle();
    const workspaceId = membership?.workspace_id ? String(membership.workspace_id).trim() : "";
    if (workspaceId) {
      try { await storage.secureSet(WORKSPACE_KEY, workspaceId); } catch {}
      return workspaceId;
    }
  } catch (error) {
    console.warn("[supabase-auth] resolveOrthoWorkspaceId failed:", error);
  }
  return "";
}
'''
    if insert_after in t:
        t = t.replace(insert_after, helper, 1)
        n += 1
        print("resolve-fn")
    else:
        print("WARN resolve-fn")
else:
    print("resolve already")

p.write_text(t)

p = Path("frontend/src/components/supabase-change-approval-alert.tsx")
t = p.read_text()
if "resolveOrthoWorkspaceId" not in t:
    t = t.replace(
        'import { forceResolveOrthoConflict } from "@/src/utils/sync/supabase-conflicts";',
        'import { forceResolveOrthoConflict } from "@/src/utils/sync/supabase-conflicts";\nimport { resolveOrthoWorkspaceId } from "@/src/auth/supabase-auth";',
        1,
    )
    t = t.replace(
        '      const workspaceId = await storage.secureGet("ortho_supabase_workspace_id_v1", "");\n      if (!workspaceId) return;',
        '      const workspaceId = await resolveOrthoWorkspaceId();\n      if (!workspaceId) return;',
        1,
    )
    t = t.replace(
        '''    const workspaceId = await storage.secureGet("ortho_supabase_workspace_id_v1", "");
    if (!workspaceId) {
      setActionError("Workspace not found. No approval decision was sent.");
      return;
    }''',
        '''    const workspaceId = await resolveOrthoWorkspaceId();
    if (!workspaceId) {
      setActionError("Cloud workspace not connected on this phone. Open Settings → Connect Cloud Account, then try Approve again.");
      return;
    }''',
        1,
    )
    n += 1
    print("approval-resolve")
    p.write_text(t)
else:
    print("approval already")

p = Path("frontend/src/auth/supabase-auth.ts")
t = p.read_text()
old_link = """    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: cloudUser.id };
    }"""
new_link = """    if (!workspaceId) {
      try { await acceptOrthoWorkspaceInvitation(); } catch {}
      const { data: membershipRetry } = await supabase
        .from("workspace_members")
        .select("workspace_id,role,can_edit_patients,full_app_access,active")
        .eq("user_id", cloudUser.id)
        .eq("active", true)
        .limit(1)
        .maybeSingle();
      if (membershipRetry?.workspace_id) workspaceId = String(membershipRetry.workspace_id);
    }
    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: cloudUser.id };
    }"""
old_resume = """    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: sessionUser.id };
    }"""
new_resume = """    if (!workspaceId) {
      try { await acceptOrthoWorkspaceInvitation(); } catch {}
      const { data: membershipRetry } = await supabase
        .from("workspace_members")
        .select("workspace_id,role,can_edit_patients,full_app_access,active")
        .eq("user_id", sessionUser.id)
        .eq("active", true)
        .limit(1)
        .maybeSingle();
      if (membershipRetry?.workspace_id) workspaceId = String(membershipRetry.workspace_id);
    }
    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: sessionUser.id };
    }"""
if old_link in t and "membershipRetry" not in t[t.find("linkOrthoLocalAccountToCloud"):t.find("linkOrthoLocalAccountToCloud")+3500]:
    t = t.replace(old_link, new_link, 1)
    print("link-retry")
    n += 1
if old_resume in t:
    # only if resume block not already patched
    ridx = t.find("export async function resumeOrthoCloudSession")
    if ridx >= 0 and "membershipRetry" not in t[ridx:ridx+3500]:
        t = t.replace(old_resume, new_resume, 1)
        print("resume-retry")
        n += 1
p.write_text(t)
print("TOTAL", n)
