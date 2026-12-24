/**
 * Pure decision logic for in-app OTA (only-changes) updates.
 *
 * Kept free of React Native / expo-updates imports so the rules can be
 * unit-tested directly (tests/app-update-guard.test.mjs extracts these
 * functions from source).
 */

export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "restarting"
  | "restart-failed"
  | "up-to-date"
  | "unavailable"
  | "error";

// Launch/foreground checks must actually run when the app opens: the old
// 6-hour throttle (stamped even on failure) meant a newly published update
// showed nothing on open for hours. Only debounce rapid foreground flips.
export const UPDATE_CHECK_INTERVAL_MS = 60 * 1000;

// NO snooze/"Later" (2026-12-23 stuck phone on 1.6.23): tapping Later
// hid that update for 24h and a downloaded update waited forever for a
// manual Restart tap, so a phone could sit on an old version while the
// server, channel and runtime were all correct. An available update now
// downloads automatically and restarts automatically once when ready.
// Loop protection is the restart record: at most this many automatic
// restart attempts for the same update id, then the prompt surfaces with
// the error and a manual Restart button instead of looping.
export const MAX_AUTO_RESTART_ATTEMPTS = 3;

/** Automatic updates preference: ON unless the user switched it off. */
export function automaticUpdatesEnabled(stored: string | null | undefined): boolean {
  return stored !== "false";
}

/** Automatic checks run only when enabled and not throttled; manual always runs. */
export function shouldRunAutomaticUpdateCheck(
  enabled: boolean,
  lastCheckedAt: number | null | undefined,
  now: number,
): boolean {
  return enabled && shouldAutoCheck(lastCheckedAt, now);
}

/** Automatic checks are throttled; manual checks always run. */
export function shouldAutoCheck(
  lastCheckedAt: number | null | undefined,
  now: number,
): boolean {
  if (!lastCheckedAt || !Number.isFinite(lastCheckedAt)) return true;
  return now - lastCheckedAt >= UPDATE_CHECK_INTERVAL_MS;
}

export type UpdatePromptDecision = "show" | "hide" | "restart";

/**
 * Decide what the in-app prompt shows.
 * - downloaded update waiting -> restart (automatic, see below)
 * - available/downloading update -> show (never hidden by an old
 *   snooze/dismiss stored on the phone; those fields are accepted only
 *   so old callers/fixtures keep compiling, and are ignored)
 * - everything else -> hide
 */
export function decidePrompt(input: {
  phase: AppUpdatePhase;
  availableUpdateId?: string | null;
  snoozedUpdateId?: string | null;
  snoozedAt?: number | null;
  // The update already running on this phone. The SAME update must never
  // prompt again (second-restart bug: after Restart the reopened app
  // asked to restart again for the update it was already running).
  runningUpdateId?: string | null;
  now: number;
}): UpdatePromptDecision {
  if (input.availableUpdateId && input.runningUpdateId &&
      input.availableUpdateId === input.runningUpdateId) return "hide";
  // Restarting: the reload is already starting. The prompt Modal MUST
  // be gone before reloadAsync -- reloading with the Modal window open
  // left the dark/black screen on every update (2026-12-23 screenshot).
  if (input.phase === "restarting") return "hide";
  if (input.phase === "ready") return "restart";
  // A failed restart / failed check MUST surface with a retry option
  // (2026-12-23 user: "if restart failed then it must retry option").
  // Before this, "error" fell through to "hide", so the prompt's
  // "Try again" button could never appear at all.
  if (input.phase === "restart-failed" || input.phase === "error") return "show";
  if (input.phase !== "available" && input.phase !== "downloading") return "hide";
  return "show";
}

/**
 * Classify a checkForUpdateAsync "not available" reason.
 * - noUpdateAvailableOnServer: server has nothing newer -> up to date.
 * - updateRejectedBySelectionPolicy: the server update is OLDER than
 *   the bundle already running (e.g. a freshly installed 1.6.61 APK
 *   while the channel still serves the 1.6.58 OTA). The phone is
 *   already newer; rejecting it is correct and must NOT show an
 *   error popup (2026-12-24 screenshot: "New update available /
 *   this phone rejected it" on an app that had just opened fine).
 * - anything else (e.g. updatePreviouslyFailed: anti-bricking marked
 *   the latest update failed-launch on this phone) -> error, surface
 *   the real reason with a retry option.
 */
export function classifyUpdateCheckReason(
  reason: string | null | undefined,
): "up-to-date" | "error" {
  const r = String(reason || "");
  if (!r || r === "noUpdateAvailableOnServer" ||
      r === "updateRejectedBySelectionPolicy") return "up-to-date";
  return "error";
}

export type AutoUpdateAction = "download" | "restart" | "none";

/**
 * Decide the automatic next step for an update.
 * - available (and not already running) -> download automatically
 * - downloaded/ready (and not already running) -> restart automatically,
 *   capped by the restart-record attempts so a reload that does not
 *   apply can never loop; a manual tap always restarts
 * - the update already running -> none, always (no second prompt/loop)
 * - automatic updates OFF blocks only the automatic path; a manual
 *   "Check for updates" forces download + restart regardless
 */
export function decideAutoUpdateAction(input: {
  phase: AppUpdatePhase;
  availableUpdateId?: string | null;
  runningUpdateId?: string | null;
  restartAttempts?: number | null;
  automaticEnabled: boolean;
  manual: boolean;
}): AutoUpdateAction {
  if (input.availableUpdateId && input.runningUpdateId &&
      input.availableUpdateId === input.runningUpdateId) return "none";
  if (!input.manual && !input.automaticEnabled) return "none";
  if (input.phase === "available") return "download";
  if (input.phase === "ready") {
    if (input.manual) return "restart";
    const attempts = Math.max(0, Number(input.restartAttempts) || 0);
    return attempts < MAX_AUTO_RESTART_ATTEMPTS ? "restart" : "none";
  }
  return "none";
}

/** Download progress as a whole percent, or null when unknown. */
export function progressPercent(progress: number | null | undefined): number | null {
  if (progress == null || !Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
}

export type AppUpdateErrorKind =
  | "network"
  | "no-published-update"
  | "not-configured"
  | "unknown";

/**
 * Classify a checkForUpdateAsync / fetchUpdateAsync failure honestly.
 *
 * Root cause of the false "Check internet" message (2026-12-21, internet
 * available): every error was reported as a network problem, while the
 * real causes were configuration — the Gradle-built APK embedded no
 * expo-channel-name (eas.json channels only apply to EAS Build) and no
 * workflow ever published an OTA update, so there was nothing on any
 * channel/runtime to find. Each kind gets its own plain message; only a
 * genuine network failure may mention the internet.
 */
export type AppUpdateErrorInput = {
  code?: string | null;
  message?: string | null;
  channel?: string | null;
  runtimeVersion?: string | null;
};
export type AppUpdateErrorClassification = { kind: AppUpdateErrorKind; message: string };

export function classifyAppUpdateError(
  input: AppUpdateErrorInput,
): AppUpdateErrorClassification {
  const code = String(input.code || "").trim();
  const raw = String(input.message || "").trim();
  const text = `${code} ${raw}`;
  const where = [
    input.channel ? `channel ${input.channel}` : "",
    input.runtimeVersion ? `runtime ${input.runtimeVersion}` : "",
  ].filter(Boolean).join(", ");
  const suffix = where ? ` (${where})` : "";
  if (/not configured|no channel|channel.*(missing|not set)|updates.*disabled|not enabled|no update url|missing.*url/i.test(text)) {
    return {
      kind: "not-configured",
      message: `App updates are not set up in this build${suffix}. Install the latest APK once; after that, only-changes updates work inside the app.`,
    };
  }
  if (/no compatible update|no updates? (available|published|found)|no manifest|manifest.*not found|branch.*not found|channel.*not found|404|no update.*for (this|the) (runtime|channel)/i.test(text)) {
    return {
      kind: "no-published-update",
      message: `No update has been published for this app version yet${suffix}. You already have the latest published update.`,
    };
  }
  if (/network|internet|offline|timed? ?out|unreachable|connection|ENOTFOUND|ECONN|socket|dns/i.test(text)) {
    // Keep the real error text visible (manual check must show why it
    // failed, not only a generic line) so a screenshot names the cause.
    const detail = raw ? ` (${raw.slice(0, 160)})` : code ? ` (${code})` : "";
    return {
      kind: "network",
      message: `Could not reach the update server. Check internet and try again.${detail}`,
    };
  }
  const detail = raw ? `: ${raw.slice(0, 160)}` : code ? `: ${code}` : "";
  return {
    kind: "unknown",
    message: `Could not check for updates${suffix}${detail}`,
  };
}
