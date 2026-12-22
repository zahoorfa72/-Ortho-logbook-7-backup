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
  | "up-to-date"
  | "unavailable"
  | "error";

export const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
// Launch/foreground checks must actually run when the app opens: the old
// 6-hour throttle (stamped even on failure) meant a newly published update
// showed nothing on open for hours. Only debounce rapid foreground flips.
export const UPDATE_CHECK_INTERVAL_MS = 60 * 1000;

/** True when the user tapped "Later" for this exact update recently. */
export function isSnoozed(
  snoozedUpdateId: string | null | undefined,
  snoozedAt: number | null | undefined,
  updateId: string | null | undefined,
  now: number,
): boolean {
  if (!snoozedUpdateId || !updateId || snoozedUpdateId !== updateId) return false;
  if (!snoozedAt || !Number.isFinite(snoozedAt)) return false;
  return now - snoozedAt < UPDATE_SNOOZE_MS;
}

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
 * - downloaded update waiting -> restart prompt (never snoozed away)
 * - available update, not snoozed for this update id -> show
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
  if (input.phase === "ready") return "restart";
  if (input.phase !== "available" && input.phase !== "downloading") return "hide";
  if (
    input.phase === "available" &&
    isSnoozed(input.snoozedUpdateId, input.snoozedAt, input.availableUpdateId, input.now)
  ) {
    return "hide";
  }
  return "show";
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
    return {
      kind: "network",
      message: "Could not reach the update server. Check internet and try again.",
    };
  }
  const detail = raw ? `: ${raw.slice(0, 160)}` : code ? `: ${code}` : "";
  return {
    kind: "unknown",
    message: `Could not check for updates${suffix}${detail}`,
  };
}
