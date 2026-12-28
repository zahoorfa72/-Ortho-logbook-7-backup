import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAuth } from "@/src/auth/AuthContext";
import { useToast } from "@/src/components/toast";
import {
  connectGoogleAccount,
  disconnectGoogleAccount,
  renewGoogleAccount,
  getConnectedGoogleAccount,
  getPendingPatientImagePdfUploadCount,
  restoreGoogleAccountSilently,
  retryPendingPatientImagePdfUploads,
} from "@/src/utils/storage/google-drive";
import { refreshAutomaticDriveBackup, triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

export default function GoogleDriveConnectionScreen() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const toast = useToast();
  const [connectedEmail, setConnectedEmail] = useState<string | null>(null);
  const [pendingPdfs, setPendingPdfs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Checking saved Google authorization…");

  const refreshState = async () => {
    const email = await restoreGoogleAccountSilently();
    setConnectedEmail(email || getConnectedGoogleAccount());
    try { setPendingPdfs(await getPendingPatientImagePdfUploadCount()); }
    catch { setPendingPdfs(0); }
    setMessage(email ? "Google Drive is connected on this phone." : "Connect a Google account to upload patient-image PDFs.");
  };

  useEffect(() => {
    let active = true;
    void (async () => {
      const email = await restoreGoogleAccountSilently();
      const pending = await getPendingPatientImagePdfUploadCount().catch(() => 0);
      if (!active) return;
      setConnectedEmail(email || getConnectedGoogleAccount());
      setPendingPdfs(pending);
      setMessage(email ? "Google Drive is connected on this phone." : "Connect a Google account to upload patient-image PDFs.");
    })();
    return () => { active = false; };
  }, []);

  const connect = async (changeAccount = false) => {
    setBusy(true);
    setMessage(changeAccount || !connectedEmail ? "Opening Google account selection…" : "Renewing Drive access for the saved account…");
    try {
      // Renew saved account first, no chooser, no sign-out. Chooser
      // only for first connect or explicit Change account.
      const email = connectedEmail && !changeAccount
        ? await renewGoogleAccount()
        : await connectGoogleAccount({ switchAccount: changeAccount });
      setConnectedEmail(email);
      setMessage("Checking the clinic Google Drive account and patient PDF folder…");
      // Archive/upload first so the backup worker does not race the local PDF
      // generation. The folder lookup itself verifies the Google account has
      // access; an alternate Google address is valid when the owner shared it.
      const remaining = await retryPendingPatientImagePdfUploads();
      setPendingPdfs(remaining);
      triggerAutomaticDriveBackup("patients");
      refreshAutomaticDriveBackup();
      if (remaining > 0) {
        setMessage(remaining + " patient PDF(s) still need Drive confirmation.");
        Alert.alert(
          "Google Drive connected",
          "Google account " + email + " is connected. " + remaining + " patient PDF(s) are still waiting for upload. Connect your own Google account and ask the administrator to share the Patient Image PDFs and Ortho Logbook Backups folders (Editor) with that exact address, or connect the same clinic Google account the administrator uses.",
        );
      } else {
        setMessage("Google Drive connected. No patient PDFs are waiting to upload.");
        toast("Google Drive connected successfully.", "success");
      }
    } catch (error: any) {
      const detail = String(error?.message || error || "Google Drive connection failed.");
      setMessage(detail);
      Alert.alert("Google Drive connection failed", detail);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () => {
    Alert.alert(
      "Disconnect Google Drive?",
      "Your patient records and local images remain on this phone. New PDF and backup uploads will pause until you connect Google Drive again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            void disconnectGoogleAccount().then(() => {
              setConnectedEmail(null);
              setMessage("Google Drive disconnected. Local data remains on this phone.");
              toast("Google Drive disconnected.", "success");
            }).catch((error: any) => toast(error?.message || "Could not disconnect Google Drive.", "error"));
          },
        },
      ],
    );
  };

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.canGoBack() ? router.back() : router.replace("/(tabs)/index" as any)} style={styles.back}>
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Google Drive connection</Text>
        <View style={styles.back} />
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}>
        <View style={styles.hero}>
          <Ionicons name="logo-google" size={34} color={colors.brandPrimary} />
          <Text style={styles.title}>Connect this phone to Google Drive</Text>
          <Text style={styles.body}>
            Patient images are saved as one PDF for each patient, all in the one Patient Image PDFs folder in the administrator&#39;s Drive (no separate patient folders, the same PDF file is modified). Each user connects their OWN Google account once, and the administrator shares the Patient Image PDFs and Ortho Logbook Backups folders (Editor) with that exact address. Connecting the same clinic Google account the administrator uses also still works. The images are also included in changed-patient backup data so they can be restored if a PDF upload is delayed.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>Signed-in clinic account</Text>
          <Text style={styles.value}>{user?.email || "Not signed in"}</Text>
          <Text style={styles.label}>Connected Google account</Text>
          <Text style={styles.value}>{connectedEmail || "Not connected"}</Text>
          <View style={styles.statusRow}>
            <Ionicons name={connectedEmail ? "checkmark-circle" : "alert-circle-outline"} size={18} color={connectedEmail ? colors.success : colors.warning} />
            <Text style={styles.status}>{connectedEmail ? "Google authorization saved" : "Google authorization required"}</Text>
          </View>
          <Text style={styles.note}>{message}</Text>
          {pendingPdfs > 0 ? <Text style={styles.pending}>{pendingPdfs} patient PDF(s) waiting for Drive confirmation</Text> : null}
        </View>

        <Pressable
          onPress={() => void connect(false)}
          disabled={busy}
          style={[styles.primary, { backgroundColor: colors.brandPrimary, opacity: busy ? 0.6 : 1 }]}
          testID="connect-google-drive-button"
        >
          <Ionicons name="logo-google" size={19} color={colors.onBrandPrimary} />
          <Text style={[styles.primaryText, { color: colors.onBrandPrimary }]}>{busy ? "Connecting…" : connectedEmail ? "Renew Drive access (no account chooser)" : "Connect Google account"}</Text>
        </Pressable>

        {connectedEmail ? (
          <Pressable onPress={() => void connect(true)} disabled={busy} style={styles.secondary} testID="change-google-drive-button">
            <Ionicons name="swap-horizontal-outline" size={18} color={colors.brandPrimary} />
            <Text style={[styles.secondaryText, { color: colors.brandPrimary }]}>Change Google account</Text>
          </Pressable>
        ) : null}
        {connectedEmail ? (
          <Pressable onPress={disconnect} disabled={busy} style={styles.secondary} testID="disconnect-google-drive-button">
            <Ionicons name="log-out-outline" size={18} color={colors.error} />
            <Text style={[styles.secondaryText, { color: colors.error }]}>Disconnect Google Drive</Text>
          </Pressable>
        ) : null}

        <View style={styles.info}>
          <Text style={styles.infoTitle}>Important for patient PDFs</Text>
          <Text style={styles.infoText}>
            Two ways, both upload into the administrator&#39;s Drive: (1) connect your own Google account and the administrator shares the Patient Image PDFs + Ortho Logbook Backups folders (Editor) with your exact address; or (2) connect the same clinic Google account the administrator uses. One-time authorization per phone.
          </Text>
          <Text style={styles.infoText}>
            If Drive is disconnected, patient data and images remain on this phone. Reconnect your Google account from this screen; pending PDFs will retry after connection is restored.
          </Text>
        </View>

        <Pressable onPress={refreshState} disabled={busy} style={styles.refresh}>
          <Ionicons name="refresh-outline" size={17} color={colors.brandPrimary} />
          <Text style={styles.refreshText}>Refresh connection status</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingBottom: spacing.md, backgroundColor: colors.surface, borderBottomWidth: 1, borderBottomColor: colors.border },
  back: { width: 40, height: 40, justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  hero: { alignItems: "center", padding: spacing.lg, backgroundColor: colors.surface, borderRadius: radius.lg, marginBottom: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface, textAlign: "center", marginTop: spacing.md },
  body: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, lineHeight: 21, color: colors.muted, textAlign: "center", marginTop: spacing.sm },
  card: { padding: spacing.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginBottom: spacing.md },
  label: { fontFamily: fontFamily.semibold, fontSize: fontSize.xs, color: colors.muted, marginTop: spacing.sm },
  value: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface, marginTop: 3 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.md },
  status: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.onSurface },
  note: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, lineHeight: 20, color: colors.muted, marginTop: spacing.md },
  pending: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.warning, marginTop: spacing.sm },
  primary: { minHeight: 52, borderRadius: radius.md, paddingHorizontal: spacing.lg, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.sm, marginBottom: spacing.sm },
  primaryText: { fontFamily: fontFamily.bold, fontSize: fontSize.base },
  secondary: { minHeight: 48, borderRadius: radius.md, paddingHorizontal: spacing.lg, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.sm, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  secondaryText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm },
  info: { padding: spacing.lg, backgroundColor: colors.surface, borderRadius: radius.lg, marginTop: spacing.md },
  infoTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface, marginBottom: spacing.sm },
  infoText: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, lineHeight: 21, color: colors.muted, marginTop: spacing.xs },
  refresh: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.sm },
  refreshText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.brandPrimary },
}));
