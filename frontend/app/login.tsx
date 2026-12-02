import { Image } from "expo-image";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAuth } from "@/src/auth/AuthContext";
import { PrimaryButton } from "@/src/components/primary-button";
import { Field } from "@/src/components/field";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { decryptBackup, getBackupInfo, restoreBackup } from "@/src/utils/storage/backup";
import { setAutomaticDriveBackupPaused } from "@/src/utils/storage/drive-auto-backup";
import { listGoogleDriveBackups, restoreGoogleDriveBackupById, connectGoogleAccount } from "@/src/utils/storage/google-drive";
import { queryClient } from "@/src/query-client";

export default function LoginScreen() {
  const { colors, branding } = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { login, users, hasUsers, loading: authLoading } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [driveRestoreMessage, setDriveRestoreMessage] = useState("");

  useEffect(() => {
    if (!hasUsers) return;
    // Prefill last used email when available.
    void storage.getItem<string>("ortho_last_login_email", "").then((value) => {
      if (typeof value === "string" && value) setEmail(value);
    }).catch(() => undefined);
  }, [hasUsers]);

  const onLogin = async () => {
    try {
      setBusy(true);
      await login(email.trim(), password);
      await storage.setItem("ortho_last_login_email", email.trim());
      router.replace("/(tabs)");
    } catch (error) {
      Alert.alert("Login failed", error instanceof Error ? error.message : "Unable to sign in.");
    } finally {
      setBusy(false);
    }
  };

  const restoreFromGoogleDrive = async () => {
    try {
      setBusy(true);
      setAutomaticDriveBackupPaused(true);
      setDriveRestoreMessage("Connecting Google…");
      await connectGoogleAccount();
      setDriveRestoreMessage("Finding clinic backups…");
      const backups = await listGoogleDriveBackups();
      if (!backups.length) throw new Error("No Ortho Logbook backup was found on Google Drive.");
      const recommended = backups[0];
      const choices = backups.slice(0, 5);
      const selectedBackup = await new Promise<typeof recommended | null>((resolve) => {
        const finish = (value: typeof recommended | null) => resolve(value);
        Alert.alert(
          "Choose a backup to restore",
          "Recommended: " + recommended.name + "\nModified: " + new Date(recommended.modifiedTime).toLocaleString() +
            "\n\nOnly the newest complete clinic backup is shown. Older backups remain safely stored in Google Drive.",
          [
            ...choices.map((item: { id: string; name: string; modifiedTime: string }, index: number) => ({
              text: (index === 0 ? "Recommended: " : "") + item.name.replace("Ortho Logbook Backup - ", ""),
              onPress: () => finish(item),
            })),
            { text: "Cancel", style: "cancel" as const, onPress: () => finish(null) },
          ],
          { cancelable: false, onDismiss: () => finish(null) },
        );
      });
      if (!selectedBackup) {
        setAutomaticDriveBackupPaused(false);
        return;
      }
      setDriveRestoreMessage("Downloading " + selectedBackup.name + "…");
      const remote = await restoreGoogleDriveBackupById(selectedBackup.id, (message: string) => setDriveRestoreMessage(message));
      const info = getBackupInfo(remote.backupText);
      if (info.encrypted) throw new Error("The Google Drive backup is encrypted. Restore it from Sync & Backup with its password.");
      Alert.alert(
        "Restore clinic backup?",
        "Latest backup: " + remote.name + "\nModified: " + new Date(remote.modifiedTime).toLocaleString() +
          "\n\nChoose Merge to add missing records without replacing this phone's current records, or Replace only if you intentionally want the backup to replace the current clinic data. Patient image PDFs referenced by the backup are downloaded and verified before import.",
        [
          {
            text: "Cancel",
            style: "cancel",
            onPress: () => setAutomaticDriveBackupPaused(false),
          },
          {
            text: "Merge",
            onPress: async () => {
              try {
                setDriveRestoreMessage("Importing backup…");
                const backup = JSON.parse(remote.backupText);
                const { mergeBackup } = await import("@/src/utils/storage/backup");
                await mergeBackup(backup);
                queryClient.invalidateQueries();
                await storage.setItem("ortho_last_drive_restore", remote.name);
                Alert.alert("Restore complete", "Clinic data was merged onto this phone.");
              } catch (error) {
                Alert.alert("Restore failed", error instanceof Error ? error.message : String(error));
              } finally {
                setAutomaticDriveBackupPaused(false);
                setDriveRestoreMessage("");
              }
            },
          },
          {
            text: "Replace",
            style: "destructive",
            onPress: async () => {
              try {
                setDriveRestoreMessage("Importing backup…");
                const backup = JSON.parse(remote.backupText);
                await restoreBackup(backup, { preserveLocalUsers: true });
                queryClient.invalidateQueries();
                await storage.setItem("ortho_last_drive_restore", remote.name);
                Alert.alert("Restore complete", "Clinic data was restored onto this phone.");
              } catch (error) {
                Alert.alert("Restore failed", error instanceof Error ? error.message : String(error));
              } finally {
                setAutomaticDriveBackupPaused(false);
                setDriveRestoreMessage("");
              }
            },
          },
        ],
      );
    } catch (error) {
      setAutomaticDriveBackupPaused(false);
      Alert.alert("Drive restore failed", error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setDriveRestoreMessage("");
    }
  };

  if (authLoading) {
    return (
      <View style={[styles.container, styles.center]}>
        <ActivityIndicator color={colors.brandPrimary} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingTop: insets.top + spacing.xl, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled">
        <View style={styles.hero}>
          {branding?.logoUri ? (
            <Image source={{ uri: branding.logoUri }} style={styles.logo} contentFit="contain" />
          ) : null}
          <Text style={styles.title}>{branding?.title || "Ortho Logbook"}</Text>
          <Text style={styles.subtitle}>Sign in to continue</Text>
        </View>

        <Field label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" />
        <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry />

        <PrimaryButton title={busy ? "Signing in…" : "Sign in"} onPress={onLogin} disabled={busy || !email.trim() || !password} />

        <Pressable style={styles.linkBtn} onPress={restoreFromGoogleDrive} disabled={busy}>
          <Text style={styles.linkText}>Restore clinic data from Google Drive</Text>
        </Pressable>
        {driveRestoreMessage ? <Text style={styles.meta}>{driveRestoreMessage}</Text> : null}

        {!hasUsers ? (
          <Pressable style={styles.linkBtn} onPress={() => router.push("/setup")}>
            <Text style={styles.linkText}>First-time setup</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  center: { alignItems: "center", justifyContent: "center" },
  hero: { alignItems: "center", marginBottom: spacing.xl },
  logo: { width: 88, height: 88, marginBottom: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: spacing.xs },
  linkBtn: { marginTop: spacing.lg, alignItems: "center" },
  linkText: { fontFamily: fontFamily.semibold, color: colors.brandPrimary },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, textAlign: "center", marginTop: spacing.sm },
}));
