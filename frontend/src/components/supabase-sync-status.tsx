import React, { useCallback, useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { db } from "@/src/db/database";

type CloudStatus = "connected" | "email_confirmation_required" | "waiting_for_admin_invitation" | "offline_or_unavailable" | "";

export function SupabaseSyncStatus() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const [status, setStatus] = useState<CloudStatus>("");
  const [hasWorkspace, setHasWorkspace] = useState(false);
  const [localConflictCount, setLocalConflictCount] = useState(0);
  const [blockedCount, setBlockedCount] = useState(0);
  const [blockedPayloadCount, setBlockedPayloadCount] = useState(0);
  const [queuedCount, setQueuedCount] = useState(0);
  const [pdfSharingPending, setPdfSharingPending] = useState(false);

  const refresh = useCallback(async () => {
    if (!user) { setStatus(""); setHasWorkspace(false); return; }
    const [savedStatus, workspaceId] = await Promise.all([
      storage.secureGet("ortho_supabase_status_v1", ""),
      storage.secureGet("ortho_supabase_workspace_id_v1", ""),
    ]);
    setStatus(String(savedStatus || "") as CloudStatus);
    setHasWorkspace(Boolean(workspaceId));
    const conflictRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_conflicts WHERE resolved_at IS NULL");
    const blockedRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='blocked_permission'");
    const blockedPayloadRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='blocked_payload'");
    const queuedRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status IN ('pending','submitted')");
    setLocalConflictCount(Number(conflictRow?.count || 0));
    setBlockedCount(Number(blockedRow?.count || 0));
    setBlockedPayloadCount(Number(blockedPayloadRow?.count || 0));
    setQueuedCount(Number(queuedRow?.count || 0));
    setPdfSharingPending(Boolean(await storage.secureGet("ortho_supabase_pdf_sharing_pending_v1", false)));
  }, [user?.id]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 5_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") void refresh();
    });
    return () => { clearInterval(timer); subscription.remove(); };
  }, [refresh]);

  if (!user) return null;
  let message = "Cloud sync is not linked yet. Connect to the internet and sign in to connect this phone.";
  let icon = "cloud-offline-outline";
  let color = colors.muted;
  if (status === "connected" && hasWorkspace) {
    message = "Supabase live sync is active. Google Drive is used for backups and patient image PDFs.";
    icon = "cloud-done-outline";
    color = colors.success;
  } else if (status === "email_confirmation_required") {
    message = "Verify the Supabase account email, then sign in again to enable live sync.";
    icon = "mail-unread-outline";
    color = colors.warning;
  } else if (status === "waiting_for_admin_invitation") {
    message = "This account is waiting for an Ortho workspace invitation from the administrator.";
    icon = "people-outline";
    color = colors.warning;
  } else if (status === "offline_or_unavailable" && hasWorkspace) {
    message = "Offline: changes remain saved on this phone and are queued for Supabase when internet returns.";
    icon = "cloud-offline-outline";
    color = colors.warning;
  } else if (status === "offline_or_unavailable") {
    message = "Offline mode is available. Cloud sync will connect after an online sign-in.";
    icon = "cloud-offline-outline";
    color = colors.warning;
  }

  if (blockedPayloadCount > 0) {
    message = blockedPayloadCount + " local change(s) were held back because they contain credentials, local file paths or oversized data. Local records are preserved."; 
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (blockedCount > 0) {
    message = blockedCount + " local change(s) are blocked by workspace permissions. Ask the administrator to review your access.";
    icon = "lock-closed-outline";
    color = colors.warning;
  } else if (localConflictCount > 0) {
    message = localConflictCount + " local record conflict(s) are being preserved for review. Do not delete app data.";
    icon = "alert-circle-outline";
    color = colors.warning;
  }

  if (pdfSharingPending && status === "connected" && hasWorkspace && blockedPayloadCount === 0 && blockedCount === 0 && localConflictCount === 0) {
    message = "Supabase live sync is connected, but patient-image PDF sharing needs attention. Connect the administrator Google Drive and sign in again to retry folder access."; 
    icon = "folder-open-outline";
    color = colors.warning;
  } else if (queuedCount > 0 && status === "connected" && hasWorkspace && localConflictCount === 0 && blockedCount === 0 && blockedPayloadCount === 0) {
    message = queuedCount + " local change(s) are waiting to sync or for administrator approval.";
    icon = "cloud-upload-outline";
    color = colors.brandPrimary;
  }

  return (
    <View style={{ marginHorizontal: spacing.md, marginTop: spacing.xs, marginBottom: spacing.xs, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSecondary, flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
      <Ionicons name={icon as any} size={18} color={color} />
      <Text style={{ flex: 1, color: colors.onSurface, fontFamily: fontFamily.medium, fontSize: fontSize.xs }}>{message}</Text>
    </View>
  );
}
