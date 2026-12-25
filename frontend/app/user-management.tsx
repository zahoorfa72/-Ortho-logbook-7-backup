import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Modal, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAwareScrollView } from "@/src/components/keyboard";

import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { useToast } from "@/src/components/toast";
import { useAuth } from "@/src/auth/AuthContext";
import {
  inviteOrthoLocalUser, setOrthoLocalUserActive, updateOrthoLocalUserPermissions,
  resetOrthoCloudMemberPassword, deleteOrthoCloudMember, resolveOrthoWorkspaceId,
  isClinicWorkspaceOwner, listAdminAccountSignupRequests, reviewAdminAccountSignupRequest,
} from "@/src/auth/supabase-auth";
import { approveOrthoWorkspaceInvitation, listOrthoDeviceStatus, listOrthoPendingInvitations, listOrthoWorkspaceMembers } from "@/src/utils/sync/supabase-sync";
import { api } from "@/src/api/client";
import { presenceLabel } from "@/src/utils/presence-logic";
import { DOCTOR_SPECIALTIES, normalizeSpecialties, specialtyLabel } from "@/src/department/dept-logic";
import { listDoctorSpecialties, setDoctorSpecialties } from "@/src/department/dept-store";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

type User = {
  id: string;
  email: string;
  name: string;
  role: string;
  canEditPatients: boolean;
  fullAppAccess?: boolean;
  disabled: number;
  recoveryCode?: string;
  createdAt?: string;
};

export default function UserManagement() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { user } = useAuth();
  const qc = useQueryClient();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("doctor");
  const [resetTarget, setResetTarget] = useState<User | null>(null);
  const [resetPwd, setResetPwd] = useState("");
  const [resetPwd2, setResetPwd2] = useState("");
  const [cloudWorkspaceId, setCloudWorkspaceId] = useState("");
  const [presenceNow, setPresenceNow] = useState(() => Date.now());
  const [specialties, setSpecialties] = useState(() => listDoctorSpecialties());
  useEffect(() => {
    const timer = setInterval(() => setPresenceNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // The workspace id is stable for a signed-in admin. Resolve it once when
  // this screen opens; re-resolving it every 3 seconds meant a SecureStore
  // read + getSession + workspace_members query (and a records COUNT per
  // membership when there is more than one) on a permanent timer, for as
  // long as the screen stayed mounted. Mutations below already invalidate
  // the cloud queries, so no polling is needed to see new members.
  useEffect(() => {
    let active = true;
    void resolveOrthoWorkspaceId().then((value) => {
      if (active) setCloudWorkspaceId(value || "");
    }).catch(() => {
      if (active) setCloudWorkspaceId("");
    });
    return () => { active = false; };
  }, [user?.id]);

  const cloudMembersQuery = useQuery({
    queryKey: ["ortho-cloud-members", cloudWorkspaceId],
    queryFn: () => listOrthoWorkspaceMembers(cloudWorkspaceId),
    enabled: user?.role === "admin" && Boolean(cloudWorkspaceId),
    staleTime: 30_000,
  });
  const deviceStatusQuery = useQuery({
    queryKey: ["ortho-device-status", cloudWorkspaceId],
    queryFn: () => listOrthoDeviceStatus(cloudWorkspaceId),
    enabled: user?.role === "admin" && Boolean(cloudWorkspaceId),
    refetchInterval: 15_000,
  });
  const cloudInvitationsQuery = useQuery({
    queryKey: ["ortho-cloud-invitations", cloudWorkspaceId],
    queryFn: () => listOrthoPendingInvitations(cloudWorkspaceId),
    enabled: user?.role === "admin" && Boolean(cloudWorkspaceId),
    staleTime: 30_000,
  });

  // Only the original clinic-workspace creator can see or approve requests to
  // create another admin account. The server repeats this ownership check.
  const clinicOwnerQuery = useQuery({
    queryKey: ["ortho-clinic-workspace-owner"],
    queryFn: isClinicWorkspaceOwner,
    enabled: user?.role === "admin",
    staleTime: 30_000,
  });
  const adminSignupRequestsQuery = useQuery({
    queryKey: ["ortho-admin-signup-requests"],
    queryFn: listAdminAccountSignupRequests,
    enabled: user?.role === "admin" && clinicOwnerQuery.data === true,
    refetchInterval: 15_000,
  });
  const reviewAdminSignup = useMutation({
    mutationFn: (input: { requestId: string; decision: "approve" | "reject" }) =>
      reviewAdminAccountSignupRequest(input.requestId, input.decision),
    onSuccess: (status, input) => {
      qc.invalidateQueries({ queryKey: ["ortho-admin-signup-requests"] });
      toast(
        status === "approved"
          ? "Administrator request approved. The applicant can now request their Supabase OTP."
          : status === "expired"
            ? "This administrator request had expired."
            : "Administrator request declined. No OTP can be sent for it.",
        status === "approved" ? "success" : "info",
      );
    },
    onError: (error: any) => toast(error?.message || "Could not review administrator request.", "error"),
  });

  const { data = [], isLoading } = useQuery({
    queryKey: ["users"],
    queryFn: () => api.get<User[]>("/users"),
    enabled: user?.role === "admin",
  });

  const add = useMutation({
    mutationFn: async () => {
      // Provision the Supabase Auth identity first. Never create a local-only
      // account and report success when the cloud login was not created.
      const invitation = await inviteOrthoLocalUser({
        email, role: role as "doctor" | "staff", canEditPatients: true, fullAppAccess: false,
        password, displayName: name,
      });
      // The local/offline account is created only after the cloud Auth account
      // and pending invitation have both been saved successfully.
      const result = await api.post("/users", { name, email, password, role, canEditPatients: true, fullAppAccess: false });
      return { result, pdfShared: invitation.pdfShared };
    },
    onSuccess: (outcome) => {
      setName(""); setEmail(""); setPassword(""); setRole("doctor");
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      toast(
        outcome.pdfShared
          ? "Cloud login created and invitation saved. Approve access to let the user enter the workspace."
          : "Cloud login created and invitation saved. Patient-PDF folder sharing is pending.",
        outcome.pdfShared ? "success" : "error",
      );
    },
    onError: (e: any) => toast(e?.message || "Cloud account setup failed. No local user was created; retry after fixing the error.", "error"),
  });


  const deleteUser = useMutation({
    mutationFn: async (u: User) => {
      if (cloudWorkspaceId) await deleteOrthoCloudMember(u.email);
      await api.del("/users/" + u.id);
      return u;
    },
    onSuccess: (u) => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      toast(`Deleted ${u.name || u.email}.`, "success");
    },
    onError: (error: any) => toast(error?.message || "Could not delete user.", "error"),
  });

  const toggleDisabled = useMutation({

    mutationFn: async (u: User) => {
      const disabled = !u.disabled;
      const result = await api.put("/users/" + u.id, { ...u, disabled });
      try {
        if (disabled) {
          await setOrthoLocalUserActive(u.email, false);
        } else {
          await setOrthoLocalUserActive(u.email, true);
        }
        return { result, cloudSynced: true, cloudError: "" };
      } catch (error: any) {
        return { result, cloudSynced: false, cloudError: String(error?.message || error || "Cloud permission update failed.") };
      }
    },
    onSuccess: (outcome) => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      if (outcome.cloudError) toast("Access update needs attention: " + outcome.cloudError, "error");
      else toast("User access updated.", "success");
    },
    onError: (e: any) => toast(e?.message || "Could not update user.", "error"),
  });

  const toggleFullApp = useMutation({
    mutationFn: async (u: User) => {
      const fullAppAccess = !u.fullAppAccess;
      const result = await api.put("/users/" + u.id, { ...u, fullAppAccess });
      if (u.disabled) return { result, cloudSynced: true, cloudError: "" };
      try {
        const cloud = await updateOrthoLocalUserPermissions({
          email: u.email, role: u.role as "admin" | "doctor" | "staff",
          canEditPatients: u.canEditPatients, fullAppAccess,
        });
        const cloudError = !cloud.active
          ? "Permissions saved, but the cloud member remains disabled."
          : !cloud.pdfShared ? "Permissions saved, but Google Drive patient-PDF sharing is pending." : "";
        return { result, cloudSynced: true, cloudError };
      } catch (error: any) {
        return { result, cloudSynced: false, cloudError: String(error?.message || error || "Cloud permission update failed.") };
      }
    },
    onSuccess: (outcome) => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      toast(outcome.cloudSynced && !outcome.cloudError ? "Full app access updated." : "Permission update needs attention: " + outcome.cloudError, outcome.cloudSynced && !outcome.cloudError ? "success" : "error");
    },
    onError: (e: any) => toast(e?.message || "Could not update full app access.", "error"),
  });

  const resetPassword = useMutation({
    mutationFn: async (payload: { id: string; email: string; password: string }) => {
      const localUser = data.find((item) => item.email.toLowerCase() === payload.email.toLowerCase());
      const result = localUser
        ? await api.post(`/users/${localUser.id}/reset-password`, { password: payload.password })
        : null;
      try {
        await resetOrthoCloudMemberPassword(payload.email, payload.password);
        return { result, cloudReset: true, cloudMessage: "" };
      } catch (error: any) {
        return { result, cloudReset: false, cloudMessage: String(error?.message || error || "Cloud password reset is pending.") };
      }
    },
    onSuccess: (outcome) => {
      setResetTarget(null); setResetPwd(""); setResetPwd2("");
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      toast(
        outcome.cloudReset
          ? "Password saved and cloud account created or updated. The administrator can now approve access."
          : "Local password reset completed. Cloud update: " + outcome.cloudMessage,
        outcome.cloudReset ? "success" : "error",
      );
    },
    onError: (e: any) => toast(e?.message || "Could not reset password.", "error"),
  });

  const regenCode = useMutation({
    mutationFn: (id: string) => api.post(`/users/${id}/regenerate-recovery-code`, {}),
    onSuccess: (result: any) => {
      qc.invalidateQueries({ queryKey: ["users"] });
      Alert.alert("New recovery code", String(result?.recoveryCode || "Generated"));
    },
    onError: (e: any) => toast(e?.message || "Could not regenerate recovery code.", "error"),
  });

  if (user?.role !== "admin") {
    return (
      <View style={[styles.container, { paddingTop: insets.top + spacing.lg, padding: spacing.lg }]}>
        <Text style={styles.blockedTitle}>Admin only</Text>
        <Text style={styles.blockedSub}>Only administrators can manage user accounts.</Text>
        <PrimaryButton title="Go back" onPress={() => router.back()} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.back()} style={styles.headerBtn} testID="users-back">
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>User management</Text>
        <View style={styles.headerBtn} />
      </View>

      <KeyboardAwareScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled">
        {clinicOwnerQuery.data === true ? (
          <>
            <Text style={styles.section}>New administrator requests</Text>
            <Text style={styles.meta}>Only the clinic workspace owner can approve these requests. The applicant cannot receive a Supabase OTP or become an administrator until approval is granted.</Text>
            {adminSignupRequestsQuery.isLoading ? <Text style={styles.meta}>Checking administrator requests…</Text> : null}
            {(adminSignupRequestsQuery.data || [])
              .filter((request) => request.status === "pending" || request.status === "approved")
              .map((request) => (
                <View key={request.id} style={styles.card}>
                  <Text style={styles.name}>{request.display_name || request.email}</Text>
                  <Text style={styles.meta}>{request.email}</Text>
                  <Text style={styles.meta}>
                    {request.status === "approved" ? "Approved · OTP may now be requested" : "Waiting for your approval"} · Expires {new Date(request.expires_at).toLocaleString()}
                  </Text>
                  {request.status === "pending" ? (
                    <View style={styles.actions}>
                      <Pressable
                        onPress={() => reviewAdminSignup.mutate({ requestId: request.id, decision: "approve" })}
                        disabled={reviewAdminSignup.isPending}
                        style={styles.actionBtn}
                        testID={"approve-admin-signup-" + request.id}
                      >
                        <Ionicons name="checkmark-circle-outline" size={16} color={colors.brandPrimary} />
                        <Text style={styles.actionText}>Approve & allow OTP</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => reviewAdminSignup.mutate({ requestId: request.id, decision: "reject" })}
                        disabled={reviewAdminSignup.isPending}
                        style={styles.actionBtn}
                        testID={"reject-admin-signup-" + request.id}
                      >
                        <Ionicons name="close-circle-outline" size={16} color={colors.error} />
                        <Text style={[styles.actionText, { color: colors.error }]}>Reject</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              ))}
            {adminSignupRequestsQuery.isError ? <Text style={styles.meta}>Could not load owner approval requests. Reopen this screen or refresh the connection.</Text> : null}
            {!adminSignupRequestsQuery.isLoading && !(adminSignupRequestsQuery.data || []).some((request) => request.status === "pending" || request.status === "approved") ? (
              <Text style={styles.meta}>No pending administrator requests.</Text>
            ) : null}
          </>
        ) : null}

        <Text style={styles.section}>Create user</Text>
        <Field label="Name" value={name} onChangeText={setName} placeholder="Dr. Name" testID="user-name" />
        <Field label="Email" value={email} onChangeText={setEmail} placeholder="staff@hospital.com" autoCapitalize="none" keyboardType="email-address" testID="user-email" />
        <Field label="Password" value={password} onChangeText={setPassword} placeholder="At least 6 characters" secureTextEntry testID="user-password" />
        <Text style={styles.label}>Role</Text>
        <View style={styles.roleRow}>
          {["doctor", "staff"].map((r) => (
            <Pressable key={r} testID={`role-${r}`} onPress={() => setRole(r)} style={[styles.role, { backgroundColor: role === r ? colors.brandPrimary : colors.surfaceTertiary }]}>
              <Text style={{ fontFamily: fontFamily.semibold, color: role === r ? colors.onBrandPrimary : colors.onSurface, textTransform: "capitalize" }}>{r}</Text>
            </Pressable>
          ))}
        </View>
        <PrimaryButton title="Create User" testID="create-user-button" onPress={() => add.mutate()} loading={add.isPending} />

        <Text style={[styles.section, { marginTop: spacing.xl }]}>Cloud workspace members</Text>
        {(() => {
          const devices = deviceStatusQuery.data || [];
          const byUser = new Map<string, (typeof devices)[number]>();
          for (const d of devices) if (!byUser.has(d.user_id)) byUser.set(d.user_id, d);
          const members = cloudMembersQuery.data || [];
          const live = members.filter((m) => presenceLabel(byUser.get(m.user_id)?.last_seen_at, presenceNow).online).length;
          const noGoogle = members.filter((m) => { const d = byUser.get(m.user_id); return !d || d.google_connected !== true; }).length;
          return members.length ? <Text style={styles.meta}>Online now: {live} of {members.length} · Google not connected: {noGoogle}</Text> : null;
        })()}
        {!cloudWorkspaceId ? <Text style={styles.meta}>Connect the administrator cloud account (Settings → Connect Cloud Account) with the same email used for Supabase. After connecting, workspace members and pending invitations appear here. Create a local user below to invite their email to the cloud workspace.</Text> : null}
        {cloudMembersQuery.isLoading ? <Text style={styles.meta}>Loading cloud members…</Text> : null}
        {(cloudMembersQuery.data || []).map((member) => (
          <View key={member.user_id} style={styles.card}>
            <Text style={styles.name} numberOfLines={1}>{member.display_name && member.display_name.toLowerCase() !== member.email.toLowerCase() ? member.display_name : (data.find((local) => local.email.toLowerCase() === member.email.toLowerCase())?.name || member.email)}</Text>
            <Text style={styles.meta} numberOfLines={1}>{member.email}</Text>
            <View style={styles.badges}>
              <View style={[styles.badge, { backgroundColor: colors.brandTertiary }]}>
                <Text style={[styles.badgeText, { color: colors.onBrandTertiary }]}>{member.role}</Text>
              </View>
              <View style={[styles.badge, { backgroundColor: member.active ? colors.surfaceTertiary : colors.warning }]}>
                <Text style={[styles.badgeText, { color: member.active ? colors.onSurface : colors.onWarning }]}>{member.active ? "Active" : "Disabled"}</Text>
              </View>
              {member.full_app_access ? (
                <View style={[styles.badge, { backgroundColor: colors.brandTertiary }]}>
                  <Text style={[styles.badgeText, { color: colors.onBrandTertiary }]}>Full app</Text>
                </View>
              ) : null}
              {(() => {
                const device = (deviceStatusQuery.data || []).find((d) => d.user_id === member.user_id);
                const presence = presenceLabel(device?.last_seen_at, presenceNow);
                return (
                  <>
                    <View style={[styles.badge, { backgroundColor: presence.online ? colors.brandTertiary : colors.surfaceTertiary }]}>
                      <Text style={[styles.badgeText, { color: presence.online ? colors.onBrandTertiary : colors.onSurface }]}>{presence.label}</Text>
                    </View>
                    <View style={[styles.badge, { backgroundColor: device?.google_connected ? colors.brandTertiary : colors.warning }]}>
                      <Text style={[styles.badgeText, { color: device?.google_connected ? colors.onBrandTertiary : colors.onWarning }]}>{device?.google_connected ? "Google connected" + (device.google_email ? " · " + device.google_email : "") : "Google not connected"}</Text>
                    </View>
                  </>
                );
              })()}
              {!member.can_edit_patients && member.role !== "admin" ? (
                <View style={[styles.badge, { backgroundColor: colors.surfaceTertiary }]}>
                  <Text style={[styles.badgeText, { color: colors.onSurface }]}>Read-only patients</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.actions}>
              {member.user_id !== user?.id ? (
                <>
                  <Pressable
                    onPress={() => setResetTarget({
                      id: member.user_id, email: member.email, name: member.display_name && member.display_name.toLowerCase() !== member.email.toLowerCase() ? member.display_name : (data.find((local) => local.email.toLowerCase() === member.email.toLowerCase())?.name || member.email),
                      role: member.role, canEditPatients: member.can_edit_patients,
                      fullAppAccess: member.full_app_access, disabled: member.active ? 0 : 1,
                    })}
                    style={styles.actionBtn}
                  >
                    <Ionicons name="key-outline" size={16} color={colors.brandPrimary} />
                    <Text style={styles.actionText}>Reset password</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      const action = setOrthoLocalUserActive(member.email, !member.active);
                      void action.then(() => {
                        qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                        qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
                        toast(member.active ? "Cloud member disabled." : "Cloud member enabled.", "success");
                      }).catch((error: any) => toast(error?.message || "Could not update cloud member access.", "error"));
                    }}
                    style={styles.actionBtn}
                  >
                    <Ionicons name={member.active ? "close-circle-outline" : "checkmark-circle-outline"} size={16} color={member.active ? colors.error : colors.brandPrimary} />
                    <Text style={[styles.actionText, member.active ? { color: colors.error } : undefined]}>{member.active ? "Disable" : "Enable"}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => Alert.alert(
                      "Delete cloud user?",
                      `Permanently remove ${member.email} from this workspace. If this account has no other workspace memberships, its cloud login will also be deleted.`,
                      [
                        { text: "Cancel", style: "cancel" },
                        { text: "Delete", style: "destructive", onPress: () => {
                          void (async () => {
                            await deleteOrthoCloudMember(member.email);
                            const localUser = data.find((item) => item.email.toLowerCase() === member.email.toLowerCase());
                            if (localUser) await api.del("/users/" + localUser.id);
                          })().then(() => {
                            qc.invalidateQueries({ queryKey: ["users"] });
                            qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                            qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
                            toast("User deleted from this phone and the cloud workspace.", "success");
                          }).catch((error: any) => toast(error?.message || "Could not delete user.", "error"));
                        }},
                      ],
                    )}
                    style={styles.actionBtn}
                    testID={`delete-cloud-${member.user_id}`}
                  >
                    <Ionicons name="trash-outline" size={16} color={colors.error} />
                    <Text style={[styles.actionText, { color: colors.error }]}>Delete user</Text>
                  </Pressable>
                  {member.active ? (
                    <>
                      <Pressable
                        onPress={() => {
                          void updateOrthoLocalUserPermissions({
                            email: member.email, role: member.role,
                            canEditPatients: member.can_edit_patients, fullAppAccess: !member.full_app_access,
                          }).then((result) => {
                            qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                            toast(result.pdfShared ? "Cloud full-app permission updated." : "Permission updated; patient-PDF sharing is pending.", result.pdfShared ? "success" : "error");
                          }).catch((error: any) => toast(error?.message || "Could not update permission.", "error"));
                        }}
                        style={styles.actionBtn}
                      >
                        <Ionicons name={member.full_app_access ? "lock-open-outline" : "lock-closed-outline"} size={16} color={colors.brandPrimary} />
                        <Text style={styles.actionText}>{member.full_app_access ? "Limit to patients" : "Allow full app"}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          void updateOrthoLocalUserPermissions({
                            email: member.email, role: member.role,
                            canEditPatients: !member.can_edit_patients, fullAppAccess: member.full_app_access,
                          }).then((result) => {
                            qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                            toast(result.pdfShared ? "Patient edit permission updated." : "Permission updated; patient-PDF sharing is pending.", result.pdfShared ? "success" : "error");
                          }).catch((error: any) => toast(error?.message || "Could not update permission.", "error"));
                        }}
                        style={styles.actionBtn}
                      >
                        <Ionicons name={member.can_edit_patients ? "eye-outline" : "create-outline"} size={16} color={colors.brandPrimary} />
                        <Text style={styles.actionText}>{member.can_edit_patients ? "Make patients read-only" : "Allow patient edits"}</Text>
                      </Pressable>
                    </>
                  ) : null}
                </>
              ) : null}
            </View>
          </View>
        ))}
        <Text style={[styles.section, { marginTop: spacing.lg }]}>Pending cloud invitations</Text>
        {cloudInvitationsQuery.isLoading ? <Text style={styles.meta}>Loading invitations…</Text> : null}
        {(cloudInvitationsQuery.data || []).map((invitation) => (
          <View key={invitation.id} style={styles.card}>
            <Text style={styles.name}>{data.find((local) => local.email.toLowerCase() === invitation.email.toLowerCase())?.name || invitation.email}</Text>
            <Text style={styles.meta}>{invitation.role} · {invitation.active ? "Awaiting administrator approval" : "Invitation paused"}</Text>
            <View style={styles.actions}>
              {invitation.active ? (
                <Pressable
                  onPress={() => setResetTarget({
                    id: invitation.id, email: invitation.email, name: invitation.email,
                    role: invitation.role, canEditPatients: invitation.can_edit_patients,
                    fullAppAccess: invitation.full_app_access, disabled: 0,
                  })}
                  style={styles.actionBtn}
                  testID={`setup-invitation-${invitation.id}`}
                >
                  <Ionicons name="key-outline" size={16} color={colors.brandPrimary} />
                  <Text style={styles.actionText}>Set up account</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => Alert.alert(
                  "Delete invitation?",
                  `Permanently delete the invitation for ${invitation.email}. Any unlinked cloud login will also be deleted.`,
                  [
                    { text: "Cancel", style: "cancel" },
                    { text: "Delete", style: "destructive", onPress: () => {
                      void (async () => {
                        await deleteOrthoCloudMember(invitation.email);
                        const localUser = data.find((item) => item.email.toLowerCase() === invitation.email.toLowerCase());
                        if (localUser) await api.del("/users/" + localUser.id);
                      })().then(() => {
                        qc.invalidateQueries({ queryKey: ["users"] });
                        qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
                        qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                        toast("Invitation and local account deleted.", "success");
                      }).catch((error: any) => toast(error?.message || "Could not delete invitation.", "error"));
                    }},
                  ],
                )}
                style={styles.actionBtn}
                testID={`delete-invitation-${invitation.id}`}
              >
                <Ionicons name="trash-outline" size={16} color={colors.error} />
                <Text style={[styles.actionText, { color: colors.error }]}>Delete</Text>
              </Pressable>
              {invitation.active ? (
                <Pressable
                  onPress={() => {
                    void approveOrthoWorkspaceInvitation(invitation.id).then(() => {
                      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
                      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
                      toast("Workspace access approved. The member can now sign in.", "success");
                    }).catch((error: any) => toast(error?.message || "Could not approve this invitation.", "error"));
                  }}
                  style={styles.actionBtn}
                >
                  <Ionicons name="checkmark-circle-outline" size={16} color={colors.brandPrimary} />
                  <Text style={styles.actionText}>Approve access</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => {
                  const action = invitation.active
                    ? setOrthoLocalUserActive(invitation.email, false)
                    : inviteOrthoLocalUser({
                        email: invitation.email, role: invitation.role,
                        canEditPatients: invitation.can_edit_patients, fullAppAccess: invitation.full_app_access,
                      });
                  void action.then(() => {
                    qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
                    toast(invitation.active ? "Invitation paused." : "Invitation reactivated.", "success");
                  }).catch((error: any) => toast(error?.message || "Could not update invitation.", "error"));
                }}
                style={styles.actionBtn}
              >
                <Ionicons name={invitation.active ? "pause-circle-outline" : "play-circle-outline"} size={16} color={colors.brandPrimary} />
                <Text style={styles.actionText}>{invitation.active ? "Pause invitation" : "Reactivate"}</Text>
              </Pressable>
            </View>
          </View>
        ))}

        <Text style={[styles.section, { marginTop: spacing.xl }]}>Accounts</Text>
        {isLoading ? <Text style={styles.meta}>Loading…</Text> : null}
        {data.map((u) => (
          <View key={u.id} style={styles.card} testID={`user-card-${u.id}`}>
            <View style={styles.cardTop}>
              <View style={{ flex: 1 }}>
                <Text style={styles.name} numberOfLines={1}>{(() => { const cloudName = cloudMembersQuery.data?.find((member) => member.email.toLowerCase() === u.email.toLowerCase())?.display_name; return cloudName && cloudName.toLowerCase() !== u.email.toLowerCase() ? cloudName : (u.name && u.name.toLowerCase() !== u.email.toLowerCase() ? u.name : u.email); })()}</Text>
                <Text style={styles.meta} numberOfLines={1}>{u.email}</Text>
                <Text style={styles.meta} numberOfLines={2}>Designation: {(u as any).designation || "Not set"}{(u as any).qualification ? ` · ${(u as any).qualification}` : ""}{(u as any).phone ? ` · ${(u as any).phone}` : ""}</Text>
                {(u.role === "doctor" || u.role === "admin") ? (
                  <View testID={`user-specialty-${u.email}`} style={{ gap: 4, marginTop: 4 }}>
                    <Text style={styles.meta}>Specialty (tap to select multiple): {normalizeSpecialties(specialties[u.email.toLowerCase()], (u as any).designation, u.role).map(specialtyLabel).join(", ")}</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {DOCTOR_SPECIALTIES.map((sp) => {
                        const current = normalizeSpecialties(specialties[u.email.toLowerCase()], (u as any).designation, u.role); const active = current.includes(sp.key);
                        return (
                          <Pressable key={sp.key} testID={`user-specialty-${u.email}-${sp.key}`}
                            onPress={() => {
                              try {
                                const next = active ? current.filter((k) => k !== sp.key) : [...current, sp.key];
                                if (!next.length) { toast("Keep at least one specialty.", "error"); return; }
                                setDoctorSpecialties(user as any, { email: u.email, name: u.name }, next);
                                queueDriveBackupForTable("dept_records");
                                try { refreshOrthoCloudSync(); } catch {}
                                setSpecialties(listDoctorSpecialties());
                                toast(`${u.name || u.email}: ${next.map(specialtyLabel).join(", ")}`, "success");
                              } catch (e: any) { toast(String(e?.message || "Specialty save failed."), "error"); }
                            }}
                            style={{ paddingHorizontal: 10, paddingVertical: 5, minHeight: 32, borderRadius: 999, justifyContent: "center", borderWidth: 1, borderColor: active ? colors.brandPrimary : colors.divider, backgroundColor: active ? colors.brandPrimary : "transparent" }}>
                            <Text style={{ color: active ? "#fff" : colors.brandPrimary, fontSize: 12, fontWeight: "600" }}>{sp.label}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}
                <View style={styles.badges}>
                  <View style={[styles.badge, { backgroundColor: colors.brandTertiary }]}>
                    <Text style={[styles.badgeText, { color: colors.onBrandTertiary }]}>{u.role}</Text>
                  </View>
                  {u.fullAppAccess && u.role !== "admin" ? (
                    <View style={[styles.badge, { backgroundColor: colors.brandTertiary }]}>
                      <Text style={[styles.badgeText, { color: colors.onBrandTertiary }]}>Full app</Text>
                    </View>
                  ) : null}
                  {u.disabled ? (
                    <View style={[styles.badge, { backgroundColor: colors.warning }]}>
                      <Text style={[styles.badgeText, { color: colors.onWarning }]}>Disabled</Text>
                    </View>
                  ) : null}
                  {(() => {
                    const member = (cloudMembersQuery.data || []).find((m) => m.email.toLowerCase() === u.email.toLowerCase());
                    const device = member ? (deviceStatusQuery.data || []).find((d) => d.user_id === member.user_id) : undefined;
                    const presence = presenceLabel(device?.last_seen_at, presenceNow);
                    return (
                      <View style={[styles.badge, { backgroundColor: presence.online ? colors.brandTertiary : colors.surfaceTertiary }]}>
                        <Text style={[styles.badgeText, { color: presence.online ? colors.onBrandTertiary : colors.onSurface }]}>{presence.label}</Text>
                      </View>
                    );
                  })()}
                </View>
              </View>
            </View>
            <View style={styles.actions}>
              <Pressable onPress={() => setResetTarget(u)} style={styles.actionBtn} testID={`reset-pwd-${u.id}`}>
                <Ionicons name="key-outline" size={16} color={colors.brandPrimary} />
                <Text style={styles.actionText}>Reset password</Text>
              </Pressable>
              <Pressable onPress={() => regenCode.mutate(u.id)} style={styles.actionBtn} testID={`regen-code-${u.id}`}>
                <Ionicons name="refresh-outline" size={16} color={colors.brandPrimary} />
                <Text style={styles.actionText}>New recovery code</Text>
              </Pressable>
              {u.id !== user.id && u.role !== "admin" ? (
                <Pressable onPress={() => toggleFullApp.mutate(u)} style={styles.actionBtn} testID={`toggle-full-app-${u.id}`}>
                  <Ionicons name={u.fullAppAccess ? "lock-open-outline" : "lock-closed-outline"} size={16} color={colors.brandPrimary} />
                  <Text style={styles.actionText}>{u.fullAppAccess ? "Limit to patients" : "Allow full app"}</Text>
                </Pressable>
              ) : null}
              {u.id !== user.id ? (
                <>
                <Pressable onPress={() => toggleDisabled.mutate(u)} style={styles.actionBtn} testID={`toggle-${u.id}`}>
                  <Ionicons name={u.disabled ? "checkmark-circle-outline" : "close-circle-outline"} size={16} color={u.disabled ? colors.brandPrimary : colors.error} />
                  <Text style={[styles.actionText, u.disabled ? undefined : { color: colors.error }]}>{u.disabled ? "Enable" : "Disable"}</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    Alert.alert(
                      "Delete user?",
                      `Permanently remove ${u.name || u.email} from this phone. Cloud access is disabled when online.`,
                      [
                        { text: "Cancel", style: "cancel" },
                        { text: "Delete", style: "destructive", onPress: () => deleteUser.mutate(u) },
                      ],
                    );
                  }}
                  style={styles.actionBtn}
                  testID={`delete-${u.id}`}
                >
                  <Ionicons name="trash-outline" size={16} color={colors.error} />
                  <Text style={[styles.actionText, { color: colors.error }]}>Delete</Text>
                </Pressable>
                </>
              ) : null}
            </View>
          </View>
        ))}
      </KeyboardAwareScrollView>

      <Modal visible={!!resetTarget} transparent animationType="slide" onRequestClose={() => setResetTarget(null)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { paddingBottom: insets.bottom + spacing.lg }]}>
            <View style={styles.modalHandle} />
            <Text style={styles.modalTitle}>Reset password</Text>
            {resetTarget ? (
              <Text style={styles.modalSub}>
                Set a new password for <Text style={{ fontFamily: fontFamily.bold }}>{resetTarget.name}</Text>. Share it with them so they can log in again.
              </Text>
            ) : null}
            <Field label="New password" value={resetPwd} onChangeText={setResetPwd} placeholder="At least 6 characters" secureTextEntry testID="reset-new-password" />
            <Field label="Confirm password" value={resetPwd2} onChangeText={setResetPwd2} placeholder="Type again" secureTextEntry testID="reset-confirm-password" />
            <PrimaryButton
              title="Reset Password"
              loading={resetPassword.isPending}
              onPress={() => {
                if (resetPwd.length < 6) { toast("Password must be at least 6 characters.", "error"); return; }
                if (resetPwd !== resetPwd2) { toast("Passwords do not match.", "error"); return; }
                if (resetTarget) resetPassword.mutate({ id: resetTarget.id, email: resetTarget.email, password: resetPwd });
              }}
            />
            <Pressable onPress={() => setResetTarget(null)} style={{ marginTop: spacing.md, alignItems: "center" }}>
              <Text style={{ color: colors.muted, fontFamily: fontFamily.semibold }}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingBottom: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  headerBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  section: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface, marginBottom: spacing.md },
  label: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.onSurface, marginBottom: spacing.sm },
  roleRow: { flexDirection: "row", gap: spacing.sm, marginBottom: spacing.lg },
  role: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.md },
  card: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, padding: spacing.md, marginBottom: spacing.md },
  cardTop: { flexDirection: "row", alignItems: "flex-start" },
  name: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, marginTop: spacing.sm },
  badge: { borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: 2 },
  badgeText: { fontFamily: fontFamily.semibold, fontSize: fontSize.xs },
  actions: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.md, flexWrap: "wrap" },
  actionBtn: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderRadius: radius.sm, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  actionText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.brandPrimary },
  blockedTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface, marginBottom: spacing.sm },
  blockedSub: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, marginBottom: spacing.lg },
  modalOverlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.4)", justifyContent: "flex-end" },
  modalCard: { backgroundColor: colors.surface, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, padding: spacing.lg },
  modalHandle: { alignSelf: "center", width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border, marginBottom: spacing.md },
  modalTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginBottom: spacing.sm },
  modalSub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginBottom: spacing.md },
}));
