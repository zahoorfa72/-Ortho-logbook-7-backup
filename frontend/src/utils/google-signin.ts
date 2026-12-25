import { Platform } from "react-native";

// Google sign-in: native module on Android/iOS; Google Identity Services
// (GIS) OAuth token client in the browser, same Drive/Gmail scopes.
//
// Web persistence (fix "connect Google every time"): the connected email,
// access token, its expiry and granted scopes are kept in localStorage, so
// closing/reopening the tab or reloading keeps the same clinic account
// connected. GIS access tokens live about an hour and browsers get no
// refresh token, so an expired token is renewed silently with
// prompt:"" + login_hint=<saved email> — no account chooser. (The GIS
// parameter is login_hint; "hint" is ignored, which made silent renewal
// pick/fail on the wrong account when several are signed in.) The chooser
// (prompt:"select_account") is used only for an explicit Connect tap.
// Only an explicit Disconnect (signOut) forgets the account.
const LS_EMAIL = "ortho_web_google_email_v1";
const LS_TOKEN = "ortho_web_google_token_v1";
const LS_EXPIRES = "ortho_web_google_token_expires_v1";
const LS_SCOPES = "ortho_web_google_scopes_v1";
// Per-app-user isolation: each signed-in app user (admin/doctor/staff)
// has their own saved Google session on a shared browser/phone. One
// user connecting/disconnecting never touches another user's session.
let accountScope = "device";
const scoped = (key: string) => key + ":" + accountScope;

function lsGet(key: string): string {
  try { return String((globalThis as any).localStorage?.getItem(key) || ""); } catch { return ""; }
}
function lsSet(key: string, value: string) {
  try { (globalThis as any).localStorage?.setItem(key, value); } catch {}
}
function lsDel(key: string) {
  try { (globalThis as any).localStorage?.removeItem(key); } catch {}
}

let webAccessToken = "";
let webEmail = "";
let webScopes = "";
let webTokenExpiresAt = 0;
let webTokenScopes = "";
function loadScopedSession() {
  webEmail = lsGet(scoped(LS_EMAIL));
  webAccessToken = lsGet(scoped(LS_TOKEN));
  webTokenExpiresAt = Number(lsGet(scoped(LS_EXPIRES)) || 0) || 0;
  webTokenScopes = lsGet(scoped(LS_SCOPES));
  // Clinic Google is ONE shared account: if this app user has no saved
  // session but another app user on this browser already connected the
  // clinic account, adopt that session instead of showing Google
  // disconnected (note images/backup then never downloaded for other
  // users while admin saw them). Explicit Disconnect still forgets
  // only the current user's copy; reconnecting can switch accounts.
  if (!webEmail) {
    try {
      const ls:any=(globalThis as any).localStorage;
      for(let i=0;i<(ls?.length||0);i++){
        const k=String(ls.key(i)||"");
        if(k.startsWith(LS_EMAIL+":") && k!==scoped(LS_EMAIL) && lsGet(k)){
          const other=k.slice(LS_EMAIL.length+1);
          webEmail=lsGet(k);
          webAccessToken=lsGet(LS_TOKEN+":"+other);
          webTokenExpiresAt=Number(lsGet(LS_EXPIRES+":"+other)||0)||0;
          webTokenScopes=lsGet(LS_SCOPES+":"+other);
          persistWebSession();
          break;
        }
      }
    } catch {}
  }
  // One-time migration of the old unscoped session to the first app
  // user who opens the app after this update, then forget the shared
  // copy so no other user inherits it.
  if (!webEmail && lsGet(LS_EMAIL)) {
    webEmail = lsGet(LS_EMAIL);
    webAccessToken = lsGet(LS_TOKEN);
    webTokenExpiresAt = Number(lsGet(LS_EXPIRES) || 0) || 0;
    webTokenScopes = lsGet(LS_SCOPES);
    persistWebSession();
    lsDel(LS_EMAIL); lsDel(LS_TOKEN); lsDel(LS_EXPIRES); lsDel(LS_SCOPES);
  }
}
const tokenInFlight = new Map<string, Promise<void>>();
let lastRenewalFailureAt = 0;
const RENEWAL_COOLDOWN_MS = 60_000;
/** One shared silent-failure cooldown: when prompt:"none" renewal
 * fails (Google session lapsed / popup blocked), EVERY Drive call
 * used to retry GIS again — popup storm, slow failures, "Google
 * disconnected" feeling. Identity stays connected; explicit Renew /
 * Connect tap (gesture) always bypasses the cooldown. */
function silentCooldownActive(): boolean {
  return Date.now() - lastRenewalFailureAt < RENEWAL_COOLDOWN_MS;
}
function noteSilentFailure() { lastRenewalFailureAt = Date.now(); }
function noteTokenSuccess() { lastRenewalFailureAt = 0; }

function persistWebSession() {
  if (webEmail) lsSet(scoped(LS_EMAIL), webEmail); else lsDel(scoped(LS_EMAIL));
  if (webAccessToken) lsSet(scoped(LS_TOKEN), webAccessToken); else lsDel(scoped(LS_TOKEN));
  if (webTokenExpiresAt) lsSet(scoped(LS_EXPIRES), String(webTokenExpiresAt)); else lsDel(scoped(LS_EXPIRES));
  if (webTokenScopes) lsSet(scoped(LS_SCOPES), webTokenScopes); else lsDel(scoped(LS_SCOPES));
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

const GIS_LOAD_TIMEOUT_MS = 15_000;
let gisLoadInFlight: Promise<any> | null = null;
async function loadGis(): Promise<any> {
  const w: any = globalThis as any;
  if (w.google?.accounts?.oauth2) return w.google;
  if (!gisLoadInFlight) {
    gisLoadInFlight = new Promise<any>((resolve, reject) => {
      const script = document.createElement("script");
      let settled = false;
      const fail = () => {
        if (settled) return; settled = true;
        try { script.remove(); } catch {}
        reject(new Error("Google sign-in could not load. Check internet and try again."));
      };
      const timer = setTimeout(fail, GIS_LOAD_TIMEOUT_MS);
      script.src = "https://accounts.google.com/gsi/client";
      script.onload = () => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (w.google?.accounts?.oauth2) resolve(w.google);
        else { try { script.remove(); } catch {} reject(new Error("Google sign-in could not load. Check internet and try again.")); }
      };
      script.onerror = () => { clearTimeout(timer); fail(); };
      document.head.appendChild(script);
    }).finally(() => { gisLoadInFlight = null; });
  }
  return gisLoadInFlight;
}

async function webRequestToken(prompt: string, scopesOverride?: string): Promise<void> {
  const clientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID || "704134942807-qgpfmfuv85urck0kf69ab7uuor94nlsk.apps.googleusercontent.com";
  if (!clientId) {
    throw new Error(
      "Google Drive web setup is not finished: add EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID (Web OAuth client) and rebuild the web app. See docs/web-app.md.",
    );
  }
  const google = await loadGis();
  const loginHint = webEmail || undefined;
  const requestScope = accountScope;
  const TOKEN_REQUEST_TIMEOUT_MS = prompt === "none" ? 25_000 : 120_000;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      reject(Object.assign(
        new Error("Google authorization timed out. Tap Connect Google once to renew Drive access."),
        { code: prompt === "select_account" ? "SIGN_IN_CANCELLED" : "SIGN_IN_REQUIRED", googleError: "timeout" }));
    }, TOKEN_REQUEST_TIMEOUT_MS);
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: scopesOverride || webScopes,
      prompt,
      login_hint: loginHint,
      callback: (response: any) => {
        // App user switched while GIS was open: never save this
        // token under the new user's scope.
        if (accountScope !== requestScope) {
          done(() => reject(Object.assign(
            new Error("Google authorization needs reconnecting once."),
            { code: "SIGN_IN_REQUIRED", googleError: "scope-changed" })));
          return;
        }
        if (response?.access_token) {
          webAccessToken = response.access_token;
          const expiresIn = Number(response.expires_in || 3600);
          webTokenExpiresAt = Date.now() + Math.max(60, expiresIn) * 1000;
          webTokenScopes = String(response.scope || scopesOverride || webScopes || "");
          persistWebSession();
          noteTokenSuccess();
          done(resolve);
        } else {
          const detail = String(response?.error || response?.error_description || "");
          if (prompt === "none") noteSilentFailure();
          done(() => reject(Object.assign(
            new Error("Google authorization needs reconnecting once." + (detail ? " (" + detail + ")" : "")),
            { code: prompt === "select_account" ? "SIGN_IN_CANCELLED" : "SIGN_IN_REQUIRED", googleError: detail })));
        }
      },
      error_callback: (error: any) => {
        const type = String(error?.type || "");
        if (prompt === "none") noteSilentFailure();
        done(() => reject(Object.assign(
          new Error(String(error?.message || "Google authorization needs reconnecting once.") +
            (type ? " (" + type + ")" : "")),
          { code: prompt === "select_account" ? "SIGN_IN_CANCELLED" : "SIGN_IN_REQUIRED", googleError: type },
        )));
      },
    });
    client.requestAccessToken(loginHint ? { prompt, login_hint: loginHint } : { prompt });
  });
  const previousEmail = loginHint || "";
  try {
    const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
      headers: { Authorization: "Bearer " + webAccessToken },
    });
    if (res.ok) {
      const about = await res.json().catch(() => ({}));
      const info = { email: about?.user?.emailAddress || "" };
      if (info?.email) {
        // Silent renewal must stay on the same saved account for this
        // app user; a different Google identity is never adopted
        // silently (per-user isolation).
        if ((!prompt || prompt === "none") && previousEmail &&
            String(info.email).toLowerCase() !== previousEmail.toLowerCase()) {
          webAccessToken = ""; webTokenExpiresAt = 0;
          persistWebSession();
          throw Object.assign(
            new Error("Google authorization needs reconnecting once."),
            { code: "SIGN_IN_REQUIRED" });
        }
        webEmail = String(info.email);
      }
    }
  } catch (error: any) {
    if (error?.code === "SIGN_IN_REQUIRED") throw error;
  }
  if (accountScope !== requestScope) {
    throw Object.assign(new Error("Google authorization needs reconnecting once."),
      { code: "SIGN_IN_REQUIRED", googleError: "scope-changed" });
  }
  persistWebSession();
  scheduleTokenRenewal();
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
  const delay = webTokenExpiresAt - Date.now() - 10 * 60_000;
  // Already expired: do NOT retry every 5s forever (popup storm).
  // Gesture renewal + cooldown handles it; timer only pre-expiry.
  if (delay <= 0) { armGestureRenewal(); return; }
  renewalTimer = setTimeout(() => { void renewTokenSilently(); }, delay);
}
async function renewTokenSilently(force = false, gesture = false): Promise<void> {
  if (!webEmail) return;
  const expiresSoon = !webTokenExpiresAt || Date.now() > webTokenExpiresAt - 15 * 60_000;
  if (!force && tokenStillValid() && !expiresSoon) { scheduleTokenRenewal(); return; }
  if (!force && silentCooldownActive()) return;
  try {
    // In a real click, prompt:"" + login_hint renews with NO chooser
    // when Google session+consent are live, and can show sign-in in
    // the popup when they are not. prompt:"none" can never recover
    // a lapsed Google session, so it is only for non-gesture tries.
    await requestTokenOnce(gesture ? "" : "none");
    lastRenewalFailureAt = 0;
    autoRetryAttempt = 0;
    try { window.dispatchEvent(new CustomEvent("ortho-google-token-renewed")); } catch {}
  } catch {
    lastRenewalFailureAt = Date.now();
    armGestureRenewal();
  }
  scheduleTokenRenewal();
}
let renewalListenersArmed = false;
function armRenewalListeners() {
  if (renewalListenersArmed || typeof window === "undefined") return;
  renewalListenersArmed = true;
  const kick = () => { void renewTokenSilently(); };
  window.addEventListener("focus", kick);
  // No click-anywhere renewal: a GIS popup on an ordinary tap read as
  // "Google wants reconnect every time". Silent prompt:"none" on
  // focus/online/visible + explicit Renew tap only.
  window.addEventListener("online", kick);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") kick();
  });
  // Another tab renewed/disconnected Google: adopt its fresh token
  // for THIS app user instead of failing Drive calls with the stale
  // token this tab still holds in memory.
  window.addEventListener("storage", (e: any) => {
    const key = String(e?.key || "");
    if (!key.endsWith(":" + accountScope)) return;
    if (![LS_EMAIL, LS_TOKEN, LS_EXPIRES, LS_SCOPES].some((k) => key === scoped(k))) return;
    webEmail = lsGet(scoped(LS_EMAIL));
    webAccessToken = lsGet(scoped(LS_TOKEN));
    webTokenExpiresAt = Number(lsGet(scoped(LS_EXPIRES)) || 0) || 0;
    webTokenScopes = lsGet(scoped(LS_SCOPES));
    if (tokenStillValid()) noteTokenSuccess();
    scheduleTokenRenewal();
  });
}
let autoRetryAttempt = 0;
let autoRetryTimer: any = null;
/** Sign-out / app-user switch must kill pending Google timers, or a
 * retry armed for the previous user fires under the new scope. */
function cancelGoogleTimers() {
  if (renewalTimer) { clearTimeout(renewalTimer); renewalTimer = null; }
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  gestureRenewalArmed = false;
  autoRetryAttempt = 0;
}
function armGestureRenewal() {
  // AUTO RETRY, NO TAP (user 2026-12-26): identity stays connected;
  // only the ~1h token expired. Keep retrying silent prompt:"none"
  // renewal automatically with backoff 15s,30s,60s,2m,5m cap until
  // it succeeds — no tap, no popup ambush, single-flight so Drive
  // calls never storm GIS. Success resets the backoff.
  if (gestureRenewalArmed || !webEmail || tokenStillValid()) return;
  gestureRenewalArmed = true;
  const delay = Math.min(15_000 * 2 ** autoRetryAttempt, 5 * 60_000);
  autoRetryAttempt += 1;
  const armedScope = accountScope;
  autoRetryTimer = setTimeout(() => {
    autoRetryTimer = null;
    gestureRenewalArmed = false;
    if (accountScope !== armedScope) return;
    void renewTokenSilently(true);
  }, delay);
}

function requestTokenOnce(prompt: string, scopesOverride?: string): Promise<void> {
  // Keyed by prompt+scopes: tapping Connect while a silent attempt is
  // in flight must open the chooser, not join the silent failure.
  const key = prompt + "|" + (scopesOverride || "");
  let pending = tokenInFlight.get(key);
  if (!pending) {
    pending = webRequestToken(prompt, scopesOverride)
      .finally(() => { tokenInFlight.delete(key); });
    tokenInFlight.set(key, pending);
  }
  return pending;
}

const webGoogleSignin = {
  setAccountScope(scope: string) {
    const next = String(scope || "device").trim() || "device";
    if (next === accountScope && webEmail) return;
    cancelGoogleTimers();
    accountScope = next;
    loadScopedSession();
    if (webEmail && !tokenStillValid()) armGestureRenewal();
    else if (webEmail) void renewTokenSilently();
    scheduleTokenRenewal();
  },
  configure(options: any) {
    const scopes = (options?.scopes || []).join(" ");
    if (scopes) webScopes = scopes;
    if (!webEmail) loadScopedSession();
    void loadGis().catch(() => {});
    armRenewalListeners();
    if (webEmail && !tokenStillValid()) armGestureRenewal();
    else if (webEmail) void renewTokenSilently();
    scheduleTokenRenewal();
  },
  async hasPlayServices() { return true; },
  async signIn() {
    await requestTokenOnce("select_account");
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signInSilently(gesture = false) {
    // Explicit Renew tap (gesture) always renews, even if the token
    // has a few minutes left — otherwise "Renew" did nothing and
    // Drive broke minutes later. Silent tries respect the cooldown.
    if (gesture || !tokenStillValid()) {
      if (!webEmail) {
        throw Object.assign(new Error("No Google account connected yet."), { code: "SIGN_IN_REQUIRED" });
      }
      if (!gesture && silentCooldownActive()) {
        throw Object.assign(new Error("Google authorization needs reconnecting once."),
          { code: "SIGN_IN_REQUIRED", googleError: "cooldown" });
      }
      await requestTokenOnce(gesture ? "" : "none");
    }
    return { data: { user: { email: webEmail } }, user: { email: webEmail } };
  },
  async signOut() {
    cancelGoogleTimers();
    webAccessToken = ""; webEmail = ""; webTokenExpiresAt = 0; webTokenScopes = "";
    persistWebSession();
  },
  async clearCachedAccessToken(_token?: string) {
    // A late 401 for an OLD token must not clear a fresh token that
    // another Drive call already renewed.
    if (_token && webAccessToken && _token !== webAccessToken) return;
    webAccessToken = ""; webTokenExpiresAt = 0;
    persistWebSession();
  },
  getCurrentUser() {
    return webEmail ? { user: { email: webEmail } } : null;
  },
  hasPreviousSignIn() { return !!webEmail; },
  hasValidAccessToken() { return tokenStillValid(); },
  hasScope(scope: string) { return webTokenScopes.split(/\s+/).includes(scope); },
  async addScopes(options: any) {
    const extra = (options?.scopes || []).filter((sc: string) => !webTokenScopes.split(/\s+/).includes(sc));
    if (!extra.length && tokenStillValid()) return { data: { user: { email: webEmail } } };
    const all = Array.from(new Set([...(webScopes ? webScopes.split(/\s+/) : []), ...(options?.scopes || [])])).join(" ");
    await requestTokenOnce("", all);
    return { data: { user: { email: webEmail } } };
  },
  async getTokens() {
    if (!tokenStillValid()) {
      if (silentCooldownActive()) {
        throw Object.assign(new Error("Google authorization needs reconnecting once."),
          { code: "SIGN_IN_REQUIRED", googleError: "cooldown" });
      }
      try { await requestTokenOnce("none"); }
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
