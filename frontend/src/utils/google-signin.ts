import { Platform } from "react-native";

// Google sign-in: native module on Android/iOS; Google Identity Services
// (GIS) OAuth token client in the browser, same Drive/Gmail scopes.
// Web needs EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID (Web OAuth client in the same
// Google Cloud project, with the web app origin added as authorized
// JavaScript origin — see docs/web-app.md).
let webAccessToken = "";
let webEmail = "";
let webScopes = "";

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
  await new Promise<void>((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: webScopes,
      prompt,
      callback: (response: any) => {
        if (response?.access_token) {
          webAccessToken = response.access_token;
          resolve();
        } else {
          reject(Object.assign(new Error("Google sign-in was cancelled."), { code: "SIGN_IN_CANCELLED" }));
        }
      },
      error_callback: (error: any) => {
        reject(Object.assign(new Error(String(error?.message || "Google sign-in failed.")), { code: "SIGN_IN_CANCELLED" }));
      },
    });
    client.requestAccessToken({ prompt: prompt || "select_account" });
  });
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: "Bearer " + webAccessToken },
    });
    const info = await res.json().catch(() => ({}));
    webEmail = String(info?.email || webEmail || "");
  } catch {}
}

const webGoogleSignin = {
  configure(options: any) {
    webScopes = (options?.scopes || []).join(" ");
  },
  async hasPlayServices() { return true; },
  async signIn() {
    await webRequestToken("select_account");
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signInSilently() {
    if (!webAccessToken) await webRequestToken("");
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signOut() { webAccessToken = ""; webEmail = ""; },
  getCurrentUser() {
    return webEmail ? { user: { email: webEmail } } : null;
  },
  hasPreviousSignIn() { return !!webEmail; },
  async getTokens() {
    if (!webAccessToken) await webRequestToken("");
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
