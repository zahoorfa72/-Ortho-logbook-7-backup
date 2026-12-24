import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { Platform } from "react-native";

import {
  automaticUpdatesEnabled,
  classifyAppUpdateError,
  classifyUpdateCheckReason,
  decideAutoUpdateAction,
  MAX_AUTO_RESTART_ATTEMPTS,
  shouldRunAutomaticUpdateCheck,
  type AppUpdatePhase,
} from "@/src/utils/app-update-logic";

// Legacy "Later" storage from older builds. Never honoured again (it
// hid updates and stuck a phone on 1.6.23); cleared on every check.
const LEGACY_SNOOZE_KEY = "ortho_app_update_snooze_v1";
const LAST_CHECK_KEY = "ortho_app_update_last_check_v1";
const AUTOMATIC_UPDATES_KEY = "ortho_automatic_updates_enabled_v1";
const RESTART_RECORD_KEY = "ortho_app_update_restart_v1";
// Direct install watchdog: reloadAsync normally restarts into the
// downloaded bundle within seconds. If the native reload stalls
// (the old white-screen hang), surface the honest fallback instead
// of leaving the phone waiting forever.
const RELOAD_WATCHDOG_MS = 8000;

/** Automatic updates switch (Settings, all roles): default ON, per phone. */
export async function getAutomaticUpdatesEnabled(): Promise<boolean> {
  try {
    return automaticUpdatesEnabled(await AsyncStorage.getItem(AUTOMATIC_UPDATES_KEY));
  } catch {
    return true;
  }
}

export async function setAutomaticUpdatesEnabled(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(AUTOMATIC_UPDATES_KEY, enabled ? "true" : "false");
  } catch {
    // Preference is a convenience; never block the app on it.
  }
}

export type AppUpdateState = {
  phase: AppUpdatePhase;
  availableUpdateId: string | null;
  message: string | null;
};

let state: AppUpdateState = { phase: "idle", availableUpdateId: null, message: null };
const listeners = new Set<(next: AppUpdateState) => void>();
let checkInFlight: Promise<AppUpdateState> | null = null;

function setState(next: AppUpdateState) {
  state = next;
  listeners.forEach((listener) => listener(state));
}

export function subscribeAppUpdate(listener: (next: AppUpdateState) => void) {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppUpdateState(): AppUpdateState {
  return state;
}

/** OTA updates only work in a release build linked to an EAS project. */
export function isAppUpdateConfigured(): boolean {
  if (Platform.OS === "web" || __DEV__) return false;
  const projectId = (Constants.expoConfig?.extra as any)?.eas?.projectId;
  return Boolean(Updates.isEnabled && projectId);
}

export function currentVersionLabel(): string {
  const version = Constants.expoConfig?.version || "1.1.3";
  const updateId = Updates.updateId ? ` · update ${String(Updates.updateId).slice(0, 8)}` : "";
  const channel = Updates.channel ? ` · ${Updates.channel}` : " · no channel";
  const runtime = Updates.runtimeVersion ? ` · runtime ${Updates.runtimeVersion}` : "";
  return `Version ${version}${channel}${runtime}${updateId}`;
}

function updateErrorMessage(error: any): { kind: string; message: string } {
  return classifyAppUpdateError({
    code: error?.code ? String(error.code) : "",
    message: String(error?.message || error || ""),
    channel: Updates.channel || "production",
    runtimeVersion: Updates.runtimeVersion || Constants.expoConfig?.version || "",
  });
}

function runningUpdateId(): string | null {
  return Updates.updateId ? String(Updates.updateId) : null;
}

async function clearLegacySnooze(): Promise<void> {
  try {
    await AsyncStorage.removeItem(LEGACY_SNOOZE_KEY);
  } catch {
    // Never block the update path on storage cleanup.
  }
}

/**
 * Check EAS Update for a newer JS bundle (only the changes, not a whole
 * new APK), download it automatically and restart automatically once
 * when ready. No "Later"/dismiss can hide an available update (the
 * 1.6.23 stuck phone). Automatic checks are throttled and fail silently
 * offline; a manual "Check for updates" always forces the full
 * check+download+restart and reports the real error text.
 */
export async function checkForAppUpdate(manual = false, options?: { bypassThrottle?: boolean }): Promise<AppUpdateState> {
  if (manual && checkInFlight) {
    // A manual tap must force a fresh check, never just return an
    // automatic check that may have been throttled or skipped.
    await checkInFlight.catch(() => undefined);
    return checkForAppUpdate(true);
  }
  if (checkInFlight) return checkInFlight;
  checkInFlight = (async () => {
    void clearLegacySnooze();
    const automaticEnabled = await getAutomaticUpdatesEnabled();
    // Automatic updates OFF: skip automatic checks silently. Manual
    // "Check for updates" (manual=true) always runs.
    if (!manual && !automaticEnabled) return state;
    if (!isAppUpdateConfigured()) {
      const next: AppUpdateState = {
        phase: Platform.OS === "web" ? "up-to-date" : "unavailable",
        availableUpdateId: null,
        message: Platform.OS === "web"
          ? "Web app updates itself: close this tab and open the link again for the latest version (" + currentVersionLabel() + ")."
          : "Updates are not set up in this build yet. The administrator must connect the free Expo account once and build the app again.",
      };
      setState(next);
      return next;
    }
    if (!manual && !options?.bypassThrottle) {
      try {
        const last = Number(await AsyncStorage.getItem(LAST_CHECK_KEY));
        if (!shouldRunAutomaticUpdateCheck(
          true,
          Number.isFinite(last) && last > 0 ? last : null,
          Date.now(),
        )) {
          return state;
        }
      } catch {
        // Continue with the check.
      }
    }
    setState({ ...state, phase: "checking" });
    try {
      const result = await Updates.checkForUpdateAsync();
      await AsyncStorage.setItem(LAST_CHECK_KEY, String(Date.now())).catch(() => undefined);
      if (result.isAvailable) {
        const manifest: any = (result as any).manifest;
        const availableId = manifest?.id ? String(manifest.id) : "available";
        // Already running this exact update: never prompt/download again.
        if (availableId === runningUpdateId()) {
          const next: AppUpdateState = {
            phase: "up-to-date",
            availableUpdateId: null,
            message: `You already have the latest published update (${currentVersionLabel()}).`,
          };
          setState(next);
          return next;
        }
        setState({ phase: "available", availableUpdateId: availableId, message: null });
        const action = decideAutoUpdateAction({
          phase: "available",
          availableUpdateId: availableId,
          runningUpdateId: runningUpdateId(),
          restartAttempts: 0,
          automaticEnabled,
          manual,
        });
        if (action === "download") return downloadAndRestart(manual);
        return state;
      }
      // Never claim "latest" when the native layer rejected the
      // server update (e.g. it black-screened once and anti-bricking
      // marked that update ID failed on this phone: the 1.6.23 stuck
      // phone). Surface the real reason so a screenshot names it; a
      // freshly published update ID is not failed-marked and applies.
      const reason = String((result as any).reason || "");
      // updateRejectedBySelectionPolicy = server update older than the
      // running bundle (fresh APK newer than channel OTA): already
      // up to date, never an error popup. See app-update-logic.
      const rejected = classifyUpdateCheckReason(reason) === "error";
      const next: AppUpdateState = {
        phase: rejected ? "error" : "up-to-date",
        availableUpdateId: null,
        message: rejected
          ? `Update found but this phone rejected it (${reason}). Tap Try again to retry; if it stays, close the app fully and open it again, then screenshot this line. (${currentVersionLabel()})`
          : `You already have the latest published update (${currentVersionLabel()}).`,
      };
      setState(next);
      return next;
    } catch (error: any) {
      // Report the REAL reason: only a genuine network failure may say
      // "check internet", and the real error text stays in the message.
      // Automatic checks stay silent and never block the app; the next
      // launch/foreground retries (a failed download is never marked
      // done, so it cannot stick the phone on an old version).
      const classified = updateErrorMessage(error);
      const next: AppUpdateState = {
        phase: manual
          ? (classified.kind === "no-published-update" ? "up-to-date"
            : classified.kind === "not-configured" ? "unavailable" : "error")
          : "idle",
        availableUpdateId: null,
        message: manual ? classified.message : null,
      };
      setState(next);
      return next;
    }
  })();
  try {
    return await checkInFlight;
  } finally {
    checkInFlight = null;
  }
}

/**
 * Background update sync (1.6.77): check + download only, never reload
 * while the user is away. The pending bundle installs on next open /
 * foreground through the normal ready path. Respects Automatic updates.
 */
export async function downloadAppUpdateInBackground(): Promise<AppUpdateState> {
  if (Platform.OS === "web" || !isAppUpdateConfigured()) return state;
  if (!(await getAutomaticUpdatesEnabled())) return state;
  if (checkInFlight || downloadInFlight) return state;
  try {
    const result = await Updates.checkForUpdateAsync();
    await AsyncStorage.setItem(LAST_CHECK_KEY, String(Date.now())).catch(() => undefined);
    if (!result.isAvailable) return state;
    const manifest: any = (result as any).manifest;
    const availableId = manifest?.id ? String(manifest.id) : "available";
    if (availableId === runningUpdateId()) return state;
    setState({ phase: "downloading", availableUpdateId: availableId, message: null });
    const fetched = await Updates.fetchUpdateAsync();
    const fetchedManifest: any = (fetched as any).manifest;
    const fetchedId = fetchedManifest?.id ? String(fetchedManifest.id) : availableId;
    if (fetchedId && fetchedId !== runningUpdateId()) {
      setState({ phase: "ready", availableUpdateId: fetchedId,
        message: "Update downloaded in background. Installing now — the app will restart by itself." });
    }
  } catch (error) {
    console.warn("[app-update] background download deferred:", error);
  }
  return state;
}

/** Manual download tap (prompt "Update now" / "Try again"): forces the
 * full download + restart, with the real error text on failure. */
export async function downloadAppUpdate(): Promise<AppUpdateState> {
  if (!isAppUpdateConfigured()) return checkForAppUpdate(true);
  if (!state.availableUpdateId) return checkForAppUpdate(true);
  return downloadAndRestart(true);
}

let downloadInFlight: Promise<AppUpdateState> | null = null;

/** Download only the changed bundle/assets, then restart automatically
 * once when ready (loop-capped by the restart record; manual always). */
async function downloadAndRestart(manual: boolean): Promise<AppUpdateState> {
  if (downloadInFlight) return downloadInFlight;
  downloadInFlight = (async () => {
    setState({ ...state, phase: "downloading", message: null });
    try {
      const result = await Updates.fetchUpdateAsync();
      const manifest: any = (result as any).manifest;
      const fetchedId = manifest?.id ? String(manifest.id) : state.availableUpdateId;
      // isNew=false with a different available id means this update was
      // already downloaded in an earlier session and is pending: it
      // still must restart to apply, not report "up to date".
      const pendingId = fetchedId && fetchedId !== runningUpdateId() ? fetchedId : null;
      if (!result.isNew && !pendingId) {
        const next: AppUpdateState = {
          phase: "up-to-date",
          availableUpdateId: null,
          message: `You already have the latest published update (${currentVersionLabel()}).`,
        };
        setState(next);
        return next;
      }
      const targetId = pendingId || state.availableUpdateId;
      const record = await getAppUpdateRestartRecord();
      const attempts = record && record.updateId === targetId ? record.attempts : 0;
      const action = decideAutoUpdateAction({
        phase: "ready",
        availableUpdateId: targetId,
        runningUpdateId: runningUpdateId(),
        restartAttempts: attempts,
        automaticEnabled: await getAutomaticUpdatesEnabled(),
        manual,
      });
      if (action === "restart") {
        const next: AppUpdateState = {
          phase: "ready",
          availableUpdateId: targetId,
          message: "Update downloaded. Installing now — the app will restart by itself. Your patient data stays on this phone.",
        };
        setState(next);
        // Direct install (1.6.76): BackHandler.exitApp() only finishes
        // the Android activity; reopening can resume the same process,
        // so the pending update never cold-starts and does not apply
        // (user report 2026-12-24). Expo's reloadAsync is the direct
        // apply path; the watchdog in restartForAppUpdate covers a
        // stalled reload with an honest swipe-away fallback.
        void restartForAppUpdate(targetId, manual);
        return next;
      }
      const next: AppUpdateState = {
        phase: "restart-failed",
        availableUpdateId: targetId,
        message: `Restart failed: update downloaded but could not apply automatically after ${MAX_AUTO_RESTART_ATTEMPTS} tries. Tap Install now, or swipe it away from recent apps and open it again.`,
      };
      setState(next);
      return next;
    } catch (error: any) {
      const classified = updateErrorMessage(error);
      const next: AppUpdateState = {
        phase: classified.kind === "no-published-update" ? "up-to-date" : "error",
        availableUpdateId: state.availableUpdateId,
        message: classified.message,
      };
      setState(next);
      return next;
    }
  })();
  try {
    return await downloadInFlight;
  } finally {
    downloadInFlight = null;
  }
}

/**
 * An update downloaded in an earlier session (native ON_LOAD check or
 * a restart that did not apply) is pending on launch: finish it with
 * one automatic restart instead of asking. Capped by the restart
 * record; never restarts the update already running; respects the
 * Automatic updates switch. Returns true when a restart was started.
 */
export async function maybeAutoRestartPendingUpdate(
  pendingUpdateId: string | null | undefined,
): Promise<boolean> {
  if (!pendingUpdateId || pendingUpdateId === runningUpdateId()) return false;
  const record = await getAppUpdateRestartRecord();
  const attempts = record && record.updateId === pendingUpdateId ? record.attempts : 0;
  const action = decideAutoUpdateAction({
    phase: "ready",
    availableUpdateId: pendingUpdateId,
    runningUpdateId: runningUpdateId(),
    restartAttempts: attempts,
    automaticEnabled: await getAutomaticUpdatesEnabled(),
    manual: false,
  });
  if (action !== "restart") {
    // Automatic restarts exhausted: surface Retry restart instead of
    // silently leaving the phone on the old version.
    if (attempts >= MAX_AUTO_RESTART_ATTEMPTS) {
      setState({
        phase: "restart-failed",
        availableUpdateId: pendingUpdateId,
        message: `Restart failed: update downloaded but could not apply automatically after ${MAX_AUTO_RESTART_ATTEMPTS} tries. Tap Install now, or swipe it away from recent apps and open it again.`,
      });
    }
    return false;
  }
  setState({
    phase: "ready",
    availableUpdateId: pendingUpdateId,
    message: "Update downloaded. Installing now — the app will restart by itself. Your patient data stays on this phone.",
  });
  await restartForAppUpdate(pendingUpdateId, false);
  return true;
}

export type AppUpdateRestartRecord = { updateId: string; attempts: number; at: number };

/** Which update the user already tapped Restart for, and how many times.
 * If the reload did not apply (black screen / app closed), the reopened
 * app finishes that ONE restart itself instead of asking again. */
export async function getAppUpdateRestartRecord(): Promise<AppUpdateRestartRecord | null> {
  try {
    const raw = await AsyncStorage.getItem(RESTART_RECORD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.updateId) return null;
    // Already running it: the restart worked, forget the record.
    if (Updates.updateId && String(parsed.updateId) === String(Updates.updateId)) {
      await AsyncStorage.removeItem(RESTART_RECORD_KEY).catch(() => undefined);
      return null;
    }
    return {
      updateId: String(parsed.updateId),
      attempts: Math.max(0, Number(parsed.attempts) || 0),
      at: Math.max(0, Number(parsed.at) || 0),
    };
  } catch {
    return null;
  }
}

let restartInFlight = false;

export async function restartForAppUpdate(
  updateId?: string | null,
  manual = true,
): Promise<void> {
  if (Platform.OS === "web") { (globalThis as any).window?.location?.reload?.(); return; }
  if (restartInFlight) return; // one restart only, double-tap safe
  const targetId = updateId || state.availableUpdateId || "";
  // Never restart into the update already running (restart loop /
  // second prompt). The restart worked; forget the record.
  if (targetId && targetId === runningUpdateId()) {
    await AsyncStorage.removeItem(RESTART_RECORD_KEY).catch(() => undefined);
    setState({
      phase: "up-to-date",
      availableUpdateId: null,
      message: `You already have the latest published update (${currentVersionLabel()}).`,
    });
    return;
  }
  restartInFlight = true;
  if (targetId) {
    try {
      const previous = await getAppUpdateRestartRecord();
      const previousAttempts =
        previous && previous.updateId === targetId ? previous.attempts : 0;
      // Automatic restarts are capped (loop protection); a manual
      // Restart tap is the user's explicit way through and always runs.
      if (!manual && previousAttempts >= MAX_AUTO_RESTART_ATTEMPTS) {
        restartInFlight = false;
        setState({
          phase: "restart-failed",
          availableUpdateId: targetId,
          message: `Restart failed: update downloaded but could not apply automatically after ${MAX_AUTO_RESTART_ATTEMPTS} tries. Tap Install now, or swipe it away from recent apps and open it again.`,
        });
        return;
      }
      const attempts = previousAttempts + 1;
      await AsyncStorage.setItem(RESTART_RECORD_KEY,
        JSON.stringify({ updateId: targetId, attempts, at: Date.now() }));
    } catch {
      // Record is a convenience; never block the restart on it.
    }
  }
  // Direct install: hide the Modal first (reloading with it open was
  // the black-screen path), wait for it to unmount, then reload into
  // the downloaded bundle. exitApp() is NOT the apply path: it only
  // finishes the activity and reopening may resume the old process.
  setState({
    phase: "restarting",
    availableUpdateId: targetId || state.availableUpdateId,
    message: "Installing update… the app will restart by itself.",
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const watchdog = setTimeout(() => {
    restartInFlight = false;
    setState({
      phase: "restart-failed",
      availableUpdateId: targetId || state.availableUpdateId,
      message: "Install did not finish. Tap Install now again, or swipe it away from recent apps and open it again — the downloaded update applies then, no second download.",
    });
  }, RELOAD_WATCHDOG_MS);
  try {
    await Updates.reloadAsync({
      reloadScreenOptions: { backgroundColor: "#F9F8F6", fade: false },
    });
    clearTimeout(watchdog);
    restartInFlight = false;
  } catch {
    clearTimeout(watchdog);
    restartInFlight = false;
    setState({
      phase: "restart-failed",
      availableUpdateId: targetId || state.availableUpdateId,
      message: "Install did not finish. Tap Install now again, or swipe it away from recent apps and open it again — the downloaded update applies then, no second download.",
    });
  }
}

/** Explicit retry after a failed restart/check (prompt + Settings).
 * Restart-failed retries the restart of the already-downloaded update
 * (no second download); any other failure retries check+download. */
export async function retryAppUpdate(): Promise<void> {
  if (state.phase === "restart-failed") {
    await restartForAppUpdate(state.availableUpdateId, true);
    return;
  }
  await downloadAppUpdate();
}
