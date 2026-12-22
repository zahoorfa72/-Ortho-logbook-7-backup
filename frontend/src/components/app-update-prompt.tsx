import * as Updates from "expo-updates";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Modal, Platform, Pressable, Text, View } from "react-native";

import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import {
  checkForAppUpdate,
  downloadAppUpdate,
  getAppUpdateRestartRecord,
  promptDecisionNow,
  restartForAppUpdate,
  snoozeAppUpdate,
  subscribeAppUpdate,
  type AppUpdateState,
} from "@/src/utils/app-update";
import { progressPercent } from "@/src/utils/app-update-logic";

/**
 * Automatic in-app update notification.
 *
 * Checks EAS Update on launch and when the app returns to the foreground
 * (throttled, silent offline). When the admin publishes an update, every
 * user sees this dialog inside the app and downloads only the changes —
 * no website and no whole new APK for JS/UI/logic updates.
 */
export function AppUpdatePrompt() {
  if (Platform.OS === "web") return null; // web reloads to latest; no OTA prompt
  const styles = useStyles();
  const { colors } = useTheme();
  const { downloadProgress, isUpdatePending, downloadedUpdate, currentlyRunning } = Updates.useUpdates();
  const [update, setUpdate] = useState<AppUpdateState>({
    phase: "idle",
    availableUpdateId: null,
    message: null,
  });
  const [decisionVisible, setDecisionVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const autoDownloadedFor = useRef<string | null>(null);
  const autoRestartedFor = useRef<string | null>(null);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => subscribeAppUpdate(setUpdate), []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void checkForAppUpdate(false);
    }, 1500);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void checkForAppUpdate(false);
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void promptDecisionNow().then((decision) => {
      if (active) setDecisionVisible(decision !== "hide");
    });
    return () => {
      active = false;
    };
  }, [update]);

  // A new update must show even if an older prompt was dismissed this
  // session, and it downloads automatically inside the dialog; the user
  // only chooses Restart now / Later once it is ready.
  useEffect(() => {
    if (update.phase === "available" && update.availableUpdateId &&
        autoDownloadedFor.current !== update.availableUpdateId) {
      autoDownloadedFor.current = update.availableUpdateId;
      setDismissed(false);
      void downloadAppUpdate();
    }
  }, [update.phase, update.availableUpdateId]);

  const pendingUpdateId = downloadedUpdate?.updateId || update.availableUpdateId || null;
  // Downloaded update is the one already running: stale pending state,
  // never ask for a second restart for the same update.
  const stalePending = !!pendingUpdateId && !!currentlyRunning?.updateId &&
    pendingUpdateId === currentlyRunning.updateId;
  const pendingReady = isUpdatePending && !stalePending;

  // The user already tapped Restart for this exact update once, but the
  // reload did not apply (black screen / app closed first). Finish that
  // one restart automatically on reopen instead of asking again. Only
  // one automatic retry: if it still does not apply, the prompt returns
  // with the error instead of looping.
  useEffect(() => {
    if (!pendingReady || !pendingUpdateId) return;
    if (autoRestartedFor.current === pendingUpdateId) return;
    let active = true;
    void getAppUpdateRestartRecord().then((record) => {
      if (!active || !record) return;
      if (record.updateId !== pendingUpdateId || record.attempts !== 1) return;
      autoRestartedFor.current = pendingUpdateId;
      setDismissed(true);
      setTimeout(() => { void restartForAppUpdate(pendingUpdateId); }, 600);
    });
    return () => { active = false; };
  }, [pendingReady, pendingUpdateId]);

  const visible = !dismissed && !restarting && (pendingReady || decisionVisible);
  if (!visible) return null;

  const ready = pendingReady || update.phase === "ready";
  const downloading = update.phase === "downloading";
  const percent = progressPercent(downloadProgress);

  return (
    <Modal transparent animationType="fade" visible={visible}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="app-update-prompt">
          <Text style={styles.title}>
            {ready ? "Update ready" : "New update available"}
          </Text>
          <Text style={styles.body}>
            {ready
              ? "The update is downloaded. Restart the app to apply it. Your patient data stays on this phone."
              : downloading
                ? `Downloading only the changes${percent != null ? `… ${percent}%` : "…"}`
                : "The administrator published an app update. Only the changes will download inside the app — no whole new app."}
          </Text>
          {downloading ? (
            <ActivityIndicator color={colors.brandPrimary} style={{ marginVertical: spacing.md }} />
          ) : null}
          {update.phase === "error" && update.message ? (
            <Text style={styles.error}>{update.message}</Text>
          ) : null}
          <View style={styles.actions}>
            {!ready && !downloading ? (
              <Pressable
                style={styles.secondaryBtn}
                onPress={() => {
                  setDismissed(true);
                  void snoozeAppUpdate();
                }}
                testID="app-update-later"
              >
                <Text style={styles.secondaryText}>Later</Text>
              </Pressable>
            ) : null}
            {ready ? (
              <>
                <Pressable
                  style={styles.secondaryBtn}
                  onPress={() => setDismissed(true)}
                  testID="app-update-restart-later"
                >
                  <Text style={styles.secondaryText}>Later</Text>
                </Pressable>
                <Pressable
                  style={styles.primaryBtn}
                  onPress={() => {
                    // Close the Modal BEFORE reloading: reloading with
                    // the Modal window open left a black screen and the
                    // update never applied, so reopening asked again.
                    setRestarting(true);
                    setDismissed(true);
                    setTimeout(() => { void restartForAppUpdate(pendingUpdateId); }, 350);
                  }}
                  testID="app-update-restart"
                >
                  <Text style={styles.primaryText}>Restart now</Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                style={[styles.primaryBtn, downloading && { opacity: 0.6 }]}
                disabled={downloading}
                onPress={() => void downloadAppUpdate()}
                testID="app-update-download"
              >
                <Text style={styles.primaryText}>
                  {downloading ? "Downloading…" : "Update now"}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  title: {
    fontFamily: fontFamily.bold,
    fontSize: fontSize.lg,
    color: colors.onSurface,
    marginBottom: spacing.sm,
  },
  body: {
    fontFamily: fontFamily.regular,
    fontSize: fontSize.base,
    color: colors.muted,
    lineHeight: 22,
  },
  error: {
    fontFamily: fontFamily.regular,
    fontSize: fontSize.sm,
    color: colors.onSurface,
    marginTop: spacing.sm,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
  primaryBtn: {
    backgroundColor: colors.brandPrimary,
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  primaryText: {
    fontFamily: fontFamily.semibold,
    fontSize: fontSize.base,
    color: colors.onBrandPrimary,
  },
  secondaryBtn: {
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  secondaryText: {
    fontFamily: fontFamily.semibold,
    fontSize: fontSize.base,
    color: colors.onSurface,
  },
}));
