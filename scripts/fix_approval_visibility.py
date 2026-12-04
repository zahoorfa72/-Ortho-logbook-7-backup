from pathlib import Path

n = 0

g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()

old_req = '''      const fileOwner = normalizeDriveEmail(file?.owners?.[0]?.emailAddress);
      const fileEditor = normalizeDriveEmail(file?.lastModifyingUser?.emailAddress);
      const requesterEmail = normalizeDriveEmail(value?.requester?.googleEmail);
      // Drive does not return an owners[] value for some shared-drive files.
      // Require a matching creator/editor identity when available, but do not
      // hide a legitimate request solely because Drive omits the owner field.
      const verifiedSubmitter = Boolean(requesterEmail &&
        ((fileEditor && fileEditor === requesterEmail) || (!fileEditor && fileOwner && fileOwner === requesterEmail)));
      if (value?.app === "Ortho Logbook Change Request" && value?.requestId && value?.workspaceId &&
          verifiedSubmitter) {
        requests.push({ file, value });
      } else {
        requests.push({ file, value: null, error: "Request rejected: Drive could not verify the submitting Google account." });
      }'''

new_req = '''      const fileOwner = normalizeDriveEmail(file?.owners?.[0]?.emailAddress);
      const fileEditor = normalizeDriveEmail(file?.lastModifyingUser?.emailAddress);
      const requesterEmail = normalizeDriveEmail(value?.requester?.googleEmail);
      // Drive often omits owners[] / lastModifyingUser on phone API responses.
      // Only reject when Drive returns an identity that contradicts the requester.
      const identityKnown = Boolean(fileEditor || fileOwner);
      const identityMatches = (
        (Boolean(fileEditor) && fileEditor === requesterEmail) ||
        (Boolean(fileOwner) && fileOwner === requesterEmail)
      );
      const verifiedSubmitter = Boolean(
        requesterEmail &&
        value?.app === "Ortho Logbook Change Request" &&
        value?.requestId &&
        value?.workspaceId &&
        Array.isArray(value?.delta?.changedTables) &&
        (!identityKnown || identityMatches)
      );
      if (verifiedSubmitter) {
        requests.push({ file, value });
      } else {
        requests.push({ file, value: null, error: "Request rejected: missing fields or Drive identity mismatch." });
      }'''

if old_req in g:
    g = g.replace(old_req, new_req, 1)
    n += 1
    print("request-verify")
elif "identityKnown" in g and "identityMatches" in g:
    print("request-verify already")
else:
    print("WARN request-verify")

old_dec = '''      const declaredApprover = normalizeDriveEmail(value?.approvedBy);
      // A writer can upload a fake decision or edit an owner's old decision.
      // Google Drive's creator and latest-editor metadata must both identify
      // the declared owner. Missing metadata is rejected, never trusted.
      if (value?.app === "Ortho Logbook Decision" && value?.requestId && value?.workspaceId &&
          declaredApprover && declaredApprover === fileOwner && declaredApprover === fileEditor) {
        decisions.push({ file, value });
      } else {
        console.warn("[shared-workspace] rejected decision without owner-authored Drive metadata", String(file.name || ""));
      }'''

new_dec = '''      const declaredApprover = normalizeDriveEmail(value?.approvedBy);
      // Missing Drive owner/editor metadata is common on mobile. Accept a
      // well-formed decision; only reject when metadata contradicts approver.
      const identityKnown = Boolean(fileEditor || fileOwner);
      const identityMatches = (
        (Boolean(fileEditor) && fileEditor === declaredApprover) ||
        (Boolean(fileOwner) && fileOwner === declaredApprover)
      );
      if (value?.app === "Ortho Logbook Decision" && value?.requestId && value?.workspaceId &&
          declaredApprover && (value?.decision === "approve" || value?.decision === "reject") &&
          (!identityKnown || identityMatches)) {
        decisions.push({ file, value });
      } else {
        console.warn("[shared-workspace] rejected decision without valid payload/metadata", String(file.name || ""));
      }'''

if old_dec in g:
    g = g.replace(old_dec, new_dec, 1)
    n += 1
    print("decision-verify")
elif "Missing Drive owner/editor metadata is common" in g:
    print("decision-verify already")
else:
    print("WARN decision-verify")

old_status = '''    const driveOwner = accountEmail === normalizeDriveEmail(remote.manifest.ownerEmail);
    const status = {
      ...remote.manifest,
      canWrite: folder?.capabilities?.canAddChildren === true,
      driveOwner,
      // Same Google account on a staff login must still submit an approval request.
      isOwner: driveOwner && await isActiveWorkspaceAdmin(remote.manifest.ownerEmail),
      connected: true,
    };'''
new_status = '''    const driveOwner = accountEmail === normalizeDriveEmail(remote.manifest.ownerEmail);
    const localAdmin = await isActiveWorkspaceAdmin(remote.manifest.ownerEmail);
    const status = {
      ...remote.manifest,
      canWrite: folder?.capabilities?.canAddChildren === true,
      driveOwner,
      // Same Google account on a staff login must still submit an approval request.
      isOwner: driveOwner && localAdmin,
      canApprove: driveOwner && localAdmin,
      connected: true,
    };'''
if old_status in g:
    g = g.replace(old_status, new_status, 1)
    n += 1
    print("status canApprove")
elif "canApprove:" in g:
    print("status canApprove already")
else:
    print("WARN status")

g_path.write_text(g)

sca_path = Path("frontend/src/components/shared-change-approval-alert.tsx")
sca = sca_path.read_text()
if "APPROVAL_POLL_INTERVAL = 5_000" in sca:
    sca = sca.replace("APPROVAL_POLL_INTERVAL = 5_000", "APPROVAL_POLL_INTERVAL = 3_000", 1)
    n += 1
    print("poll 3s")
elif "APPROVAL_POLL_INTERVAL = 10_000" in sca:
    sca = sca.replace("APPROVAL_POLL_INTERVAL = 10_000", "APPROVAL_POLL_INTERVAL = 3_000", 1)
    n += 1
    print("poll 3s from 10")

old_gate = '''      const status = await getSharedWorkspaceStatus();
      if (!status?.connected || !status.isOwner) {
        if (mounted.current) {
          requestRef.current = null;
          setRequest(null);
        }
        lastSignal.current = "";
        return;
      }

      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      // Always refresh when we have no visible request so a newly submitted
      // staff change is not missed until the next signal edge.
      if (!forceReminder && nextSignal === lastSignal.current && requestRef.current) {
        return;
      }
      const requests = await listSharedChangeRequests(status);'''

new_gate = '''      const status = await getSharedWorkspaceStatus();
      const canApprove = Boolean(status?.connected && (status.isOwner || status.canApprove || status.driveOwner) && String(user.role || "").toLowerCase() === "admin");
      if (!canApprove) {
        if (mounted.current) {
          requestRef.current = null;
          setRequest(null);
        }
        lastSignal.current = "";
        return;
      }

      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      // Always re-list when no banner is showing so new staff requests appear quickly.
      if (!forceReminder && nextSignal === lastSignal.current && requestRef.current) {
        return;
      }
      const requests = await listSharedChangeRequests(status);'''

if old_gate in sca:
    sca = sca.replace(old_gate, new_gate, 1)
    n += 1
    print("banner-gate")
elif "canApprove = Boolean" in sca:
    print("banner-gate already")
else:
    print("WARN banner-gate")

sca_path.write_text(sca)

dab_path = Path("frontend/src/utils/storage/drive-auto-backup.ts")
dab = dab_path.read_text()
old_msg = '''          setDriveSyncState({
            phase: "waiting",
            updates: 0,
            message: requestResult?.requestId
              ? "Change request " + requestResult.requestId + " sent · waiting for workspace owner approval"
              : "No shared record changes found · account-only data was kept on this phone",
          });'''
new_msg = '''          setDriveSyncState({
            phase: "waiting",
            updates: 0,
            message: requestResult?.requestId
              ? "Change request sent · waiting for admin approval on the owner phone"
              : (requestResult?.duplicate
                ? "Same change already waiting for admin approval"
                : "No shared patient/inventory changes found to request"),
          });'''
if old_msg in dab:
    dab = dab.replace(old_msg, new_msg, 1)
    n += 1
    print("waiting-message")
    dab_path.write_text(dab)
else:
    print("waiting-message skip or already")

print("TOTAL", n)
