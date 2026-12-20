import { createClient } from "@supabase/supabase-js";
import { AppState } from "react-native";
import * as SecureStore from "@/src/utils/secure-store";

// This repository is connected to the Ortho Logbook Supabase project.
// Environment values can override the public URL/key for separate deployments.
const SUPABASE_URL = String(process.env.EXPO_PUBLIC_SUPABASE_URL || "https://uutnmwsochqvcvkntmcb.supabase.co").trim().replace(/\/+$/, "");
const SUPABASE_PUBLISHABLE_KEY = String(process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_btGt_EivsT3JregmRaIW4Q_3npOVRy5").trim();
export const ORTHO_SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);

// Keep local/offline mode usable when a developer has not configured cloud
// credentials yet. This placeholder is never contacted by the reachability
// check or the auth bootstrap guards.
const CLIENT_URL = SUPABASE_URL || "https://supabase-not-configured.invalid";
const CLIENT_KEY = SUPABASE_PUBLISHABLE_KEY || "not-configured";

// Supabase session tokens are kept in the device's encrypted secure storage,
// not AsyncStorage, SQLite, backups, or source-controlled configuration.
const secureAuthStorage = {
  getItem: (key: string) => SecureStore.getItemAsync(key),
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  removeItem: (key: string) => SecureStore.deleteItemAsync(key),
};

export const supabase = createClient(CLIENT_URL, CLIENT_KEY, {
  db: { schema: "ortho_logbook" },
  auth: {
    storage: secureAuthStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
    flowType: "pkce",
  },
  realtime: {
    params: { eventsPerSecond: 10 },
  },
});

// React Native can suspend timers while the app is backgrounded. Explicitly
// pause Supabase token refresh in background and restart it as soon as the app
// returns, so the saved session does not become stale and force workspace
// reconnection after every app switch.
if (AppState.currentState === "active") {
  void supabase.auth.startAutoRefresh();
} else {
  void supabase.auth.stopAutoRefresh();
}
AppState.addEventListener("change", (state) => {
  if (state === "active") {
    void supabase.auth.startAutoRefresh();
  } else {
    void supabase.auth.stopAutoRefresh();
  }
});

/** Checks that this phone can actually reach the configured Supabase service. */
export async function checkSupabaseReachability(): Promise<boolean> {
  if (!ORTHO_SUPABASE_CONFIGURED) return false;
  const controller = new AbortController();
  // A 6s probe timed out on slow mobile data and showed "Offline" while the
  // untimed sync calls still succeeded. 10s still fails fast enough for a
  // genuinely dead connection.
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(SUPABASE_URL + "/auth/v1/health", {
      method: "GET",
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
      signal: controller.signal,
    });
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export const ORTHO_SUPABASE_SCHEMA = "ortho_logbook";
