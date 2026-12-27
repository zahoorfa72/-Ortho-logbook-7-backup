import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { DeviceEventEmitter, Pressable, ScrollView, Text, View, Switch } from "react-native";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAuth } from "@/src/auth/AuthContext";
import { useToast } from "@/src/components/toast";
import { hasAdminPin } from "@/src/utils/admin-pin";
import { triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";
import {
  checkForAppUpdate,
  currentVersionLabel,
  getAutomaticUpdatesEnabled,
  retryAppUpdate,
  setAutomaticUpdatesEnabled,
  subscribeAppUpdate,
  type AppUpdateState,
} from "@/src/utils/app-update";
import {
  getConnectedGoogleAccount,
  restoreGoogleAccountSilently,
} from "@/src/utils/storage/google-drive";
import { listNotificationsFor } from "@/src/department/dept-store";
import { fontFamily, fontSize, makeStyles, radius, spacing, THEME_PREFERENCES, useTheme } from "@/src/theme";

type Row = { icon: string; label: string; sub: string; to: string; testID: string };

export default function SettingsScreen() {
  const styles = useStyles();
  const { colors, branding, scheme, themePreference, setThemePreference } = useTheme();
  const insets = useSafeAreaInsets();
  const { user, changePassword, updateProfile } = useAuth();
  const toast = useToast();
  // 1.7.1 AI Open now: /settings?focus=profile|password|appearance|update
  const focusParam = String(useLocalSearchParams().focus || "");
  const scrollRef = useRef<ScrollView>(null);
  useEffect(() => {
    if (!focusParam) return;
    const y = focusParam === "profile" ? 0 : focusParam === "appearance" ? 430
      : focusParam === "update" ? 760 : focusParam === "password" ? 1150 : 0;
    const t = setTimeout(() => scrollRef.current?.scrollTo({ y, animated: true }), 450);
    return () => clearTimeout(t);
  }, [focusParam]);
  const focusBanner = focusParam ? (
    <View testID="settings-ai-focus" style={{ backgroundColor: colors.brandPrimary, borderRadius: 12, padding: 12, marginBottom: spacing.md }}>
      <Text style={{ color: colors.onBrandPrimary, fontSize: 13, fontWeight: "800" }}>
        {focusParam === "profile" ? "👉 Profile setup below: change Full name → Save profile."
          : focusParam === "password" ? "👉 Change password below: existing + new + confirm."
          : focusParam === "appearance" ? "👉 Appearance below: Auto / Light / Dark."
          : focusParam === "update" ? "👉 Check for updates below."
          : "👉 Settings option below."}
      </Text>
    </View>
  ) : null;
  const [pinSet, setPinSet] = useState(false);
  const [labOcrEnabled, setLabOcrEnabled] = useState(false);
  const [labWarningsEnabled, setLabWarningsEnabled] = useState(true);
  const [updateStatus, setUpdateStatus] = useState("");
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<AppUpdateState["phase"]>("idle");
  const [automaticUpdates, setAutomaticUpdates] = useState(true);
  const [googleEmail, setGoogleEmail] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [profileName, setProfileName] = useState("");
  const [profilePhone, setProfilePhone] = useState("");
  const [profileDesignation, setProfileDesignation] = useState("");
  const [profileQualification, setProfileQualification] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  useEffect(() => {
    setProfileName(user?.name || "");
    setProfilePhone(user?.phone || "");
    setProfileDesignation(user?.designation || "");
    setProfileQualification(user?.qualification || "");
  }, [user?.id, user?.name, user?.phone, user?.designation, user?.qualification]);
  const onSaveProfile = async () => {
    if (profileBusy) return;
    setProfileBusy(true);
    try {
      const saved = await updateProfile({
        name: profileName, phone: profilePhone,
        designation: profileDesignation, qualification: profileQualification,
      });
      setProfileName(saved.name); setProfilePhone(saved.phone);
      setProfileDesignation(saved.designation); setProfileQualification(saved.qualification);
      toast("Profile saved. Same profile on web and Android after sync.", "success");
    } catch (e: any) {
      toast(e?.message || "Profile save failed.", "error");
    } finally { setProfileBusy(false); }
  };
  const profileCard = (
    <View style={[styles.row, { marginBottom: spacing.md, alignItems: "stretch" }]} testID="settings-profile">
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Profile setup</Text>
        <Text style={[styles.rowSub, { marginBottom: spacing.md }]}>
          {user?.email || ""} · {user?.role === "admin" ? "Admin" : user?.role === "doctor" ? "Doctor" : "Staff"} · Email and role cannot be changed here.
        </Text>
        <Field label="Full name" testID="settings-profile-name" value={profileName} onChangeText={setProfileName} placeholder="e.g. Dr. Rizwan" autoCapitalize="words" />
        <Field label="Phone / WhatsApp" testID="settings-profile-phone" value={profilePhone} onChangeText={setProfilePhone} placeholder="e.g. 03xx-xxxxxxx" keyboardType="phone-pad" autoCapitalize="none" />
        <Field label="Designation" testID="settings-profile-designation" value={profileDesignation} onChangeText={setProfileDesignation} placeholder="e.g. Consultant Orthopaedic Surgeon" autoCapitalize="words" />
        <Field label="Qualification" testID="settings-profile-qualification" value={profileQualification} onChangeText={setProfileQualification} placeholder="e.g. MBBS, MS Orthopaedics" autoCapitalize="words" />
        <PrimaryButton title="Save profile" testID="settings-profile-save" onPress={() => void onSaveProfile()} loading={profileBusy} />
      </View>
    </View>
  );
  const onChangePassword = async () => {
    if (passwordBusy) return;
    if (!currentPassword || !newPassword) { toast("Enter existing password and new password.", "error"); return; }
    if (newPassword !== confirmPassword) { toast("New password and confirm password do not match.", "error"); return; }
    setPasswordBusy(true);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      toast("Password changed. Use the new password next login.", "success");
    } catch (e: any) {
      toast(e?.message || "Password change failed.", "error");
    } finally { setPasswordBusy(false); }
  };
  const changePasswordCard = (
    <View style={[styles.row, { marginBottom: spacing.md, alignItems: "stretch" }]} testID="settings-change-password">
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Change password</Text>
        <Text style={[styles.rowSub, { marginBottom: spacing.md }]}>Existing password only — no email verification. Tap the eye to show password.</Text>
        <Field label="Existing password" testID="settings-current-password" value={currentPassword} onChangeText={setCurrentPassword} placeholder="Your existing password" secureTextEntry autoCapitalize="none" />
        <Field label="New password" testID="settings-new-password" value={newPassword} onChangeText={setNewPassword} placeholder="At least 6 characters" secureTextEntry autoCapitalize="none" />
        <Field label="Confirm new password" testID="settings-confirm-password" value={confirmPassword} onChangeText={setConfirmPassword} placeholder="Type new password again" secureTextEntry autoCapitalize="none" />
        <PrimaryButton title="Change password" testID="settings-change-password-button" onPress={() => void onChangePassword()} loading={passwordBusy} />
      </View>
    </View>
  );

  const onCheckForUpdates = async () => {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateStatus("Checking for updates…");
    try {
      // Manual check forces check + download + restart in the service
      // (no snooze/dismiss can hide it) and returns the real status or
      // real error text to show here.
      const result = await checkForAppUpdate(true);
      setUpdateStatus(result.message ||
        (result.phase === "ready"
          ? "Update downloaded. Close the app fully and open it again to apply it."
          : result.phase === "downloading" || result.phase === "available"
            ? "New update available. Downloading only the changes…"
            : "You already have the latest update. " + currentVersionLabel()));
    } catch (error: any) {
      setUpdateStatus("Could not check for updates: " +
        String(error?.message || error || "unknown error") + " · " + currentVersionLabel());
    } finally {
      setUpdateBusy(false);
    }
  };

  const appearanceCard = (
    <View style={[styles.row, { marginBottom: spacing.md }]} testID="settings-appearance">
      <View style={styles.rowIcon}>
        <Ionicons name="contrast-outline" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Appearance</Text>
        <Text style={styles.rowSub}>Auto follows phone · now {scheme}</Text>
        <View style={{ flexDirection: "row", gap: 6, marginTop: spacing.sm, flexWrap: "wrap" }}>
          {THEME_PREFERENCES.map((option) => {
            const active = themePreference === option.id;
            return (
              <Pressable key={option.id} testID={`settings-theme-${option.id}`}
                accessibilityLabel={`Appearance ${option.label}`}
                onPress={() => { void setThemePreference(option.id); }}
                style={{ minHeight: 38, paddingHorizontal: 14, borderRadius: 999, justifyContent: "center",
                  borderWidth: 1, borderColor: active ? colors.brandPrimary : colors.border,
                  backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                <Text style={{ color: active ? colors.onBrandPrimary : colors.onSurface, fontSize: 13, fontFamily: fontFamily.bold }}>{option.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );

  // Failed restart/check keeps an explicit retry option in Settings
  // even after the prompt is closed (2026-12-23 user request).
  useEffect(() => subscribeAppUpdate((next) => {
    setUpdatePhase(next.phase);
    if ((next.phase === "error" || next.phase === "restart-failed") && next.message) {
      setUpdateStatus(next.message);
    }
  }), []);
  const updateRetryRow = updatePhase === "error" || updatePhase === "restart-failed" ? (
    <Pressable
      onPress={() => void retryAppUpdate()}
      style={[styles.row, { marginTop: spacing.sm }]}
      testID="settings-update-retry"
    >
      <View style={styles.rowIcon}>
        <Ionicons name="refresh-outline" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>
          {updatePhase === "restart-failed" ? "Install now" : "Try update again"}
        </Text>
        <Text style={styles.rowSub}>
          {updatePhase === "restart-failed"
            ? "Update downloaded. Tap to close the app, then open it again to apply the update."
            : "Update check/download failed. Tap to try again."}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.muted} />
    </Pressable>
  ) : null;

  const updateRow = (
    <Pressable
      onPress={() => void onCheckForUpdates()}
      style={styles.row}
      testID="settings-check-for-updates"
    >
      <View style={styles.rowIcon}>
        <Ionicons name="download-outline" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Check for updates</Text>
        <Text style={styles.rowSub}>
          {updateStatus || `${currentVersionLabel()} · only changes download, no whole new app`}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.muted} />
    </Pressable>
  );

  const automaticUpdatesRow = (
    <View style={styles.row} testID="settings-automatic-updates-row">
      <View style={styles.rowIcon}>
        <Ionicons name="refresh-outline" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Automatic updates</Text>
        <Text style={styles.rowSub}>
          Check for updates automatically when the app opens. Only the changes
          download; native changes still need a new APK.
        </Text>
      </View>
      <Switch
        testID="settings-automatic-updates"
        accessibilityLabel="Automatic updates"
        value={automaticUpdates}
        onValueChange={(value) => {
          setAutomaticUpdates(value);
          void setAutomaticUpdatesEnabled(value);
        }}
        trackColor={{ false: colors.border, true: colors.brandPrimary }}
        thumbColor={colors.surface}
      />
    </View>
  );

  const googleRow = (
    <Pressable
      onPress={() => router.push("/google-drive" as any)}
      style={styles.row}
      testID="settings-connect-google-drive"
    >
      <View style={styles.rowIcon}>
        <Ionicons name="logo-google" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Connect Google account</Text>
        <Text style={styles.rowSub}>
          {googleEmail
            ? `Connected: ${googleEmail} · tap to reconnect or change account`
            : "Connect your own Google account · admin shares clinic folders with it"}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.muted} />
    </Pressable>
  );

  const unreadNotifications = user ? listNotificationsFor({ id: user.id, email: user.email || "", name: user.name || "User", role: user.role || "staff" }).filter((n) => !n.read).length : 0;
  const notificationsRow = (
    <Pressable onPress={() => router.push("/notifications" as any)} style={styles.row} testID="settings-notifications">
      <View style={styles.rowIcon}><Ionicons name="notifications-outline" size={20} color={colors.brandPrimary} /></View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Notifications{unreadNotifications ? ` (${unreadNotifications})` : ""}</Text>
        <Text style={styles.rowSub}>Alerts and notification on/off settings</Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.muted} />
    </Pressable>
  );
  const reportRow = (
    <Pressable
      onPress={() => router.push("/report-problem" as any)}
      style={styles.row}
      testID="settings-report-problem"
    >
      <View style={styles.rowIcon}>
        <Ionicons name="bug-outline" size={20} color={colors.brandPrimary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowLabel}>Report a Problem</Text>
        <Text style={styles.rowSub}>Copy or share app errors and technical diagnostics</Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.muted} />
    </Pressable>
  );

  useEffect(() => {
    hasAdminPin().then(setPinSet);
    getAutomaticUpdatesEnabled().then(setAutomaticUpdates).catch(() => setAutomaticUpdates(true));
    setGoogleEmail(getConnectedGoogleAccount());
    restoreGoogleAccountSilently()
      .then((email) => setGoogleEmail(email || getConnectedGoogleAccount()))
      .catch(() => undefined);
    AsyncStorage.getItem("ortho_lab_ocr_enabled").then(value => setLabOcrEnabled(value === "true")).catch(() => setLabOcrEnabled(false));
    AsyncStorage.getItem("ortho_lab_warnings_enabled").then(value => setLabWarningsEnabled(value !== "false")).catch(() => setLabWarningsEnabled(true));
  }, []);

  if (user?.role !== "admin") {
    return (
      <View style={styles.container}>
        <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
          <Pressable onPress={() => router.canGoBack() ? router.back() : router.replace("/(tabs)/index" as any)} style={styles.headerBtn} testID="settings-back">
            <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
          </Pressable>
          <Text style={styles.headerTitle}>Settings</Text>
          <View style={styles.headerBtn} />
        </View>
        <ScrollView ref={scrollRef} contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}>
          {focusBanner}
          <Text style={[styles.rowSub, { marginBottom: spacing.md }]}>
            {user?.name || "User"} · {user?.role === "doctor" ? "Doctor" : "Staff"} settings for this phone
          </Text>
          {profileCard}
          {appearanceCard}
          {automaticUpdatesRow}
          {updateRow}
      {updateRetryRow}
          {googleRow}
          {changePasswordCard}
          {notificationsRow}
          {reportRow}
          <Text style={[styles.rowSub, { marginTop: spacing.md, textAlign: "center" }]}>
            Clinic options — Branding, User Management, Trash, Sync & Backup
            restore and Admin PIN — are administrator-only.
          </Text>
        </ScrollView>
      </View>
    );
  }

  // One Sync & Backup entry only (same screen handled both "Pending Approvals" and "Sync & Backup").
  const rows: Row[] = [
    { icon: "color-palette-outline", label: "Branding", sub: "App title, logo, colours and text styling", to: "/branding", testID: "settings-branding" },
    { icon: "list-outline", label: "Procedures", sub: "Add, edit or remove procedure names", to: "/procedures", testID: "settings-procedures" },
    { icon: "options-outline", label: "Patient Fields", sub: "Create extra fields for the patient form", to: "/patient-fields", testID: "settings-patient-fields" },
    { icon: "keypad-outline", label: pinSet ? "Change Admin PIN" : "Set Admin PIN", sub: "Protect exports & settings", to: "/admin-pin", testID: "settings-pin" },
    { icon: "trash-outline", label: "Trash", sub: "Restore deleted app data within 30 days", to: "/trash", testID: "settings-trash" },
    { icon: "sync-outline", label: "Sync & Backup", sub: "Google Drive, phone backup/restore, and staff change approvals", to: "/backup-restore", testID: "settings-sync" },
    { icon: "cloud-outline", label: "Connect Cloud Account", sub: "Connect the clinic administrator account to Supabase live sync", to: "/connect-cloud", testID: "settings-connect-cloud" },
    { icon: "flask-outline", label: "Lab Test Reference Ranges", sub: "Add, edit or delete male/female ranges for offline OCR checks", to: "/lab-test-settings", testID: "settings-lab-test-ranges" },
    { icon: "mail-outline", label: "Automatic Low Stock Reports", sub: "Scheduled PDF delivery by email and WhatsApp", to: "/low-stock-reports", testID: "settings-low-stock-reports" },
    { icon: "people-outline", label: "User Management", sub: "Add or restrict doctors & staff", to: "/user-management", testID: "settings-users" },
    { icon: "eye-outline", label: "Patient visits & bug reports", sub: "Which doctor/user visited which patient, date & time; user bug reports", to: "/admin-activity", testID: "settings-admin-activity" },
    { icon: "bug-outline", label: "Report a Problem", sub: "Send bug report to admin, or copy/share diagnostics", to: "/report-problem", testID: "settings-report-problem" },
  ];

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.canGoBack() ? router.back() : router.replace("/(tabs)/index" as any)} style={styles.headerBtn} testID="settings-back">
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Settings</Text>
        <View style={styles.headerBtn} />
      </View>
      <ScrollView ref={scrollRef} contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}>
        {focusBanner}
        {profileCard}
        {appearanceCard}
        <View style={[styles.row, { marginBottom: spacing.md }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.rowLabel}>Lab scan OCR</Text>
            <Text style={styles.rowSub}>Extract values from lab report photos (uses more battery)</Text>
          </View>
          <Switch
            value={labOcrEnabled}
            onValueChange={async (value) => {
              setLabOcrEnabled(value);
              try {
                await AsyncStorage.setItem("ortho_lab_ocr_enabled", value ? "true" : "false"); triggerAutomaticDriveBackup("appSettings");
              } catch {
                triggerAutomaticDriveBackup("appSettings");
              }
              DeviceEventEmitter.emit("ortho_lab_ocr_enabled_changed", value);
            }}
            trackColor={{ false: colors.border, true: colors.brandPrimary }}
            thumbColor={colors.surface}
          />
        </View>
        <View style={[styles.row, { marginBottom: spacing.md }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.rowLabel}>Lab range warnings</Text>
            <Text style={styles.rowSub}>Highlight out-of-range lab values on patient cards</Text>
          </View>
          <Switch
            value={labWarningsEnabled}
            onValueChange={async (value) => {
              setLabWarningsEnabled(value);
              try { await AsyncStorage.setItem("ortho_lab_warnings_enabled", value ? "true" : "false"); triggerAutomaticDriveBackup("appSettings"); }
              catch { triggerAutomaticDriveBackup("appSettings"); }
              DeviceEventEmitter.emit("ortho_lab_warnings_enabled_changed", value);
            }}
            trackColor={{ false: colors.border, true: colors.brandPrimary }}
            thumbColor={colors.surface}
          />
        </View>

        <View style={styles.brandingHero}>
          <View style={styles.heroInner}>
            <Text style={styles.heroLabel}>Currently branded as</Text>
            <Text style={styles.heroTitle}>{branding?.title || "Ortho Logbook"}</Text>
            <View style={styles.swatchRow}>
              <View style={[styles.swatch, { backgroundColor: colors.brandPrimary }]} />
              <View style={[styles.swatch, { backgroundColor: colors.brandSecondary }]} />
              <View style={[styles.swatch, { backgroundColor: colors.brandTertiary }]} />
            </View>
          </View>
        </View>

        {automaticUpdatesRow}
        {updateRow}
      {updateRetryRow}
        {googleRow}
        {notificationsRow}
        {changePasswordCard}

        {rows.map((r) => (
          <Pressable
            key={r.testID}
            style={styles.row}
            onPress={() => router.push(r.to as any)}
            testID={r.testID}
          >
            <View style={styles.rowIcon}>
              <Ionicons name={r.icon as any} size={20} color={colors.brandPrimary} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowLabel}>{r.label}</Text>
              <Text style={styles.rowSub}>{r.sub}</Text>
            </View>
            <Ionicons name="chevron-forward" size={20} color={colors.muted} />
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
  },
  headerBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  brandingHero: {
    backgroundColor: colors.brandPrimary,
    borderRadius: radius.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  heroInner: {},
  heroLabel: { fontFamily: fontFamily.semibold, fontSize: fontSize.xs, color: colors.onBrandPrimary, opacity: 0.8, textTransform: "uppercase", letterSpacing: 1 },
  heroTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onBrandPrimary, marginTop: spacing.xs },
  swatchRow: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.md },
  swatch: { width: 32, height: 32, borderRadius: 16, borderWidth: 2, borderColor: colors.onBrandPrimary },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  rowIcon: { width: 40, height: 40, borderRadius: radius.md, backgroundColor: colors.brandTertiary, alignItems: "center", justifyContent: "center" },
  rowLabel: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  rowSub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl, gap: spacing.md },
  blockedTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginTop: spacing.sm },
  blockedSub: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, textAlign: "center" },
}));
