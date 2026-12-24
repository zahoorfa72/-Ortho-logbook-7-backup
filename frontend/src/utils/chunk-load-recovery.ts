// Web async-route chunk recovery.
//
// Production web uses async routes: each screen is a hashed JS chunk
// (e.g. _expo/static/js/web/patient-form-<hash>.js). A tab opened before a
// deploy still references the OLD hash; after the deploy replaces gh-pages
// that file is gone, so opening the screen throws
// "Loading module .../patient-form-<hash>.js failed" and the user lands on
// the crash screen. A single reload fetches the new entry + new hashes and
// fixes it. Reload at most once per cooldown window so a genuinely broken
// deploy shows the crash screen instead of looping forever.

export const CHUNK_RELOAD_KEY = "ortho-chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_PATTERNS = [
  /loading module .* failed/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /failed to load .*\.js/i,
  /chunk .* failed/i,
  /loading module/i,
];

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

type ReloadEnv = {
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  reload: () => void;
  now: () => number;
};

function defaultEnv(): ReloadEnv | null {
  // Web only: in React Native `window` is an alias of the global
  // object, so a window check does NOT early-return on Android.
  // `document` exists only in a real browser.
  if (typeof document === "undefined" || typeof window === "undefined") return null;
  let storage: ReloadEnv["storage"] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return { storage, reload: () => window.location.reload(), now: () => Date.now() };
}

/**
 * If `error` is a chunk-load failure, reload the page once (per cooldown).
 * Returns true when a reload was triggered. Without sessionStorage we cannot
 * prove we have not already reloaded, so we never auto-reload (no loop risk);
 * the crash screen's manual Reload button remains.
 */
export function maybeAutoReloadForChunkError(error: unknown, env?: ReloadEnv | null): boolean {
  if (!isChunkLoadError(error)) return false;
  const resolved = env === undefined ? defaultEnv() : env;
  if (!resolved || !resolved.storage) return false;
  const now = resolved.now();
  const last = Number(resolved.storage.getItem(CHUNK_RELOAD_KEY) ?? 0);
  if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_COOLDOWN_MS) {
    return false;
  }
  try {
    resolved.storage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  resolved.reload();
  return true;
}

let installed = false;

/** Catch chunk failures that surface outside React (unhandled rejection /
 * window error) as well as through the error boundaries. Web only. */
export function installChunkLoadRecovery(): void {
  if (installed || typeof document === "undefined" || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("unhandledrejection", (event) => {
    if (maybeAutoReloadForChunkError(event.reason)) event.preventDefault();
  });
  window.addEventListener("error", (event) => {
    maybeAutoReloadForChunkError(event.error ?? event.message);
  });
}
