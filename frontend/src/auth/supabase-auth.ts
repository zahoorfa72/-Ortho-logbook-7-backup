import * as Crypto from "expo-crypto";
import { db } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import { supabase, ORTHO_SUPABASE_CONFIGURED } from "@/src/lib/supabase";
import { createOrthoWorkspace, listOrthoWorkspaceMembers, listOrthoPendingInvitations, updateOrthoWorkspaceMemberPermissionsByEmail , inviteOrthoWorkspaceMemberByEmail, setOrthoWorkspaceMemberActiveByEmail } from "@/src/utils/sync/supabase-sync";
import { startOrthoCloudSync, stopOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";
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
  | { status: "offline_or_unavailable"; message: string; userId?: string };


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

/**
 * Distinguish a temporary Supabase/network outage from a genuinely revoked
 * refresh token. Supabase may return fetch errors, 429s or 5xx responses
 * while the locally persisted session is still valid. Those must never cause
 * the app to sign the user out or discard the cached workspace.
 */
function isTransientSupabaseFailure(error: any): boolean {
  const status = Number(error?.status ?? error?.statusCode ?? error?.cause?.status ?? 0);
  if (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500) return true;
  const message = String(error?.message || error || "");
  return error instanceof TypeError ||
    /network request failed|failed to fetch|fetch failed|load failed|network error|timed? ?out|timeout|temporarily unavailable|connection (?:lost|refused|reset)|socket hang up|econnreset|enotfound|eai_again/i.test(message);
}

function isInvalidSupabaseSession(error: any): boolean {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  const code = String(error?.code || error?.name || "").toLowerCase();
  const message = String(error?.message || error || "").toLowerCase();
  return status === 400 || status === 401 ||
    /invalid_refresh_token|refresh_token_not_found|session_not_found|invalid_grant|authsessionmissingerror/.test(code + " " + message);
}

/**
 * Return a server-verified Supabase user for this device. getSession() only
 * reads the persisted local session; it does not prove that the access token
 * is still valid. Verify it, refresh expired tokens, and only then fall back
 * to password sign-in. Network failures must preserve the saved session so
 * offline work is never signed out accidentally.
 */
async function ensureCloudUser(emailInput: string, password?: string): Promise<any> {
  const email = emailInput.trim().toLowerCase();
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw new Error("Could not read the saved Supabase session: " + sessionError.message);
  let current = sessionData.session?.user || null;

  if (current && String(current.email || "").trim().toLowerCase() !== email) {
    stopOrthoCloudSync();
    await storage.secureRemove(WORKSPACE_KEY);
    await supabase.auth.signOut();
    current = null;
  }

  if (current) {
    const verified = await supabase.auth.getUser();
    if (!verified.error && verified.data.user &&
        String(verified.data.user.email || "").trim().toLowerCase() === email) {
      return verified.data.user;
    }
    const verifyError = verified.error;
    if (verifyError && isTransientSupabaseFailure(verifyError)) {
      throw new Error("Supabase is temporarily unavailable (HTTP " + String(verifyError.status || "network") + "). Your saved cloud session, workspace and local data were preserved. Automatic sync will retry.");
    }

    const refreshed = await supabase.auth.refreshSession();
    if (!refreshed.error && refreshed.data.user &&
        String(refreshed.data.user.email || "").trim().toLowerCase() === email) {
      return refreshed.data.user;
    }
    if (refreshed.error && isTransientSupabaseFailure(refreshed.error)) {
      throw new Error("Supabase token refresh is temporarily unavailable. Your saved cloud session, workspace and local data were preserved. Automatic sync will retry.");
    }
    if (refreshed.error && !isInvalidSupabaseSession(refreshed.error)) {
      throw new Error("Supabase could not verify the saved session: " + refreshed.error.message + ". The session and local data were preserved for retry.");
    }
    // Only an explicit invalid/expired refresh token should clear auth state.
    await supabase.auth.signOut();
    current = null;
  }

  if (!password) throw new Error("Your Supabase session has expired. Sign in again while connected to the internet.");
  const signedIn = await supabase.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.user) {
    throw new Error(signedIn.error?.message || "Supabase sign-in did not return a user.");
  }
  return signedIn.data.user;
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
    const { data: previousSession } = await supabase.auth.getSession();
    if (previousSession.session?.user &&
        String(previousSession.session.user.email || "").trim().toLowerCase() !== email) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
    }
    const cloudUser = await ensureCloudUser(email, password);

    const deviceId = await getOrthoDeviceId(cloudUser.id);
    const cachedWorkspace = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
    // Never resume a cached workspace until the server confirms active membership.
    const membership = await getPreferredWorkspaceMembership(cloudUser.id, cachedWorkspace);
    applyCloudMembershipToLocalUser(email, membership);
    await syncOrthoProfileMetadata(email).catch((e) => console.warn("[supabase-auth] profile sync deferred:", e));

    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && cachedWorkspace) {
      // Membership could not be confirmed (token mid-refresh, flaky LTE).
      // Never wipe the cached workspace for a transient empty result: keep
      // syncing against it and let runSync re-verify live membership on
      // every pass. Only a workspace that was never cached goes to "waiting".
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, cloudUser.id);
      await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
      return { status: "offline_or_unavailable", message: "Cloud membership could not be confirmed. Local work continues; sync will retry.", userId: cloudUser.id };
    }
    if (!workspaceId && identity.role === "admin") {
      workspaceId = await createOrthoWorkspace("Ortho Logbook");
    }
    if (!workspaceId) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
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
    // If this device already has a valid Supabase session and a cached workspace,
    // keep the sync worker alive. runSync verifies live membership before it can
    // upload or download anything, then retries automatically when connectivity returns.
    try {
      const { data: savedSession } = await supabase.auth.getSession();
      const savedUser = savedSession.session?.user;
      const savedWorkspace = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
      if (savedUser?.id && String(savedUser.email || "").toLowerCase() === email && savedWorkspace) {
        const deviceId = await getOrthoDeviceId(savedUser.id);
        startOrthoCloudSync(savedWorkspace, deviceId, identity.role, savedUser.id);
      }
    } catch (resumeError) {
      console.warn("[supabase-auth] offline sync resume will retry later:", resumeError);
    }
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
    const { data: savedSession } = await supabase.auth.getSession();
    sessionUser = savedSession.session?.user || null;
    if (sessionUser) {
      // Restore the cached workspace and sync worker identifiers BEFORE
      // making any network verification call. If getUser/refreshSession hits
      // a temporary outage, the catch path can keep the existing worker alive
      // rather than stopping sync merely because auth verification timed out.
      cachedWorkspace = String(await storage.secureGet(WORKSPACE_KEY, "") || "");
      deviceId = await getOrthoDeviceId(sessionUser.id);
      sessionUser = await ensureCloudUser(identity.email);
    }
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
    // Cached workspace IDs are not authorization. Confirm current active membership first.
    const membership = await getPreferredWorkspaceMembership(sessionUser.id, cachedWorkspace);
    applyCloudMembershipToLocalUser(identity.email, membership);
    await syncOrthoProfileMetadata(identity.email).catch((e) => console.warn("[supabase-auth] profile sync deferred:", e));
    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && cachedWorkspace) {
      // Same transient-membership guard as linkOrthoLocalAccountToCloud: a
      // single empty result must not wipe the cached workspace and lock the
      // user out. Keep syncing against it; runSync re-verifies membership.
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, sessionUser.id);
      await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
      return { status: "offline_or_unavailable", message: "Cloud membership could not be confirmed. Local work continues; sync will retry.", userId: sessionUser.id };
    }
    if (!workspaceId && identity.role === "admin") workspaceId = await createOrthoWorkspace("Ortho Logbook");
    if (!workspaceId) {
      stopOrthoCloudSync();
      await storage.secureRemove(WORKSPACE_KEY);
      await storage.secureSet(STATUS_KEY, "waiting_for_admin_invitation");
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
    // A network failure is not a membership revocation. Preserve the cached
    // workspace and retry in the background; runSync checks active membership
    // with Supabase before it sends or applies any record.
    if (sessionUser?.id && deviceId && cachedWorkspace) {
      startOrthoCloudSync(cachedWorkspace, deviceId, identity.role, sessionUser.id);
    } else {
      stopOrthoCloudSync();
    }
    console.warn("[supabase-auth] saved cloud session could not resume; cached local data remains active:", message);
    await storage.secureSet(STATUS_KEY, "offline_or_unavailable");
    return { status: "offline_or_unavailable", message };
  }
}


function ensureProfileColumns() {
  for (const column of ["phone", "designation", "qualification", "profile_updated_at"]) {
    try { db.execSync(`ALTER TABLE users ADD COLUMN ${column} TEXT`); } catch {}
  }
}

/**
 * Profile setup sync (1.6.77): name/phone/designation/qualification live in
 * the local users row (offline + Drive backup) and in Supabase auth metadata
 * (same profile on web and Android). Newest profile_updated_at wins; an
 * offline edit therefore pushes on the next cloud resume instead of being
 * overwritten by the older cloud copy. Email/role are never changed here.
 */
export async function syncOrthoProfileMetadata(emailInput: string): Promise<void> {
  if (!ORTHO_SUPABASE_CONFIGURED) return;
  const email = emailInput.trim().toLowerCase();
  const { data } = await supabase.auth.getSession();
  const cloudUser: any = data.session?.user || null;
  if (!cloudUser || String(cloudUser.email || "").trim().toLowerCase() !== email) return;
  ensureProfileColumns();
  const local = db.getFirstSync<any>(
    "SELECT name,phone,designation,qualification,profile_updated_at FROM users WHERE lower(email)=? AND disabled=0 LIMIT 1",
    [email],
  );
  if (!local) return;
  const meta = cloudUser.user_metadata || {};
  const localAt = String(local.profile_updated_at || "");
  const cloudAt = String(meta.profile_updated_at || "");
  if (cloudAt && cloudAt > localAt) {
    db.runSync(
      "UPDATE users SET name=?,phone=?,designation=?,qualification=?,profile_updated_at=? WHERE lower(email)=? AND disabled=0",
      [
        String(meta.display_name || meta.full_name || local.name || email),
        String(meta.phone || "") || null,
        String(meta.designation || "") || null,
        String(meta.qualification || "") || null,
        cloudAt, email,
      ],
    );
    return;
  }
  if (!localAt || localAt === cloudAt) return;
  const { error } = await supabase.auth.updateUser({
    data: {
      display_name: local.name,
      full_name: local.name,
      phone: String(local.phone || ""),
      designation: String(local.designation || ""),
      qualification: String(local.qualification || ""),
      profile_updated_at: localAt,
    },
  });
  if (error) throw error;
}

function applyCloudMembershipToLocalUser(email: string, membership: any) {
  if (!membership) return;
  try {
    const previousSuppression = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value;
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      const canEdit = membership.can_edit_patients ? 1 : 0;
      const fullAccess = membership.full_app_access ? 1 : 0;
      db.runSync(
        "UPDATE users SET role=?,can_edit_patients=?,full_app_access=? WHERE lower(email)=? AND (COALESCE(role,'')<>? OR COALESCE(can_edit_patients,-1)<>? OR COALESCE(full_app_access,-1)<>?)",
        [membership.role, canEdit, fullAccess, email.trim().toLowerCase(), membership.role, canEdit, fullAccess],
      );
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed',?)", [previousSuppression === "1" ? "1" : "0"]);
    }
  } catch (error) {
    console.warn("[supabase-auth] local role cache refresh deferred:", error);
  }
}

async function inviteExistingLocalUsers(workspaceId: string) {
  try {
    const [members, invitations] = await Promise.all([
      listOrthoWorkspaceMembers(workspaceId),
      listOrthoPendingInvitations(workspaceId),
    ]);
    const knownEmails = new Set<string>();
    for (const member of members) {
      const email = String(member.email || "").trim().toLowerCase();
      if (email) knownEmails.add(email);
    }
    for (const invitation of invitations) {
      const email = String(invitation.email || "").trim().toLowerCase();
      if (email) knownEmails.add(email);
    }

    const localUsers = db.getAllSync<any>(
      "SELECT email,role,can_edit_patients,full_app_access FROM users WHERE disabled=0 AND lower(role)!='admin' AND email IS NOT NULL AND trim(email)!=''",
    );
    for (const localUser of localUsers) {
      const email = String(localUser.email || "").trim().toLowerCase();
      if (!email || knownEmails.has(email)) continue;
      try {
        await inviteOrthoWorkspaceMemberByEmail({
          workspaceId,
          email,
          role: (localUser.role || "doctor") as OrthoRole,
          canEditPatients: Number(localUser.can_edit_patients ?? 1) === 1,
          fullAppAccess: Number(localUser.full_app_access ?? 0) === 1,
        });
        knownEmails.add(email);
      } catch (error) {
        console.warn("[supabase-auth] existing local user invitation deferred:", error);
      }
    }
    // Google Drive is a single clinic account connected on each staff device.
    // Supabase membership does not create/revoke individual Drive permissions.
    await storage.secureSet(PDF_SHARING_PENDING_KEY, false);
  } catch (error) {
    console.warn("[supabase-auth] existing user reconciliation deferred:", error);
  }
}

export async function inviteOrthoLocalUser(input: {
  email: string;
  role: OrthoRole;
  canEditPatients?: boolean;
  fullAppAccess?: boolean;
  password?: string;
  displayName?: string;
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
  if (input.password) {
    const { data, error } = await supabase.functions.invoke("provision-ortho-invited-member", {
      body: {
        workspace_id: workspaceId,
        email: input.email.trim().toLowerCase(),
        password: input.password,
        display_name: input.displayName || input.email,
      },
    });
    if (error) {
      let detail = error.message || "Could not create the invited cloud account.";
      const context = (error as any).context;
      if (context && typeof context.clone === "function") {
        try {
          const payload = await context.clone().json();
          if (payload?.error) detail = String(payload.error);
        } catch {}
      }
      throw new Error(detail);
    }
    if (!data?.ok || !data?.user_id) {
      throw new Error(String(data?.error || "Supabase did not confirm creation of the invited login account."));
    }
  }
  // Staff use the clinic's shared Google identity on their own devices;
  // do not create per-email Drive folder permissions during a Supabase invite.
  await storage.secureSet(PDF_SHARING_PENDING_KEY, false);
  return { pdfShared: true };
}

export async function signInOrthoCloudUser(email: string, password: string): Promise<{
  id: string; email: string; name: string; role: OrthoRole;
  canEditPatients: boolean; fullAppAccess: boolean;
  phone: string; designation: string; qualification: string; profileUpdatedAt: string;
}> {
  if (!ORTHO_SUPABASE_CONFIGURED) {
    throw new Error("Cloud sign-in is not configured. Build this app with your Supabase project URL and publishable key.");
  }
  const cleanEmail = email.trim().toLowerCase();
  // A first-time login must always verify the password with Supabase; do not
  // accept an already-persisted session as a substitute for the credentials
  // entered on this login screen.
  const signedIn = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
  if (signedIn.error || !signedIn.data.user) {
    throw new Error(signedIn.error?.message || "Cloud sign-in failed. Ask your administrator to invite and provision this account.");
  }
  const cloudUser = signedIn.data.user;
  // Use the same deterministic workspace selection as cloud resume/sync.
  // An unordered LIMIT 1 could authenticate a member against an empty duplicate
  // workspace while the clinic's patient and inventory records live elsewhere.
  const membership = await getPreferredWorkspaceMembership(cloudUser.id);
  if (!membership) throw new Error("Your account is waiting for administrator approval. You can sign in again after the administrator approves your workspace access.");
  const meta = cloudUser.user_metadata || {};
  return {
    id: cloudUser.id,
    email: String(cloudUser.email || cleanEmail).toLowerCase(),
    name: String(meta.display_name || meta.full_name || cleanEmail),
    phone: String(meta.phone || ""), designation: String(meta.designation || ""),
    qualification: String(meta.qualification || ""), profileUpdatedAt: String(meta.profile_updated_at || ""),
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
  // Disabling or updating Supabase membership must not revoke or grant
  // Drive folder permissions: every staff device uses the clinic Google account.
  await storage.secureSet(PDF_SHARING_PENDING_KEY, false);
  return { active, pdfShared: true };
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

export async function deleteOrthoCloudMember(email: string): Promise<void> {
  const workspaceId = await resolveOrthoWorkspaceId();
  if (!workspaceId) throw new Error("The administrator must connect this device to the Ortho cloud workspace first.");
  const { data, error } = await supabase.functions.invoke("delete-workspace-member", {
    body: { email: email.trim().toLowerCase(), workspaceId },
  });
  if (error) {
    // supabase-js hides the function body behind a generic non-2xx message;
    // read the real reason from the response so admin sees it.
    let detail = "";
    try { detail = String((await (error as any).context?.json())?.error || ""); } catch { /* keep generic */ }
    throw new Error(detail || error.message);
  }
  if (data?.error) throw new Error(String(data.error));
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
  // This is an explicit account-connection screen, so verify the password
  // entered here even if another session is currently saved on the device.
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


export type AdminAccountSignupRequest = {
  id: string;
  email: string;
  display_name: string;
  status: "pending" | "approved" | "rejected" | "completed" | "expired";
  requested_at: string;
  expires_at: string;
};

export async function isClinicWorkspaceOwner(): Promise<boolean> {
  const { data, error } = await supabase.rpc("is_clinic_workspace_owner");
  if (error) throw new Error(error.message);
  return Boolean(data);
}

export async function listAdminAccountSignupRequests(): Promise<AdminAccountSignupRequest[]> {
  const { data, error } = await supabase.rpc("list_admin_account_requests");
  if (error) throw new Error(error.message);
  return Array.isArray(data) ? data as AdminAccountSignupRequest[] : [];
}

export async function reviewAdminAccountSignupRequest(
  requestId: string,
  decision: "approve" | "reject",
): Promise<string> {
  const { data, error } = await supabase.rpc("review_admin_account_request", {
    p_request_id: requestId,
    p_decision: decision,
  });
  if (error) throw new Error(error.message);
  return String(data || "");
}
