import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { Platform } from "react-native";

import {
  automaticUpdatesEnabled,
  classifyAppUpdateError,
  decidePrompt,
  shouldRunAutomaticUpdateCheck,
  type AppUpdatePhase,
} from "@/src/utils/app-update-logic";

const SNOOZE_KEY = "ortho_app_update_snooze_v1";
const LAST_CHECK_KEY = "ortho_app_update_last_check_v1";
const AUTOMATIC_UPDATES_KEY = "ortho_automatic_updates_enabled_v1";
const RESTART_RECORD_KEY = "ortho_app_update_restart_v1";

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

async function readSnooze(): Promise<{ updateId: string | null; at: number | null }> {
  try {
    const raw = await AsyncStorage.getItem(SNOOZE_KEY);
    if (!raw) return { updateId: null, at: null };
    const parsed = JSON.parse(raw);
    return {
      updateId: typeof parsed?.updateId === "string" ? parsed.updateId : null,
      at: typeof parsed?.at === "number" ? parsed.at : null,
    };
  } catch {
    return { updateId: null, at: null };
  }
}

export async function snoozeAppUpdate(): Promise<void> {
  const updateId = state.availableUpdateId;
  setState({ ...state, phase: "idle" });
  if (!updateId) return;
  try {
    await AsyncStorage.setItem(SNOOZE_KEY, JSON.stringify({ updateId, at: Date.now() }));
  } catch {
    // Snooze is a convenience only; never block the app on it.
  }
}

export async function promptDecisionNow(): Promise<"show" | "hide" | "restart"> {
  const snooze = await readSnooze();
  return decidePrompt({
    phase: state.phase,
    availableUpdateId: state.availableUpdateId,
    snoozedUpdateId: snooze.updateId,
    snoozedAt: snooze.at,
    runningUpdateId: Updates.updateId ? String(Updates.updateId) : null,
    now: Date.now(),
  });
}

/**
 * Check EAS Update for a newer JS bundle (only the changes, not a whole
 * new APK). Automatic checks are throttled and fail silently offline;
 * manual checks report their result to the caller.
 */
export async function checkForAppUpdate(manual = false): Promise<AppUpdateState> {
  if (checkInFlight) return checkInFlight;
  checkInFlight = (async () => {
    // Automatic updates OFF: skip automatic checks silently. Manual
    // "Check for updates" (manual=true) always runs.
    if (!manual && !(await getAutomaticUpdatesEnabled())) return state;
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
    if (!manual) {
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
        if (Updates.updateId && availableId === String(Updates.updateId)) {
          const next: AppUpdateState = {
            phase: "up-to-date",
            availableUpdateId: null,
            message: `You already have the latest published update (${currentVersionLabel()}).`,
          };
          setState(next);
          return next;
        }
        const next: AppUpdateState = {
          phase: "available",
          availableUpdateId: availableId,
          message: null,
        };
        setState(next);
        return next;
      }
      const next: AppUpdateState = {
        phase: "up-to-date",
        availableUpdateId: null,
        message: `You already have the latest published update (${currentVersionLabel()}).`,
      };
      setState(next);
      return next;
    } catch (error: any) {
      // Report the REAL reason: only a genuine network failure may say
      // "check internet". No channel / nothing published for this
      // runtime is a configuration state, not the user's internet.
      // Automatic checks stay silent and never block the app.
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

/** Download only the changed bundle/assets, then offer a restart. */
export async function downloadAppUpdate(): Promise<AppUpdateState> {
  if (!isAppUpdateConfigured()) return checkForAppUpdate(true);
  setState({ ...state, phase: "downloading" });
  try {
    const result = await Updates.fetchUpdateAsync();
    const next: AppUpdateState = {
      phase: result.isNew ? "ready" : "up-to-date",
      availableUpdateId: state.availableUpdateId,
      message: result.isNew
        ? "Update downloaded. Restart the app to apply it."
        : "You already have the latest update.",
    };
    setState(next);
    return next;
  } catch (error: any) {
    const classified = updateErrorMessage(error);
    const next: AppUpdateState = {
      phase: classified.kind === "no-published-update" ? "up-to-date" : "error",
      availableUpdateId: state.availableUpdateId,
      message: classified.kind === "network"
        ? "Update download failed. Check internet and try again."
        : classified.message,
    };
    setState(next);
    return next;
  }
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

export async function restartForAppUpdate(updateId?: string | null): Promise<void> {
  if (Platform.OS === "web") { (globalThis as any).window?.location?.reload?.(); return; }
  if (restartInFlight) return; // one restart only, double-tap safe
  restartInFlight = true;
  const targetId = updateId || state.availableUpdateId || "";
  if (targetId) {
    try {
      const previous = await getAppUpdateRestartRecord();
      const attempts = previous && previous.updateId === targetId ? previous.attempts + 1 : 1;
      await AsyncStorage.setItem(RESTART_RECORD_KEY,
        JSON.stringify({ updateId: targetId, attempts, at: Date.now() }));
    } catch {
      // Record is a convenience; never block the restart on it.
    }
  }
  setState({ ...state, phase: "idle", availableUpdateId: null, message: null });
  try {
    // Light reload screen with spinner, never the black screen: the
    // default reload surface + the still-open prompt Modal left a black
    // screen that never applied, so reopening asked to restart again.
    try {
      await Updates.reloadAsync({
        reloadScreenOptions: {
          backgroundColor: "#F9F8F6",
          fade: true,
          spinner: { enabled: true, color: "#2F5D46", size: "large" },
        },
      });
    } catch {
      // Installed native runtime may reject reloadScreenOptions:
      // retry the plain reload immediately instead of showing the
      // Restart prompt again (the second-restart bug).
      await Updates.reloadAsync();
    }
  } catch (error: any) {
    restartInFlight = false;
    setState({
      phase: "ready",
      availableUpdateId: targetId || state.availableUpdateId,
      message: "Restart could not finish: " + String(error?.message || error || "unknown error") +
        ". Close the app fully and open it again; the downloaded update applies then, no second download.",
    });
  }
}
