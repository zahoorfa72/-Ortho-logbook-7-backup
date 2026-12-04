import * as Crypto from "expo-crypto";
import { storage } from "@/src/utils/storage";
import { supabase } from "@/src/lib/supabase";
import { createOrthoWorkspace, registerOrthoDevice } from "@/src/utils/sync/supabase-sync";
import { startOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";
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
const DEVICE_KEY = "ortho_supabase_device_id_v1";

export async function getOrthoDeviceId(): Promise<string> {
  const saved = await storage.secureGet(DEVICE_KEY, "");
  if (typeof saved === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(saved)) return saved;
  const created = Crypto.randomUUID();
  await storage.secureSet(DEVICE_KEY, created);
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
  try {
    let cloudUser = (await supabase.auth.getUser()).data.user;
    if (!cloudUser || String(cloudUser.email || "").toLowerCase() !== email) {
      await supabase.auth.signOut();
      const signedIn = await supabase.auth.signInWithPassword({ email, password });
      if (signedIn.error || !signedIn.data.user) {
        const registered = await supabase.auth.signUp({
          email,
          password,
          options: { data: { display_name: identity.name } },
        });
        if (registered.error) throw registered.error;
        if (!registered.data.session || !registered.data.user) {
          return { status: "email_confirmation_required" };
        }
        cloudUser = registered.data.user;
      } else {
        cloudUser = signedIn.data.user;
      }
    }

    const { data: membership, error: membershipError } = await supabase
      .from("workspace_members")
      .select("workspace_id,role,active")
      .eq("user_id", cloudUser.id)
      .eq("active", true)
      .limit(1)
      .maybeSingle();
    if (membershipError) throw membershipError;

    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && identity.role === "admin") {
      workspaceId = await createOrthoWorkspace("Ortho Logbook");
    }
    if (!workspaceId) {
      return { status: "waiting_for_admin_invitation", userId: cloudUser.id };
    }

    const deviceId = await getOrthoDeviceId();
    await registerOrthoDevice({
      workspaceId,
      userId: cloudUser.id,
      deviceId,
      label: "Ortho Logbook mobile device",
    });
    await storage.secureSet(WORKSPACE_KEY, workspaceId);
    const cloudRole = (membership?.role || identity.role) as OrthoRole;
    startOrthoCloudSync(workspaceId, deviceId, cloudRole);
    return { status: "connected", userId: cloudUser.id, workspaceId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[supabase-auth] cloud linking deferred; local account remains available:", message);
    return { status: "offline_or_unavailable", message };
  }
}

/** Resume an existing encrypted Supabase session when the app is reopened. */
export async function resumeOrthoCloudSession(identity: LocalCloudIdentity): Promise<CloudLinkResult> {
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user || String(data.user.email || "").toLowerCase() !== identity.email.trim().toLowerCase()) {
      return { status: "offline_or_unavailable", message: "No matching saved cloud session." };
    }
    const cloudUser = data.user;
    const { data: membership, error: membershipError } = await supabase
      .from("workspace_members")
      .select("workspace_id,role,active")
      .eq("user_id", cloudUser.id)
      .eq("active", true)
      .limit(1)
      .maybeSingle();
    if (membershipError) throw membershipError;
    let workspaceId = membership?.workspace_id ? String(membership.workspace_id) : "";
    if (!workspaceId && identity.role === "admin") workspaceId = await createOrthoWorkspace("Ortho Logbook");
    if (!workspaceId) return { status: "waiting_for_admin_invitation", userId: cloudUser.id };
    const deviceId = await getOrthoDeviceId();
    await registerOrthoDevice({
      workspaceId,
      userId: cloudUser.id,
      deviceId,
      label: "Ortho Logbook mobile device",
    });
    await storage.secureSet(WORKSPACE_KEY, workspaceId);
    startOrthoCloudSync(workspaceId, deviceId, (membership?.role || identity.role) as OrthoRole);
    return { status: "connected", userId: cloudUser.id, workspaceId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[supabase-auth] saved cloud session could not resume:", message);
    return { status: "offline_or_unavailable", message };
  }
}
