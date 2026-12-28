import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Modal, Platform, Pressable, Text, View } from "react-native";

import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import {
  checkForAppUpdate,
  downloadAppUpdate,
  maybeAutoRestartPendingUpdate,
  restartForAppUpdate,
  retryAppUpdate,
  subscribeAppUpdate,
  type AppUpdateState,
} from "@/src/utils/app-update";
import { decidePrompt, progressPercent } from "@/src/utils/app-update-logic";

/**
 * Automatic in-app update status.
 *
 * Checks EAS Update on launch and when the app returns to the foreground.
 * An available update downloads automatically and the app restarts
 * automatically once when ready — there is no "Later"/dismiss that can
 * hide an update and stick a phone on an old version (1.6.23 stuck
 * phone, 2026-12-23). Only an error can be closed, and the next
 * launch/foreground checks again; a failed download is never marked
 * done. Loop protection (restart-record attempts, never restart the
 * update already running) lives in app-update.ts.
 */
export function AppUpdatePrompt() {
  const styles = useStyles();
  const { colors } = useTheme();
  // Rescue 1.6.56: no native updates hook on startup. The new APK
  // (embedded 1.6.55, carried-over pending/failed OTA state) opened and
  // immediately closed; the native hook reading that carried state at
  // first render is a prime suspect. The service state below drives the
  // prompt instead; native ON_LOAD still downloads OTA updates.
  const downloadProgress: number | undefined = undefined;
  const [update, setUpdate] = useState<AppUpdateState>({
    phase: "idle",
    availableUpdateId: null,
    message: null,
  });
  const [errorClosedFor, setErrorClosedFor] = useState<string | null>(null);
  const autoRestartTriedFor = useRef<string | null>(null);

  useEffect(() => {
    if (Platform.OS === "web") return;
    return subscribeAppUpdate(setUpdate);
  }, []);

  useEffect(() => {
    if (Platform.OS === "web") return;
    // Front on open (1.6.73): check ~1s after first paint, bypassing
    // the 60s throttle once per launch. Before, prompt mounted at 12s
    // + check at +8s, so no update notification showed on opening.
    const timer = setTimeout(() => {
      void checkForAppUpdate(false, { bypassThrottle: true });
    }, 1000);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void checkForAppUpdate(false);
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  const pendingUpdateId = update.availableUpdateId || null;
  const pendingReady = update.phase === "ready";

  // Update downloaded in an earlier session (native ON_LOAD check, or a
  // restart that did not apply): finish it with one automatic restart
  // on launch instead of asking. Attempts-capped in the service.
  useEffect(() => {
    if (Platform.OS === "web" || !pendingReady || !pendingUpdateId) return;
    if (autoRestartTriedFor.current === pendingUpdateId) return;
    autoRestartTriedFor.current = pendingUpdateId;
    void maybeAutoRestartPendingUpdate(pendingUpdateId);
  }, [pendingReady, pendingUpdateId]);

  if (Platform.OS === "web") return null; // web reloads to latest; no OTA prompt

  const decision = decidePrompt({
    // "restarting" must win over pendingReady: once the reload starts
    // the Modal hides even though the update is still pending, or the
    // reload happens with the Modal window open (black screen).
    phase: update.phase === "restarting" ? "restarting"
      : pendingReady && update.phase !== "error" && update.phase !== "restart-failed"
        ? "ready" : update.phase,
    availableUpdateId: pendingUpdateId,
    runningUpdateId: null,
    now: Date.now(),
  });
  const errorKey = update.phase === "error" || update.phase === "restart-failed"
    ? `${update.phase}:${update.availableUpdateId}:${update.message}` : null;
  const visible = update.phase !== "restarting" && decision !== "hide" && errorKey !== errorClosedFor &&
    (pendingReady || update.phase === "available" || update.phase === "downloading" ||
      update.phase === "ready" || update.phase === "error" ||
      update.phase === "restart-failed");
  if (!visible) return null;

  const restartFailed = update.phase === "restart-failed";
  const ready = !restartFailed && (pendingReady || update.phase === "ready");
  const downloading = update.phase === "downloading";
  const percent = progressPercent(downloadProgress);

  return (
    <Modal transparent animationType="fade" visible={visible}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="app-update-prompt">
          <Text style={styles.title}>
            {restartFailed ? "Update ready" : ready ? "Update ready" : "New update available"}
          </Text>
          <Text style={styles.body}>
            {(update.phase === "error" || restartFailed) && update.message
              ? update.message
              : ready
                ? (update.message ||
                  "Update downloaded. Installing now — the app will restart by itself. Your patient data stays on this phone.")
                : downloading
                  ? `Downloading only the changes${percent != null ? `… ${percent}%` : "…"}`
                  : "The administrator published an app update. Only the changes will download inside the app — no whole new app."}
          </Text>
          {downloading ? (
            <ActivityIndicator color={colors.brandPrimary} style={{ marginVertical: spacing.md }} />
          ) : null}
          <View style={styles.actions}>
            {update.phase === "error" || restartFailed ? (
              <>
                <Pressable
                  style={styles.secondaryBtn}
                  onPress={() => setErrorClosedFor(errorKey)}
                  testID="app-update-error-close"
                >
                  <Text style={styles.secondaryText}>Close</Text>
                </Pressable>
                <Pressable
                  style={styles.primaryBtn}
                  onPress={() => void retryAppUpdate()}
                  testID={restartFailed ? "app-update-retry-restart" : "app-update-retry"}
                >
                  <Text style={styles.primaryText}>{restartFailed ? "Install now" : "Try again"}</Text>
                </Pressable>
              </>
            ) : ready ? (
              <Pressable
                style={styles.primaryBtn}
                onPress={() => {
                  // restartForAppUpdate sets phase "restarting" first,
                  // which hides this Modal and waits for it to unmount
                  // before reloading (black-screen fix, all paths).
                  void restartForAppUpdate(pendingUpdateId, true);
                }}
                testID="app-update-restart"
              >
                <Text style={styles.primaryText}>Install now</Text>
              </Pressable>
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
