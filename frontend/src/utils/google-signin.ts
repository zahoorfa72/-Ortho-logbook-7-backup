import { Platform } from "react-native";

// Google sign-in: native module on Android/iOS; Google Identity Services
// (GIS) OAuth token client in the browser, same Drive/Gmail scopes.
//
// Web persistence (fix "connect Google every time"): the connected email,
// access token, its expiry and granted scopes are kept in localStorage, so
// closing/reopening the tab or reloading keeps the same clinic account
// connected. GIS access tokens live about an hour and browsers get no
// refresh token, so an expired token is renewed silently with
// prompt:"" + hint=<saved email> — no account chooser. The chooser
// (prompt:"select_account") is used only for an explicit Connect tap.
// Only an explicit Disconnect (signOut) forgets the account.
const LS_EMAIL = "ortho_web_google_email_v1";
const LS_TOKEN = "ortho_web_google_token_v1";
const LS_EXPIRES = "ortho_web_google_token_expires_v1";
const LS_SCOPES = "ortho_web_google_scopes_v1";

function lsGet(key: string): string {
  try { return String((globalThis as any).localStorage?.getItem(key) || ""); } catch { return ""; }
}
function lsSet(key: string, value: string) {
  try { (globalThis as any).localStorage?.setItem(key, value); } catch {}
}
function lsDel(key: string) {
  try { (globalThis as any).localStorage?.removeItem(key); } catch {}
}

let webAccessToken = lsGet(LS_TOKEN);
let webEmail = lsGet(LS_EMAIL);
let webScopes = "";
let webTokenExpiresAt = Number(lsGet(LS_EXPIRES) || 0) || 0;
let webTokenScopes = lsGet(LS_SCOPES);
let tokenInFlight: Promise<void> | null = null;

function persistWebSession() {
  if (webEmail) lsSet(LS_EMAIL, webEmail); else lsDel(LS_EMAIL);
  if (webAccessToken) lsSet(LS_TOKEN, webAccessToken); else lsDel(LS_TOKEN);
  if (webTokenExpiresAt) lsSet(LS_EXPIRES, String(webTokenExpiresAt)); else lsDel(LS_EXPIRES);
  if (webTokenScopes) lsSet(LS_SCOPES, webTokenScopes); else lsDel(LS_SCOPES);
}
function tokenStillValid(): boolean {
  if (!webAccessToken) return false;
  if (webTokenExpiresAt && Date.now() > webTokenExpiresAt - 60_000) return false;
  // Only the Drive scope decides Drive-token validity. Requiring every
  // configured scope (Gmail send too) invalidated a perfectly good Drive
  // token from an older connect and forced a reconnect every time.
  if (webTokenScopes && !webTokenScopes.split(/\s+/).includes("https://www.googleapis.com/auth/drive")) return false;
  return true;
}

async function loadGis(): Promise<any> {
  const w: any = globalThis as any;
  if (w.google?.accounts?.oauth2) return w.google;
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Google sign-in could not load. Check internet and try again."));
    document.head.appendChild(script);
  });
  return w.google;
}

async function webRequestToken(prompt: string): Promise<void> {
  const clientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID || "704134942807-qgpfmfuv85urck0kf69ab7uuor94nlsk.apps.googleusercontent.com";
  if (!clientId) {
    throw new Error(
      "Google Drive web setup is not finished: add EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID (Web OAuth client) and rebuild the web app. See docs/web-app.md.",
    );
  }
  const google = await loadGis();
  const hint = webEmail || undefined;
  await new Promise<void>((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: webScopes,
      prompt,
      hint,
      callback: (response: any) => {
        if (response?.access_token) {
          webAccessToken = response.access_token;
          const expiresIn = Number(response.expires_in || 3600);
          webTokenExpiresAt = Date.now() + Math.max(60, expiresIn) * 1000;
          webTokenScopes = String(response.scope || webScopes || "");
          persistWebSession();
          resolve();
        } else if (prompt) {
          reject(Object.assign(new Error("Google sign-in was cancelled."), { code: "SIGN_IN_CANCELLED" }));
        } else {
          reject(Object.assign(new Error("Google authorization needs reconnecting once."), { code: "SIGN_IN_REQUIRED" }));
        }
      },
      error_callback: (error: any) => {
        reject(Object.assign(
          new Error(String(error?.message || (prompt ? "Google sign-in failed." : "Google authorization needs reconnecting once."))),
          { code: prompt ? "SIGN_IN_CANCELLED" : "SIGN_IN_REQUIRED" },
        ));
      },
    });
    client.requestAccessToken(hint ? { prompt, hint } : { prompt });
  });
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: "Bearer " + webAccessToken },
    });
    if (res.ok) {
      const info = await res.json().catch(() => ({}));
      if (info?.email) webEmail = String(info.email);
    }
  } catch {}
  persistWebSession();
}

let gestureRenewalArmed = false;
let renewalTimer: any = null;
/**
 * GIS silent renewal opens a popup; browsers block it outside a user
 * gesture, so an expired token made every auto backup/PDF upload fail
 * with "connect again" even though the account stayed connected. Renew
 * proactively before expiry, and if that is blocked, arm a one-time
 * renewal on the next tap/click anywhere (a real gesture) instead of
 * asking the user to reconnect in Settings.
 */
function scheduleTokenRenewal() {
  if (renewalTimer) { clearTimeout(renewalTimer); renewalTimer = null; }
  if (!webEmail || !webTokenExpiresAt) return;
  const delay = Math.max(5_000, webTokenExpiresAt - Date.now() - 5 * 60_000);
  renewalTimer = setTimeout(() => { void renewTokenSilently(); }, delay);
}
async function renewTokenSilently(): Promise<void> {
  if (!webEmail || tokenStillValid()) { scheduleTokenRenewal(); return; }
  try {
    await requestTokenOnce("");
  } catch {
    armGestureRenewal();
  }
  scheduleTokenRenewal();
}
function armGestureRenewal() {
  if (gestureRenewalArmed || typeof document === "undefined") return;
  gestureRenewalArmed = true;
  const handler = () => {
    document.removeEventListener("pointerdown", handler, true);
    gestureRenewalArmed = false;
    void renewTokenSilently();
  };
  document.addEventListener("pointerdown", handler, true);
}

function requestTokenOnce(prompt: string): Promise<void> {
  if (!tokenInFlight) {
    tokenInFlight = webRequestToken(prompt).finally(() => { tokenInFlight = null; });
  }
  return tokenInFlight;
}

const webGoogleSignin = {
  configure(options: any) {
    const scopes = (options?.scopes || []).join(" ");
    if (scopes) webScopes = scopes;
    if (webEmail && !tokenStillValid()) armGestureRenewal();
    scheduleTokenRenewal();
  },
  async hasPlayServices() { return true; },
  async signIn() {
    await requestTokenOnce("select_account");
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signInSilently() {
    if (!tokenStillValid()) {
      if (!webEmail) {
        throw Object.assign(new Error("No Google account connected yet."), { code: "SIGN_IN_REQUIRED" });
      }
      await requestTokenOnce("");
    }
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signOut() {
    webAccessToken = ""; webEmail = ""; webTokenExpiresAt = 0; webTokenScopes = "";
    persistWebSession();
  },
  async clearCachedAccessToken(_token?: string) {
    webAccessToken = ""; webTokenExpiresAt = 0;
    persistWebSession();
  },
  getCurrentUser() {
    return webEmail ? { user: { email: webEmail } } : null;
  },
  hasPreviousSignIn() { return !!webEmail; },
  hasValidAccessToken() { return tokenStillValid(); },
  async getTokens() {
    if (!tokenStillValid()) {
      try { await requestTokenOnce(""); }
      catch (error) { armGestureRenewal(); throw error; }
    }
    return { accessToken: webAccessToken, idToken: "" };
  },
};

export const statusCodes = {
  PLAY_SERVICES_NOT_AVAILABLE: "PLAY_SERVICES_NOT_AVAILABLE",
  SIGN_IN_CANCELLED: "SIGN_IN_CANCELLED",
  SIGN_IN_REQUIRED: "SIGN_IN_REQUIRED",
};

export const GoogleSignin: any =
  Platform.OS === "web"
    ? webGoogleSignin
    : require("@react-native-google-signin/google-signin").GoogleSignin;
