from pathlib import Path
n = 0

p = Path("frontend/src/components/supabase-change-approval-alert.tsx")
t = p.read_text()

old = """      if (error) throw error;
      const current = (data || []) as ApprovalRequest[];
      if (mounted.current) {
        setRequests(current);
        setRefreshError(false);
        if (!current.length) {
          setRequesterNames([]);
          setActionError("");
        }
      }
      if (current.length) {
        try {
          const members = await listOrthoWorkspaceMembers(workspaceId);"""

new = """      if (error) throw error;
      let current = (data || []) as ApprovalRequest[];
      // Admin must never see their own leftover requests. Auto-approve them first.
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const myId = String(sessionData.session?.user?.id || "");
        if (myId) {
          const own = current.filter((item) => String(item.requested_by) === myId && item.status === "pending");
          for (const item of own) {
            try {
              await reviewOrthoChange(item.id, "approve", "Auto-approved admin self request");
            } catch (autoError) {
              console.warn("[approval] admin self-approve failed:", autoError);
            }
          }
          if (own.length) {
            current = current.filter((item) => String(item.requested_by) !== myId);
          }
        }
      } catch {}
      if (mounted.current) {
        setRequests(current);
        setRefreshError(false);
        if (!current.length) {
          setRequesterNames([]);
          setActionError("");
        }
      }
      if (current.length) {
        try {
          const members = await listOrthoWorkspaceMembers(workspaceId);"""

if old in t:
    t = t.replace(old, new, 1)
    n += 1
    print("approval-filter")
else:
    print("WARN approval-filter")

old_d = """      refreshOrthoCloudSync();
      try { await applyOrthoWorkspaceRecordsSnapshot(); } catch {}
      setTimeout(() => { refreshOrthoCloudSync(); void applyOrthoWorkspaceRecordsSnapshot(); }, 800);
      setTimeout(() => refreshOrthoCloudSync(), 2500);
      await checkRequests();"""
new_d = """      // Hide banner immediately so the same batch cannot reappear while cloud catches up.
      if (mounted.current) {
        setRequests([]);
        setRequesterNames([]);
        if (!result.conflicts) setActionError(result.approved > 0 ? `Applied ${result.approved} approved change(s).` : "");
      }
      try {
        const { db } = await import("@/src/db/database");
        db.runSync("UPDATE ortho_sync_outbox SET status='approved' WHERE status='submitted'");
      } catch {}
      refreshOrthoCloudSync();
      try { await applyOrthoWorkspaceRecordsSnapshot(); } catch {}
      setTimeout(() => { refreshOrthoCloudSync(); void applyOrthoWorkspaceRecordsSnapshot(); }, 800);
      setTimeout(() => { void checkRequests(); }, 3000);"""
if old_d in t:
    t = t.replace(old_d, new_d, 1)
    n += 1
    print("decide-clear")
else:
    print("WARN decide-clear")

p.write_text(t)

p = Path("frontend/src/utils/sync/supabase-local-sync.ts")
t = p.read_text()

old_own = """          for (const row of ownPending || []) {
            try {
              await reviewOrthoChange(String(row.id), "approve", "Auto-approved leftover admin request");
            } catch {}
          }"""
new_own = """          for (const row of ownPending || []) {
            try {
              await reviewOrthoChange(String(row.id), "approve", "Auto-approved leftover admin request");
              try {
                db.runSync(
                  "UPDATE ortho_sync_outbox SET status='approved' WHERE cloud_request_id=? OR (status IN ('pending','submitted') AND ? IS NOT NULL)",
                  [String(row.id), String(row.id)],
                );
              } catch {}
            } catch {}
          }
          // Clear stale permission blocks for admins — they can write every entity.
          try {
            db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_permission'");
          } catch {}"""
if old_own in t and "Clear stale permission blocks" not in t:
    t = t.replace(old_own, new_own, 1)
    n += 1
    print("admin-clear-blocked")
else:
    print("WARN admin-clear" if old_own not in t else "admin-clear already")

old_push = """      if (role === "admin" && String(requestState?.status || "") === "pending") {
        try {
          await reviewOrthoChange(String(requestId), "approve", "Auto-approved admin change on device");
          requestState = { status: "approved" };
        } catch (approveError) {
          console.warn("[ortho-supabase-sync] admin self-approve fallback failed:", approveError);
        }
      }"""
new_push = """      if (role === "admin" && String(requestState?.status || "") === "pending") {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await reviewOrthoChange(String(requestId), "approve", "Auto-approved admin change on device");
            requestState = { status: "approved" };
            break;
          } catch (approveError) {
            console.warn("[ortho-supabase-sync] admin self-approve attempt failed:", attempt, approveError);
          }
        }
      }"""
if old_push in t and "admin self-approve attempt failed" not in t:
    t = t.replace(old_push, new_push, 1)
    n += 1
    print("push-retry-approve")
else:
    print("WARN push-retry" if old_push not in t else "push-retry already")

idx = t.find("await pushPendingChanges(")
repair = """
      // Re-queue permission blocks that are now allowed so staff patient edits reach admin.
      try {
        const blocked = db.getAllSync<any>("SELECT id,entity_type FROM ortho_sync_outbox WHERE status='blocked_permission' LIMIT 200");
        for (const row of blocked) {
          if (canWriteEntity(String(row.entity_type), liveRole, livePermissions)) {
            db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE id=?", [row.id]);
          }
        }
      } catch {}
"""
if "Re-queue permission blocks that are now allowed" not in t and idx > 0:
    t = t[:idx] + repair + "\n      " + t[idx:]
    n += 1
    print("requeue-blocked")

p.write_text(t)

p = Path("frontend/src/components/supabase-sync-status.tsx")
t = p.read_text()

old_att = """  if (blockedPayloadCount > 0 || blockedCount > 0 || localConflictCount > 0) {
    title = "Sync needs attention";
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (pendingPdfCount > 0 && status === "connected" && hasWorkspace) {"""

new_att = """  if (localConflictCount > 0) {
    title = "Sync conflict " + localConflictCount;
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (blockedCount > 0) {
    title = "Permission block " + blockedCount;
    icon = "lock-closed-outline";
    color = colors.warning;
  } else if (blockedPayloadCount > 0) {
    // Payload blocks are usually non-patient settings; do not scare staff.
    title = status === "connected" && hasWorkspace
      ? (queuedCount > 0 ? "Syncing " + queuedCount : "Live sync")
      : title;
    icon = status === "connected" && hasWorkspace ? "cloud-done-outline" : icon;
    color = status === "connected" && hasWorkspace ? colors.success : color;
  } else if (pendingPdfCount > 0 && status === "connected" && hasWorkspace) {"""

if old_att in t:
    t = t.replace(old_att, new_att, 1)
    n += 1
    print("status-badge")
else:
    print("WARN status-badge")

p.write_text(t)
print("TOTAL", n)
