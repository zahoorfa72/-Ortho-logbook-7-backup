import { supabase } from "@/src/lib/supabase";

export type OrthoRole = "admin" | "doctor" | "staff";
export type OrthoOperation = "upsert" | "delete";
export type CloudChange = {
  id: number;
  workspace_id: string;
  request_id: string;
  entity_type: string;
  entity_id: string;
  operation: OrthoOperation;
  version: number;
  payload: Record<string, unknown>;
  changed_by: string;
  approved_by: string;
  created_at: string;
};

function unwrap<T>(data: T, error: { message?: string } | null): T {
  if (error) throw new Error(error.message || "Supabase request failed.");
  return data;
}

export async function getCurrentCloudUserId(): Promise<string | null> {
  const { data, error } = await supabase.auth.getUser();
  if (error) throw new Error(error.message);
  return data.user?.id ?? null;
}

export async function createOrthoWorkspace(name = "Ortho Logbook"): Promise<string> {
  const { data, error } = await supabase.rpc("create_workspace", { p_name: name });
  return String(unwrap(data, error));
}

export type OrthoWorkspaceMember = {
  user_id: string;
  email: string;
  display_name: string;
  role: OrthoRole;
  can_edit_patients: boolean;
  full_app_access: boolean;
  active: boolean;
  created_at: string;
};

export async function listOrthoWorkspaceMembers(workspaceId: string): Promise<OrthoWorkspaceMember[]> {
  const { data, error } = await supabase.rpc("list_workspace_members", { p_workspace_id: workspaceId });
  return unwrap((data ?? []) as OrthoWorkspaceMember[], error);
}

export async function listOrthoPendingInvitations(workspaceId: string): Promise<{
  id: string; email: string; role: OrthoRole; can_edit_patients: boolean; full_app_access: boolean; active: boolean; approved: boolean; created_at: string;
}[]> {
  const { data, error } = await supabase
    .from("workspace_invitations")
    .select("id,email,role,can_edit_patients,full_app_access,active,approved,created_at")
    .eq("workspace_id", workspaceId)
    .is("accepted_at", null)
    .order("created_at", { ascending: true });
  return unwrap((data ?? []) as { id: string; email: string; role: OrthoRole; can_edit_patients: boolean; full_app_access: boolean; active: boolean; approved: boolean; created_at: string }[], error);
}

export async function addOrthoWorkspaceMember(input: {
  workspaceId: string;
  userId: string;
  role: OrthoRole;
  canEditPatients?: boolean;
  fullAppAccess?: boolean;
}): Promise<void> {
  const { error } = await supabase.rpc("add_workspace_member", {
    p_workspace_id: input.workspaceId,
    p_user_id: input.userId,
    p_role: input.role,
    p_can_edit_patients: Boolean(input.canEditPatients),
    p_full_app_access: Boolean(input.fullAppAccess),
  });
  if (error) throw new Error(error.message);
}

export async function inviteOrthoWorkspaceMemberByEmail(input: {
  workspaceId: string;
  email: string;
  role: OrthoRole;
  canEditPatients?: boolean;
  fullAppAccess?: boolean;
}): Promise<string> {
  const { data, error } = await supabase.rpc("invite_workspace_member_by_email", {
    p_workspace_id: input.workspaceId,
    p_email: input.email.trim().toLowerCase(),
    p_role: input.role,
    p_can_edit_patients: Boolean(input.canEditPatients),
    p_full_app_access: Boolean(input.fullAppAccess),
  });
  return String(unwrap(data, error));
}

export async function updateOrthoWorkspaceMemberPermissionsByEmail(input: {
  workspaceId: string;
  email: string;
  role: OrthoRole;
  canEditPatients: boolean;
  fullAppAccess: boolean;
}): Promise<boolean> {
  const { data, error } = await supabase.rpc("update_workspace_member_permissions_by_email", {
    p_workspace_id: input.workspaceId,
    p_email: input.email,
    p_role: input.role,
    p_can_edit_patients: input.canEditPatients,
    p_full_app_access: input.fullAppAccess,
  });
  if (error) throw error;
  return Boolean(data);
}

export async function setOrthoWorkspaceMemberActiveByEmail(
  workspaceId: string,
  email: string,
  active: boolean,
): Promise<void> {
  const { error } = await supabase.rpc("set_workspace_member_active_by_email", {
    p_workspace_id: workspaceId,
    p_email: email.trim().toLowerCase(),
    p_active: active,
  });
  if (error) throw new Error(error.message);
}

export async function approveOrthoWorkspaceInvitation(invitationId: string): Promise<string> {
  const { data, error } = await supabase.rpc("approve_workspace_invitation", {
    p_invitation_id: invitationId,
  });
  if (error) throw new Error(error.message);
  return String(data);
}

export async function acceptOrthoWorkspaceInvitation(): Promise<string | null> {
  // Kept for backwards compatibility with older call sites. The server now
  // rejects self-acceptance; only an administrator can approve membership.
  const { data, error } = await supabase.rpc("accept_workspace_invitation");
  if (error) throw new Error(error.message);
  return data ? String(data) : null;
}

export async function removeOrthoWorkspaceMember(workspaceId: string, userId: string): Promise<void> {
  const { error } = await supabase.rpc("remove_workspace_member", {
    p_workspace_id: workspaceId,
    p_user_id: userId,
  });
  if (error) throw new Error(error.message);
}

export async function registerOrthoDevice(input: {
  workspaceId: string;
  userId: string;
  deviceId: string;
  label: string;
  googleEmail?: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  const base = {
    id: input.deviceId,
    workspace_id: input.workspaceId,
    user_id: input.userId,
    device_label: input.label,
    last_seen_at: now,
  };
  const { error } = await supabase.from("devices").upsert({
    ...base,
    google_connected: Boolean(input.googleEmail),
    google_email: input.googleEmail || null,
    google_checked_at: now,
  }, { onConflict: "id" });
  if (!error) return;
  // Before the google-status migration is applied live, keep presence
  // working with the original columns instead of failing sync.
  if (/google_connected|google_email|google_checked_at|column/i.test(error.message || "")) {
    const retry = await supabase.from("devices").upsert(base, { onConflict: "id" });
    if (!retry.error) return;
    throw new Error(retry.error.message);
  }
  throw new Error(error.message);
}

export type OrthoDeviceStatus = {
  user_id: string;
  last_seen_at: string;
  google_connected?: boolean | null;
  google_email?: string | null;
  google_checked_at?: string | null;
};

export async function listOrthoDeviceStatus(workspaceId: string): Promise<OrthoDeviceStatus[]> {
  const full = await supabase.from("devices")
    .select("user_id,last_seen_at,google_connected,google_email,google_checked_at")
    .eq("workspace_id", workspaceId)
    .order("last_seen_at", { ascending: false });
  if (!full.error) return (full.data ?? []) as OrthoDeviceStatus[];
  const basic = await supabase.from("devices")
    .select("user_id,last_seen_at")
    .eq("workspace_id", workspaceId)
    .order("last_seen_at", { ascending: false });
  return unwrap((basic.data ?? []) as OrthoDeviceStatus[], basic.error);
}

export async function submitOrthoChange(input: {
  workspaceId: string;
  deviceId: string;
  entityType: string;
  entityId: string;
  operation: OrthoOperation;
  payload: Record<string, unknown>;
  baseVersion?: number;
  idempotencyKey?: string;
}): Promise<string> {
  const { data, error } = await supabase.rpc("submit_change_request", {
    p_workspace_id: input.workspaceId,
    p_device_id: input.deviceId,
    p_entity_type: input.entityType,
    p_entity_id: input.entityId,
    p_operation: input.operation,
    p_payload: input.payload,
    p_base_version: input.baseVersion ?? 0,
    p_idempotency_key: input.idempotencyKey ?? null,
  });
  return String(unwrap(data, error));
}

export async function reviewOrthoChange(
  requestId: string,
  decision: "approve" | "decline",
  note?: string,
): Promise<{ status: string; event_id?: number; version?: number }> {
  const { data, error } = await supabase.rpc("review_change_request", {
    p_request_id: requestId,
    p_decision: decision,
    p_note: note ?? null,
  });
  return unwrap(data as { status: string; event_id?: number; version?: number }, error);
}

export async function reviewAllOrthoChanges(
  workspaceId: string,
  decision: "approve" | "decline",
  note?: string,
): Promise<{ total: number; approved: number; declined: number; conflicts: number }> {
  const { data, error } = await supabase.rpc("review_all_pending_change_requests", {
    p_workspace_id: workspaceId,
    p_decision: decision,
    p_note: note ?? null,
  });
  return unwrap(data as { total: number; approved: number; declined: number; conflicts: number }, error);
}

export async function pullApprovedOrthoChanges(
  workspaceId: string,
  afterEventId: number,
  limit = 500,
): Promise<CloudChange[]> {
  const { data, error } = await supabase.rpc("get_changes", {
    p_workspace_id: workspaceId,
    p_after_event_id: afterEventId,
    p_limit: Math.min(Math.max(limit, 1), 1000),
  });
  return unwrap((data ?? []) as CloudChange[], error);
}

export async function saveOrthoSyncCursor(
  workspaceId: string,
  deviceId: string,
  eventId: number,
): Promise<void> {
  const { error } = await supabase.rpc("save_sync_cursor", {
    p_workspace_id: workspaceId,
    p_device_id: deviceId,
    p_event_id: eventId,
  });
  if (error) throw new Error(error.message);
}

// Drive holds the permanent copy of all app data; Supabase is the sync
// postbox. Ask the server to blank duplicated change payloads that every
// recently-active device has acknowledged (30-day grace server-side).
// Best-effort: before the purge migration is applied live this RPC does
// not exist and the error is ignored.
export async function purgeAckedOrthoChangePayloads(workspaceId: string): Promise<void> {
  try {
    await supabase.rpc("purge_acked_change_payloads", { p_workspace_id: workspaceId });
  } catch {}
}

let approvedChannelSequence = 0;

// Whether the approved-changes realtime channel is known dead (its last
// subscribe outcome was anything other than SUBSCRIBED). The status pill
// can read this via isOrthoRealtimeDead(): a dead channel degrades silently
// to the 30 s poll, so the pill needs a signal instead of showing "Live sync".
let orthoRealtimeDead = false;

export function isOrthoRealtimeDead(): boolean {
  return orthoRealtimeDead;
}

export function subscribeToOrthoApprovedChanges(
  workspaceId: string,
  onChange: (event: CloudChange) => void,
): () => void {
  // supabase.channel() returns the EXISTING channel when the topic already
  // exists, so restarting sync (foreground resume racing a role change)
  // used to attach a second .on() binding to the same channel: every
  // approved change then fired the sync pass twice. Give each subscription
  // attempt its own topic — including every resubscribe after a failure,
  // which previously reused the topic of the channel being removed and
  // could land its binding on the stale channel object. The previous
  // unsubscribe still removes the old channel.
  // A dead channel used to fail silently and degrade to the 30s poll with
  // no signal at all. Anything other than SUBSCRIBED marks the channel
  // dead (console warning + isOrthoRealtimeDead() for the status pill);
  // a later SUBSCRIBED clears it. Re-subscribing on
  // TIMED_OUT/CLOSED/CHANNEL_ERROR keeps realtime alive.
  // `current` always points at the live channel, so the returned cleanup
  // removes whichever subscription is active, including a retry.
  let current: ReturnType<typeof supabase.channel> | null = null;
  const subscribeOnce = (): ReturnType<typeof supabase.channel> => {
    const topic = "ortho-approved-" + workspaceId + ":" + String(++approvedChannelSequence);
    const ch = supabase
      .channel(topic)
      .on("postgres_changes", {
        event: "INSERT",
        schema: "ortho_logbook",
        table: "change_events",
        filter: "workspace_id=eq." + workspaceId,
      }, (payload) => onChange(payload.new as CloudChange))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          orthoRealtimeDead = false;
          return;
        }
        orthoRealtimeDead = true;
        console.warn("[ortho-supabase-sync] realtime channel dead (" + status + "); live updates fall back to the poll");
        if (status === "TIMED_OUT" || status === "CLOSED" || status === "CHANNEL_ERROR") {
          console.warn("[ortho-supabase-sync] realtime channel " + status + "; resubscribing");
          void supabase.removeChannel(ch);
          if (current === ch) current = subscribeOnce();
        }
      });
    return ch;
  };
  current = subscribeOnce();
  return () => { if (current) void supabase.removeChannel(current); current = null; };
}
