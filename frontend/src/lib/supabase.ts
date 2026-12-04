import { createClient } from "@supabase/supabase-js";
import * as SecureStore from "expo-secure-store";

const SUPABASE_URL =
  process.env.EXPO_PUBLIC_SUPABASE_URL || "https://naqhkkugxykpwekbsacl.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_U9ivJfKAc60Hke83TRa9SQ_toDRtijT";

// Supabase session tokens are kept in the device's encrypted secure storage,
// not AsyncStorage, SQLite, backups, or source-controlled configuration.
const secureAuthStorage = {
  getItem: (key: string) => SecureStore.getItemAsync(key),
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  removeItem: (key: string) => SecureStore.deleteItemAsync(key),
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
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

/** Checks that this phone can actually reach the configured Supabase service. */
export async function checkSupabaseReachability(): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6_000);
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
export const ORTHO_SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
