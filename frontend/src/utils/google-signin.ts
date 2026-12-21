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
  if (webScopes && webTokenScopes) {
    const granted = new Set(webTokenScopes.split(/\s+/).filter(Boolean));
    if (webScopes.split(/\s+/).filter(Boolean).some((s) => !granted.has(s))) return false;
  }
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
    if (!tokenStillValid()) await requestTokenOnce("");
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
