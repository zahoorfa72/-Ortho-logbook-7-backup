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
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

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
  now: number;
}): UpdatePromptDecision {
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
