// AI pill suggestion (1.7.3): opening app/web after >=2 hours,
// AI pill grows + "Try Ortho AI" bubble for 4s, then real size.
// Not every open: last-open timestamp is local device only.
export const AI_SUGGEST_AFTER_MS = 2 * 60 * 60 * 1000;
export const AI_SUGGEST_SHOW_MS = 4000;
export const AI_LAST_OPEN_KEY = "ortho_ai_last_open_v2"; // v2: first open after 1.7.4 shows once (testable)
export function shouldShowAiSuggestion(lastOpen: number | null, now: number): boolean {
  // 1.7.4: first open after update shows once so user sees/tests it;
  // after that only when away >= 2 hours.
  if (!lastOpen || !Number.isFinite(lastOpen)) return true;
  return now - lastOpen >= AI_SUGGEST_AFTER_MS;
}
