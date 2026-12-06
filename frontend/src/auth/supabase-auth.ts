import * as Crypto from "expo-crypto";
import { db } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import { supabase, ORTHO_SUPABASE_CONFIGURED } from "@/src/lib/supabase";
import { createOrthoWorkspace, listOrthoWorkspaceMembers, listOrthoPendingInvitations, updateOrthoWorkspaceMemberPermissionsByEmail } from "@/src/utils/sync/supabase-sync";
import { startOrthoCloudSync, stopOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";
import { acceptOrthoWorkspaceInvitation, inviteOrthoWorkspaceMemberByEmail, setOrthoWorkspaceMemberActiveByEmail } from "@/src/utils/sync/supabase-sync";
import type { OrthoRole } from "@/src/utils/sync/supabase-sync";

export type LocalCloudIdentity = {
  email: string;
  name: string;
  role: "admin" | "doctor" | "staff";
};

export type CloudLinkResult =
  | { status: "connected"; userId: string; workspaceId: string }
  | { status: "email_confirmation_required" }
  | { status: "waiting_for_admin_invitation"; userId: string }
  | { status: "offline_or_unavailable"; message: string };


const WORKSPACE_KEY = "ortho_supabase_workspace_id_v1";

/** Resolve workspace id from secure storage or the live Supabase membership. */
export async function resolveOrthoWorkspaceId(): Promise<string> {
  if (!ORTHO_SUPABASE_CONFIGURED) return "";
  let cached = "";
  try { cached = String(await storage.secureGet(WORKSPACE_KEY, "") || "").trim(); } catch {}
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData.session?.user?.id;
    if (!userId) return cached;
    const membership = await getPreferredWorkspaceMembership(userId, cached);
    const workspaceId = membership?.workspace_id ? String(membership.workspace_id).trim() : "";
    if (workspaceId) {
      if (workspaceId !== cached) await storage.secureSet(WORKSPACE_KEY, workspaceId);
      return workspaceId;
    }
  } catch (error) {
    console.warn("[supabase-auth] resolveOrthoWorkspaceId failed:", error);
  }
  return cached;
}

const DEVICE_KEY_PREFIX = "ortho_supabase_device_id_v1:";
const STATUS_KEY = "ortho_supabase_status_v1";
const CUTOVER_KEY = "ortho_supabase_cutover_done_v1";
const PDF_SHARING_PENDING_KEY = "ortho_supabase_pdf_sharing_pending_v1";

/**
 * Older setups can contain duplicate active workspace memberships for one
 * account. Select the workspace that owns the clinic's patient records rather
 * than relying on an unordered LIMIT 1 query.
 */
async function getPreferredWorkspaceMembership(userId: string, cachedWorkspaceId = "") {
  const { data, error } = await supabase
    .from("workspace_members")
    .select("workspace_id,role,can_edit_patients,full_app_access,active")
    .eq("user_id", userId)
    .eq("active", true);
  if (error) throw error;
  const memberships = data || [];
  if (memberships.length <= 1) return memberships[0] || null;

  const ranked = await Promise.all(memberships.map(async (membership: any) => {
    let patientCount = 0;
    try {
      const { count, error: countError } = await supabase
        .from("records")
        .select("entity_id", { count: "exact", head: true })
        .eq("workspace_id", membership.workspace_id)
        .eq("entity_type", "patients")
        .eq("deleted", false);
      if (!countError) patientCount = Number(count || 0);
    } catch {}
    return {
      membership,
      patientCount,
      cached: String(membership.workspace_id) === String(cachedWorkspaceId),
    };
  }));
  ranked.sort((a, b) => b.patientCount - a.patientCount || Number(b.cached) - Number(a.cached));
  return ranked[0]?.membership || memberships[0] || null;
}

export async function getOrthoDeviceId(userId: string): Promise<string> {
  const key = DEVICE_KEY_PREFIX + userId;
  const saved = await storage.secureGet(key, "");
  if (typeof saved === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(saved)) return saved;
  const created = Crypto.randomUUID();
  await storage.secureSet(key, created);
  return created;
}

/**
 * Links the already-authenticated local account to Supabase without making
 * local sign-in depend on network access. SQLite remains the offline authority.
 */
export async function linkOrthoLocalAccountToCloud(
  identity: LocalCloudIdentity,
  password: string,
): Promise<CloudLinkResult> {
  const email = identity.email.trim().toLowerCase();
  if (!ORTHO_SUPABASE_CONFIGURED) {
    await storage.secureSet(STATUS_KEY, "not_configured");
    return { status: "offline_or_unavailable", message: "Supabase is not configured for this build. Add the new project's URL and publishable key, then rebuild the app." };
  }
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    let cloudUser = sessionData.session?.user || null;
    if (cloudUser && String(cloudUser.email || "").toLowerCase() !== email) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      await supabase.auth.signOut();
      cloudUser = null;
    }
    if (!cloudUser) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      const signedIn = await supabase.auth.signInWithPassword({ email, password });
      if (signedIn.error || !signedIn.data.user) {
        const registered = await supabase.auth.signUp({
          email,
          password,
          options: { data: { display_name: identity.name } },
        });
        if (registered.error) throw registered.error;
        if (!registered.data.session || !registered.data.user) {
          await storage.secureSet(STATUS_KEY, "email_confirmation_required");
          return { status: "email_confirmation_required" };
        }
        cloudUser = registered.data.user;
      } else {
        cloudUser = signedIn.data.user;
      }
    }

    const deviceId = await getOrthoDeviceId(cloudUser.id);
    const cachedWorkspace = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
    if (cachedWorkspace) {
      await storage.secureSet(CUTOVER_KEY, true);
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, cloudUser.id);
    }

    await acceptOrthoWorkspaceInvitation();
    const membership = await getPreferredWorkspaceMembership(cloudUser.id, cachedWorkspace);
    applyCloudMembershipToLocalUser(email, membership);

    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && identity.role === "admin") {
      workspaceId = await createOrthoWorkspace("Ortho Logbook");
    }
    if (!workspaceId) {
      try { await acceptOrthoWorkspaceInvitation(); } catch {}
      const membershipRetry = await getPreferredWorkspaceMembership(cloudUser.id, cachedWorkspace);
      if (membershipRetry?.workspace_id) workspaceId = String(membershipRetry.workspace_id);
    }
    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: cloudUser.id };
    }

    await storage.secureSet(WORKSPACE_KEY, workspaceId);
    await storage.secureSet(CUTOVER_KEY, true);
    if (identity.role === "admin") await inviteExistingLocalUsers(workspaceId);
    const cloudRole = (membership?.role || identity.role) as OrthoRole;
    startOrthoCloudSync(workspaceId, deviceId, cloudRole, cloudUser.id);
    await storage.secureSet(STATUS_KEY, "connected");
    return { status: "connected", userId: cloudUser.id, workspaceId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[supabase-auth] cloud linking deferred; local account remains available:", message);
    await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
    return { status: "offline_or_unavailable", message };
  }
}
/** Resume an existing encrypted Supabase session when the app is reopened. */
export async function resumeOrthoCloudSession(identity: LocalCloudIdentity): Promise<CloudLinkResult> {
  if (!ORTHO_SUPABASE_CONFIGURED) {
    stopOrthoCloudSync();
    await storage.secureSet(STATUS_KEY, "not_configured");
    return { status: "offline_or_unavailable", message: "Supabase is not configured for this build." };
  }
  let sessionUser: any = null;
  let cachedWorkspace = "";
  let deviceId = "";
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    sessionUser = sessionData.session?.user || null;
    if (!sessionUser) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      const savedStatus = String(await storage.secureGet(STATUS_KEY, "") || "");
      if (savedStatus !== "email_confirmation_required") await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
      return { status: "offline_or_unavailable", message: "No saved Supabase session." };
    }
    if (String(sessionUser.email || "").toLowerCase() !== identity.email.trim().toLowerCase()) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      await supabase.auth.signOut();
      await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
      return { status: "offline_or_unavailable", message: "The saved cloud account does not match the local account." };
    }

    deviceId = await getOrthoDeviceId(sessionUser.id);
    cachedWorkspace = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
    // Resume the persistent queue immediately from cached workspace metadata.
    // If the phone is offline, the worker keeps retrying until connectivity returns.
    if (cachedWorkspace) {
      await storage.secureSet(CUTOVER_KEY, true);
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, sessionUser.id);
    }

    await acceptOrthoWorkspaceInvitation();
    const membership = await getPreferredWorkspaceMembership(sessionUser.id, cachedWorkspace);
    applyCloudMembershipToLocalUser(identity.email, membership);
    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && identity.role === "admin") workspaceId = await createOrthoWorkspace("Ortho Logbook");
    if (!workspaceId) {
      try { await acceptOrthoWorkspaceInvitation(); } catch {}
      const membershipRetry = await getPreferredWorkspaceMembership(sessionUser.id, cachedWorkspace);
      if (membershipRetry?.workspace_id) workspaceId = String(membershipRetry.workspace_id);
    }
    if (!workspaceId) {
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
      if (!cachedWorkspace) {
        stopOrthoCloudSync();
        await storage.secureRemove(WORKSPACE_KEY);
      }
      return { status: "waiting_for_admin_invitation", userId: sessionUser.id };
    }
    await storage.secureSet(WORKSPACE_KEY, workspaceId);
    await storage.secureSet(CUTOVER_KEY, true);
    if (identity.role === "admin") await inviteExistingLocalUsers(workspaceId);
    const cloudRole = (membership?.role || identity.role) as OrthoRole;
    startOrthoCloudSync(workspaceId, deviceId, cloudRole, sessionUser.id);
    await storage.secureSet(STATUS_KEY, "connected");
    return { status: "connected", userId: sessionUser.id, workspaceId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (cachedWorkspace && sessionUser?.id && deviceId) {
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, sessionUser.id);
    }
    console.warn("[supabase-auth] saved cloud session could not resume:", message);
    await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
    return { status: "offline_or_unavailable", message };
  }
}

function applyCloudMembershipToLocalUser(email: string, membership: any) {
  if (!membership) return;
  try {
    db.runSync(
      "UPDATE users SET role=?,can_edit_patients=?,full_app_access=? WHERE lower(email)=?",
      [
        membership.role,
        membership.can_edit_patients ? 1 : 0,
        membership.full_app_access ? 1 : 0,
        email.trim().toLowerCase(),
      ],
    );
  } catch (error) {
    console.warn("[supabase-auth] local role cache refresh deferred:", error);
  }
}

async function inviteExistingLocalUsers(workspaceId: string) {
  let pdfSharingPending = false;
  try {
    const [members, invitations] = await Promise.all([
      listOrthoWorkspaceMembers(workspaceId),
      listOrthoPendingInvitations(workspaceId),
    ]);
    const knownEmails = new Set<string>();
    const drive = await import("@/src/utils/storage/google-drive");

    for (const member of members) {
      const email = String(member.email || "").trim().toLowerCase();
      if (!email) continue;
      knownEmails.add(email);
      try {
        if (member.active) await drive.sharePatientImagePdfFolderWithEmail(email, member.role === "admin" || Boolean(member.can_edit_patients));
        else await drive.revokePatientImagePdfFolderAccess(email);
      } catch (driveError) {
        pdfSharingPending = true;
        console.warn("[supabase-auth] existing member patient-PDF permission refresh deferred:", driveError);
      }
    }
    for (const invitation of invitations) {
      const email = String(invitation.email || "").trim().toLowerCase();
      if (!email) continue;
      knownEmails.add(email);
      try {
        if (invitation.active) await drive.sharePatientImagePdfFolderWithEmail(email, invitation.role === "admin" || Boolean(invitation.can_edit_patients));
        else await drive.revokePatientImagePdfFolderAccess(email);
      } catch (driveError) {
        pdfSharingPending = true;
        console.warn("[supabase-auth] pending invitation patient-PDF permission refresh deferred:", driveError);
      }
    }

    const localUsers = db.getAllSync<any>(
      "SELECT email,role,can_edit_patients,full_app_access FROM users WHERE disabled=0 AND lower(role)!='admin' AND email IS NOT NULL AND trim(email)!=''",
    );
    for (const localUser of localUsers) {
      const email = String(localUser.email || "").trim().toLowerCase();
      if (!email || knownEmails.has(email)) continue;
      try {
        const canEditPatients = Number(localUser.can_edit_patients ?? 1) === 1;
        await inviteOrthoWorkspaceMemberByEmail({
          workspaceId,
          email,
          role: (localUser.role || "doctor") as OrthoRole,
          canEditPatients,
          fullAppAccess: Number(localUser.full_app_access ?? 0) === 1,
        });
        knownEmails.add(email);
        try {
          await drive.sharePatientImagePdfFolderWithEmail(email, localUser.role === "admin" || canEditPatients);
        } catch (driveError) {
          pdfSharingPending = true;
          console.warn("[supabase-auth] new member patient-PDF sharing deferred:", driveError);
        }
      } catch (error) {
        console.warn("[supabase-auth] existing local user invitation deferred:", error);
      }
    }
    await storage.secureSet(PDF_SHARING_PENDING_KEY, pdfSharingPending);
  } catch (error) {
    await storage.secureSet(PDF_SHARING_PENDING_KEY, true);
    console.warn("[supabase-auth] existing user reconciliation deferred:", error);
  }
}

export async function inviteOrthoLocalUser(input: {
  email: string;
  role: OrthoRole;
  canEditPatients?: boolean;
  fullAppAccess?: boolean;
}): Promise<{ pdfShared: boolean }> {
  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  await inviteOrthoWorkspaceMemberByEmail({
    workspaceId,
    email: input.email,
    role: input.role,
    canEditPatients: input.canEditPatients,
    fullAppAccess: input.fullAppAccess,
  });
  let pdfShared = true;
  try {
    const drive = await import("@/src/utils/storage/google-drive");
    await drive.sharePatientImagePdfFolderWithEmail(input.email, input.role === "admin" || Boolean(input.canEditPatients));
  } catch (driveError) {
    pdfShared = false;
    await storage.secureSet(PDF_SHARING_PENDING_KEY, true);
    console.warn("[supabase-auth] patient-PDF folder sharing deferred:", driveError);
  }
  return { pdfShared };
}

export async function signInOrthoCloudUser(email: string, password: string): Promise<{
  id: string; email: string; name: string; role: OrthoRole;
  canEditPatients: boolean; fullAppAccess: boolean;
}> {
  if (!ORTHO_SUPABASE_CONFIGURED) {
    throw new Error("Cloud sign-in is not configured. Build this app with your Supabase project URL and publishable key.");
  }
  const cleanEmail = email.trim().toLowerCase();
  let cloudUser: any = null;
  const signedIn = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
  if (!signedIn.error && signedIn.data.user) {
    cloudUser = signedIn.data.user;
  } else {
    const registered = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: { data: { display_name: cleanEmail } },
    });
    if (registered.error) throw new Error(registered.error.message);
    if (!registered.data.session || !registered.data.user) {
      throw new Error("A cloud account was created or already exists. Verify the email address, then sign in again.");
    }
    cloudUser = registered.data.user;
  }

  await acceptOrthoWorkspaceInvitation();
  const { data: membership, error: membershipError } = await supabase
    .from("workspace_members")
    .select("workspace_id,role,can_edit_patients,full_app_access,active")
    .eq("user_id", cloudUser.id)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  if (membershipError) throw membershipError;
  if (!membership) throw new Error("This account has not been invited to an Ortho Logbook workspace. Ask your administrator to invite this email.");
  const meta = cloudUser.user_metadata || {};
  return {
    id: cloudUser.id,
    email: String(cloudUser.email || cleanEmail).toLowerCase(),
    name: String(meta.display_name || meta.full_name || cleanEmail),
    role: membership.role as OrthoRole,
    canEditPatients: Boolean(membership.can_edit_patients),
    fullAppAccess: Boolean(membership.full_app_access),
  };
}

export async function updateOrthoLocalUserPermissions(input: {
  email: string;
  role: OrthoRole;
  canEditPatients: boolean;
  fullAppAccess: boolean;
}): Promise<{ active: boolean; pdfShared: boolean }> {
  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("No connected Ortho workspace. Open Settings → Connect Cloud Account first.");
  const active = await updateOrthoWorkspaceMemberPermissionsByEmail({
    workspaceId,
    email: input.email,
    role: input.role,
    canEditPatients: input.canEditPatients,
    fullAppAccess: input.fullAppAccess,
  });
  if (!active) {
    const drive = await import("@/src/utils/storage/google-drive");
    await drive.revokePatientImagePdfFolderAccess(input.email);
    return { active: false, pdfShared: true };
  }
  try {
    const drive = await import("@/src/utils/storage/google-drive");
    await drive.sharePatientImagePdfFolderWithEmail(input.email, input.role === "admin" || input.canEditPatients);
    return { active: true, pdfShared: true };
  } catch (error) {
    await storage.secureSet(PDF_SHARING_PENDING_KEY, true);
    console.warn("[supabase-auth] member permissions updated but patient-PDF sharing is pending:", error);
    return { active: true, pdfShared: false };
  }
}

export async function setOrthoLocalUserActive(email: string, active: boolean): Promise<void> {
  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  await setOrthoWorkspaceMemberActiveByEmail(workspaceId, email, active);
  if (!active) {
    try {
      const drive = await import("@/src/utils/storage/google-drive");
      await drive.revokePatientImagePdfFolderAccess(email);
    } catch (driveError) {
      throw new Error("Supabase access was disabled, but Google Drive patient-PDF access could not be revoked: " + String((driveError as any)?.message || driveError));
    }
  }
}

export async function resetOrthoCloudMemberPassword(email: string, password: string): Promise<void> {
  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  const { data, error } = await supabase.functions.invoke("reset-workspace-member-password", {
    body: { email: email.trim().toLowerCase(), password, workspaceId },
  });
  if (error) throw new Error(error.message);
  if (data?.error) throw new Error(String(data.error));
}

export async function logoutOrthoCloudSession(): Promise<void> {
  stopOrthoCloudSync();
  try { await supabase.auth.signOut(); } catch (error) {
    console.warn("[supabase-auth] local cloud sign-out could not reach the server:", error);
  }
  await storage.secureRemove(WORKSPACE_KEY);
  await storage.secureRemove(STATUS_KEY);
}


/**
 * Explicitly connects an existing local administrator to a separate Supabase
 * cloud identity. This avoids assuming the local/offline password is also the
 * cloud password. It never edits or deletes local SQLite accounts or records.
 */
export async function connectOrthoCloudAdminAccount(emailInput: string, password: string, localAdminName: string): Promise<{ workspaceId: string }> {
  const email = emailInput.trim().toLowerCase();
  if (!email || password.length < 6) throw new Error("Enter the cloud account email and password.");
  const { data: current } = await supabase.auth.getSession();
  if (current.session?.user?.email?.toLowerCase() !== email) {
    if (current.session) await supabase.auth.signOut();
    stopOrthoCloudSync();
    await storage.secureRemove(WORKSPACE_KEY);
  }
  const signedIn = await supabase.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.user) {
    throw new Error(signedIn.error?.message || "Could not sign in to the cloud account.");
  }
  const cloudUser = signedIn.data.user;
  // This screen is specifically for the clinic administrator bootstrap.
  // Invitation acceptance is handled by member sign-in flows; the first
  // administrator has no invitation and must not be blocked by that RPC.
  const { data: membership, error } = await supabase
    .from("workspace_members")
    .select("workspace_id,role,active")
    .eq("user_id", cloudUser.id)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (membership && membership.role !== "admin") {
    throw new Error("This cloud account is already a doctor or staff member. Use an administrator cloud account.");
  }
  const workspaceId = membership?.workspace_id
    ? String(membership.workspace_id)
    : await createOrthoWorkspace("Ortho Logbook");
  const deviceId = await getOrthoDeviceId(cloudUser.id);
  await storage.secureSet(WORKSPACE_KEY, workspaceId);
  await storage.secureSet(CUTOVER_KEY, true);
  await storage.secureSet(STATUS_KEY, "connected");
  await inviteExistingLocalUsers(workspaceId);
  startOrthoCloudSync(workspaceId, deviceId, "admin", cloudUser.id);
  return { workspaceId };
}
