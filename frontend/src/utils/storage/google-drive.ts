import { GoogleSignin, statusCodes } from "@/src/utils/google-signin";
import * as Crypto from "expo-crypto";
import { NativeModules, Platform } from "react-native";
import * as FileSystem from "expo-file-system/legacy";
import { exportUnencryptedBackup, exportUnencryptedBackupData, exportIncrementalBackup, exportIncrementalBackupData, prepareIncrementalSnapshotCacheFromBackupData, commitIncrementalSnapshotCache, pruneBackupPhotoAssets, stripPatientPhotosDeep, type BackupFilter } from "@/src/utils/storage/backup";
import { markBackupTaken } from "@/src/utils/backup-reminder";
import { storage } from "@/src/utils/storage";
import { db, initializeDatabase } from "@/src/db/database";
import { archiveEligiblePatientImages, archivePatientImagesForPatient, getLocalPatientImageArchives, getPatientArchivePdfBytes, getPatientImageArchive, installPatientImageArchivePdf, installPatientImageArchivePdfBytes, localPatientPdfInfo, removePatientImageArchive, setPatientImageArchiveDriveState, type PatientImageArchive } from "@/src/utils/storage/patient-image-archive";
import { setDriveSyncState } from "@/src/utils/storage/drive-sync-status";
import { decidePatientPdfUpload, isPatientPdfConfirmedOnDrive, mergeNoteImageDriveEntries, type NoteImageDriveEntry } from "@/src/utils/patient-image-policy";

const LAST_DRIVE_BACKUP_KEY = "ortho_drive_last_successful_backup";
const LAST_DRIVE_CONTENT_HASH_KEY = "ortho_drive_last_uploaded_content_hash";
const MASTER_MIGRATION_KEY = "ortho_drive_master_migration_v2";
const MASTER_LOCAL_SNAPSHOT_VERSION_KEY = "ortho_drive_master_local_snapshot_v1";
const MONTH_ARCHIVE_CURSOR_KEY = "ortho_drive_month_archive_cursor_v1";
const DRIVE_SCOPE_VERSION_KEY = "ortho_drive_scope_version";
const DRIVE_SCOPE_VERSION = "full-drive-gmail-v1";
export async function getLastDriveBackupStatus(): Promise<string | null> {
  return (await storage.secureGet(LAST_DRIVE_BACKUP_KEY, "")) || null;
}

// Full Drive access is needed to discover backups created by earlier app builds or under a different file authorization.
export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const BACKUP_NAME = "Ortho Logbook Backup.orbackup"; // legacy all-time master name
function sixMonthMasterName(date: Date = new Date()): string {
  const year = date.getFullYear();
  const half = date.getMonth() < 6 ? "H1" : "H2";
  return "Ortho Logbook Backup - Master " + year + "-" + half + ".orbackup";
}
function isSixMonthMasterName(name: string): boolean {
  return /^Ortho Logbook Backup - Master \d{4}-H[12]\.orbackup$/i.test(name);
}
function halfYearArchiveName(year: number, half: "H1" | "H2"): string {
  return "Ortho Logbook Backup - " + half + " " + year + ".orbackup";
}
function isHalfYearArchiveName(name: string): boolean {
  return /^Ortho Logbook Backup - H[12] \d{4}\.orbackup$/i.test(name) || /^Ortho Logbook Backup - Archive \d{4}-H[12]\.orbackup$/i.test(name);
}
function previousCompletedHalfYear(date: Date = new Date()): { year: number; half: "H1" | "H2" } {
  return date.getMonth() >= 6 ? { year: date.getFullYear(), half: "H1" } : { year: date.getFullYear() - 1, half: "H2" };
}
function isMasterBackupName(name: string): boolean {
  return name === BACKUP_NAME ||
    name === "Ortho Logbook Backup - All Time.orbackup" ||
    isSixMonthMasterName(name);
}
// The rolling change journal. It is NOT a full backup: it holds only rows
// changed since its master baseline, so it must never be restored on its own
// — but it must be listed and selectable, composed with its master.
const CHANGES_BACKUP_NAME = "Ortho Logbook Backup Changes.orbackup";
function isChangesBackupName(name: string): boolean {
  return /^Ortho Logbook Backup Changes\.orbackup$/i.test(name) ||
    /^Ortho Logbook Backup - Month \d{4}-\d{2} Changes\.orbackup$/i.test(name);
}
const BACKUP_FOLDER_NAME = "Ortho Logbook Backups";
const PATIENT_IMAGE_PDF_FOLDER = "Patient Image PDFs";
const PENDING_PATIENT_PDF_DELETE_KEY = "ortho_pending_patient_pdf_drive_deletes_v1";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";

let configured = false;
let accessTokenInFlight: Promise<string> | null = null;
// The clinic Google email saved at connect time. getCurrentUser() is
// in-memory only and null after every app restart until a silent restore
// runs, so screens checking it synchronously showed "not connected" and
// asked to connect again every time even though the account was saved.
let savedGoogleEmail = "";
let savedGoogleScope = "";
let googleScopeGeneration = 0;
// Per-app-user isolation: the saved Google account belongs to the
// signed-in app user (admin/doctor/staff), not the whole phone/browser.
// Connect once per user; only that user's manual Disconnect forgets it.
async function googleAccountScope(): Promise<string> {
  try {
    const current = await storage.secureGet("ortho_current_user", "");
    const scope = String(current || "").trim();
    return scope || "device";
  } catch { return "device"; }
}
async function applyGoogleScope(): Promise<string> {
  const scope = await googleAccountScope();
  if (scope !== savedGoogleScope) {
    savedGoogleScope = scope;
    savedGoogleEmail = "";
    googleScopeGeneration += 1;
  }
  try { GoogleSignin.setAccountScope?.(scope); } catch {}
  return scope;
}
// SecureStore keys allow only [\w.-]: the old ":" scoped key threw on
// Android, so the per-user saved Google email never persisted and the
// account looked disconnected after restart. Underscore + sanitize.
const scopedEmailKey = (scope: string) =>
  "ortho_drive_account_email_" + String(scope || "device").replace(/[^\w.-]/g, "_");
const scopedBackupEmailKey = (scope: string) =>
  "ortho_drive_account_email_backup_" + String(scope || "device").replace(/[^\w.-]/g, "_");
// Email is not a secret. Keep an AsyncStorage copy too: SecureStore can
// become unreadable after an APK signing/keystore change, which made
// Android look Google-disconnected on every reopen despite a live
// native Google session. Token itself is never stored here.
async function persistGoogleEmail(scope: string, email: string) {
  savedGoogleEmail = email; savedGoogleScope = scope;
  await storage.secureSet(scopedEmailKey(scope), email).catch(() => false);
  await storage.secureSet("ortho_drive_account_email", email).catch(() => false);
  await storage.setItem("ortho_drive_account_email_backup", email).catch(() => false);
  await storage.setItem(scopedBackupEmailKey(scope), email).catch(() => false);
}

// Serialize manual backup, automatic sync and archive maintenance. A second
// operation used to restart progress near 100% and repeat huge uploads.
let masterBaselineInFlight = false;
let driveOperationQueue: Promise<void> = Promise.resolve();
let queuedDriveOperationCount = 0;
function queueDriveOperation<T>(operation: () => Promise<T>, onProgress?: (stage: string) => void): Promise<T> {
  const alreadyQueued = queuedDriveOperationCount > 0;
  queuedDriveOperationCount += 1;
  if (alreadyQueued) onProgress?.("Waiting for the current Google Drive transfer to finish…");
  const result = driveOperationQueue.then(operation, operation);
  driveOperationQueue = result.then(() => undefined, () => undefined);
  return result.finally(() => {
    queuedDriveOperationCount = Math.max(0, queuedDriveOperationCount - 1);
  });
}

function configure() {
  if (configured) return;
  // iOS needs its own OAuth client id (EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID,
  // see docs/ios-install.md); Android uses the package/SHA-1 client.
  const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID || undefined;
  // Drive scope ONLY for the everyday connect/renew: also requesting
  // gmail.send made silent renewal fail / show consent again whenever
  // Gmail was not granted, so Google looked disconnected every time
  // (specially web). Gmail scope is added only when actually sending.
  GoogleSignin.configure({ scopes: [GOOGLE_DRIVE_SCOPE], iosClientId, webClientId: process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID || "704134942807-qgpfmfuv85urck0kf69ab7uuor94nlsk.apps.googleusercontent.com" });
  configured = true;
}

export async function connectGoogleAccount(options?: { switchAccount?: boolean }) {
  configure();
  const scope = await applyGoogleScope();
  try {
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    // Connect/renew must NEVER sign out first: that forgot the saved
    // account, so cancelling or a failed renewal disconnected Google
    // every time. Only an explicit switch-account tap (already
    // connected, native chooser) clears the native session, and the
    // saved email below is kept until the new sign-in succeeds.
    if (options?.switchAccount && Platform.OS !== "web") {
      try { await GoogleSignin.signOut(); } catch {}
    }
    const result = await GoogleSignin.signIn();
    if (!result || result.type === "cancelled") throw new Error("Google account selection was cancelled.");
    const current = GoogleSignin.getCurrentUser();
    if (!current?.user?.email) throw new Error("Google account was not returned.");
    await persistGoogleEmail(scope, current.user.email);
    await storage.secureSet(DRIVE_SCOPE_VERSION_KEY, DRIVE_SCOPE_VERSION);

    // The clinic uses one shared Google identity on all staff devices.
    // Do not create per-user Drive permissions: every device connects the
    // clinic account and accesses its existing Patient Image PDFs folder.
    return current.user.email;
  } catch (error: any) {
    if (error?.code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) {
      throw new Error("Google Play Services is unavailable or needs an update on this phone.");
    }
    if (error?.code === statusCodes.SIGN_IN_CANCELLED) {
      throw new Error("Google account selection was cancelled.");
    }
    const detail = String(error?.message || error || "");
    if (/access_denied|403|not completed the Google verification|developer-approved testers|testing/i.test(detail)) {
      throw new Error(
        "Google blocked this sign-in because the Ortho Logbook OAuth consent screen is still in Testing mode or this account is not an approved test user (Error 403: access_denied). The Google Cloud project owner must add this exact email under Google Auth Platform → Audience → Test users, or complete Google's OAuth verification and publish the app. This cannot be fixed by changing the phone or reconnecting repeatedly."
      );
    }
    throw new Error(detail || "Unable to connect the Google account.");
  }
}

/** Renew the short Drive token for the SAVED account, no chooser.
 * Web: prompt:"" + login_hint inside the tap gesture. Android: silent
 * Play-services renewal, never sign-out first. Only explicit Change
 * account (connectGoogleAccount switchAccount) shows the chooser. */
export async function renewGoogleAccount(): Promise<string> {
  configure();
  await applyGoogleScope();
  const saved = await loadSavedGoogleEmail();
  if (!saved && !GoogleSignin.getCurrentUser()?.user?.email) {
    return connectGoogleAccount();
  }
  await GoogleSignin.signInSilently(true);
  const email = GoogleSignin.getCurrentUser()?.user?.email || saved;
  if (!email) throw new Error("Google account was not returned.");
  savedGoogleEmail = email;
  return email;
}

export async function disconnectGoogleAccount() {
  // Manual disconnect only, and only this app user's saved Google
  // account. Other users on this phone/browser stay connected.
  configure();
  const scope = await applyGoogleScope();
  const email = savedGoogleEmail || await loadSavedGoogleEmail();
  savedGoogleEmail = "";
  try { await storage.secureRemove(scopedEmailKey(scope)); } catch {}
  try { await storage.removeItem("ortho_drive_account_email_backup"); } catch {}
  try { await storage.removeItem(scopedBackupEmailKey(scope)); } catch {}
  try {
    const legacy = String((await storage.secureGet("ortho_drive_account_email", "")) || "");
    if (legacy && email && legacy.toLowerCase() === email.toLowerCase()) {
      await storage.secureRemove("ortho_drive_account_email");
    }
  } catch {}
  try {
    const nativeEmail = GoogleSignin.getCurrentUser()?.user?.email || "";
    if (Platform.OS === "web" || !email ||
        nativeEmail.toLowerCase() === email.toLowerCase()) {
      await GoogleSignin.signOut();
    }
  } catch {}
}

export function getConnectedGoogleAccount(): string | null {
  configure();
  // Scoped saved email is the truth for this app user; a native session
  // belonging to another app user must not show as this user's account.
  if (savedGoogleEmail) return savedGoogleEmail;
  return GoogleSignin.getCurrentUser()?.user?.email || null;
}

async function loadSavedGoogleEmail(): Promise<string> {
  const scope = await applyGoogleScope();
  const generation = googleScopeGeneration;
  if (!savedGoogleEmail) {
    try {
      savedGoogleEmail = String((await storage.secureGet(scopedEmailKey(scope), "")) ||
        (await storage.getItem(scopedBackupEmailKey(scope), "")) || "");
      if (generation !== googleScopeGeneration) return "";
      if (!savedGoogleEmail) {
        // Migrate shared/AsyncStorage saved email to this app user.
        const legacy = String((await storage.secureGet("ortho_drive_account_email", "")) ||
          (await storage.getItem("ortho_drive_account_email_backup", "")) || "");
        if (legacy && generation === googleScopeGeneration) await persistGoogleEmail(scope, legacy);
      }
      if (!savedGoogleEmail && Platform.OS !== "web") {
        // Android native session survives app restart even when saved
        // email storage was lost. Adopt it silently, no chooser.
        try {
          if (GoogleSignin.hasPreviousSignIn?.()) await GoogleSignin.signInSilently();
          const nativeEmail = GoogleSignin.getCurrentUser()?.user?.email || "";
          if (nativeEmail && generation === googleScopeGeneration) await persistGoogleEmail(scope, nativeEmail);
        } catch {}
      }
    } catch {}
  }
  return savedGoogleEmail;
}

// Rehydrate a previously authorized account without showing an account chooser.
export async function restoreGoogleAccountSilently(): Promise<string | null> {
  configure();
  const saved = await loadSavedGoogleEmail();
  try {
    const currentEmail = GoogleSignin.getCurrentUser()?.user?.email;
    if (currentEmail && (!saved || currentEmail.toLowerCase() === saved.toLowerCase())) {
      savedGoogleEmail = currentEmail; return currentEmail;
    }
    if (!saved) return null;
    await GoogleSignin.signInSilently();
    const email = GoogleSignin.getCurrentUser()?.user?.email || saved || null;
    if (email && saved && email.toLowerCase() !== saved.toLowerCase()) return saved;
    if (email) await persistGoogleEmail(await googleAccountScope(), email);
    return email;
  } catch {
    // A failed silent token renewal (offline, web popup blocked) does not
    // disconnect the saved clinic account; identity stays connected and
    // the next Drive call / user tap renews the short token.
    return saved || null;
  }
}

const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
async function ensureGmailScope(): Promise<void> {
  if (GoogleSignin.hasScope?.(GMAIL_SEND_SCOPE)) return;
  if (GoogleSignin.addScopes) {
    await GoogleSignin.addScopes({ scopes: [GMAIL_SEND_SCOPE] });
  }
}
export async function connectGoogleGmailAccount(): Promise<string> {
  const email = getConnectedGoogleAccount() || await restoreGoogleAccountSilently() || await connectGoogleAccount();
  await ensureGmailScope();
  const tokens = await GoogleSignin.getTokens();
  if (!tokens.accessToken) throw new Error("Google did not return an access token for Gmail.");
  return email;
}

export async function getGoogleGmailAccessToken(): Promise<string> {
  configure();
  let email = getConnectedGoogleAccount() || await restoreGoogleAccountSilently();
  if (!email) email = await connectGoogleAccount();
  await ensureGmailScope();
  const tokens = await GoogleSignin.getTokens();
  if (!tokens.accessToken) throw new Error("Google did not return an access token for Gmail.");
  return tokens.accessToken;
}

/** True when the connected Google account already granted gmail.send
 * (the low-stock Gmail setup). Checked silently: never shows a chooser
 * or consent popup, so automatic email on app open cannot nag. */
export function hasGmailSendScopeGranted(): boolean {
  try {
    if (GoogleSignin.hasScope?.(GMAIL_SEND_SCOPE)) return true;
    const scopes = GoogleSignin.getCurrentUser()?.scopes;
    return Array.isArray(scopes) && scopes.includes(GMAIL_SEND_SCOPE);
  } catch { return false; }
}

const GMAIL_CONSENT_DECLINED_KEY = "ortho_gmail_consent_declined_at";
/** Automatic sends must not re-prompt consent on every app open after
 * the user cancelled it once; an explicit test-email tap still tries. */
export async function gmailConsentDeclinedRecently(): Promise<boolean> {
  try {
    const at = Date.parse(String((await storage.secureGet(GMAIL_CONSENT_DECLINED_KEY, "")) || ""));
    return Number.isFinite(at) && Date.now() - at < 24 * 60 * 60 * 1000;
  } catch { return false; }
}

/**
 * Send one plain-text email through the Gmail API from the connected
 * Google account — the exact same path the low-stock alert email uses
 * (gmail.googleapis.com messages/send + gmail.send scope). No Brevo /
 * Supabase secret needed; the clinic Google already set up for
 * low-stock email is the sender.
 */
export async function sendGmailApiMessage(input: { to: string; subject: string; text: string; html?: string }): Promise<void> {
  const to = String(input.to || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("Invalid doctor email address: " + to);
  let token: string;
  try {
    token = await getGoogleGmailAccessToken();
  } catch (e: any) {
    const detail = String(e?.message || e || "");
    if (/cancel|consent|access_denied|SIGN_IN_CANCELLED/i.test(detail) || e?.code === statusCodes.SIGN_IN_CANCELLED) {
      try { await storage.secureSet(GMAIL_CONSENT_DECLINED_KEY, new Date().toISOString()); } catch {}
      throw new Error("Gmail permission was not granted on this device. Connect the clinic Google account (same as low-stock email) and allow Gmail sending once.");
    }
    throw e;
  }
  try { await storage.secureRemove(GMAIL_CONSENT_DECLINED_KEY); } catch {}
  // RFC 2047 encoded-word subject so patient names / dashes never mojibake.
  const subject = "=?UTF-8?B?" + btoa(unescape(encodeURIComponent(String(input.subject || "")))) + "?=";
  const b64 = (v: string) => btoa(unescape(encodeURIComponent(v)));
  const raw = input.html
    ? "To: " + to + "\r\nSubject: " + subject +
      "\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"ortho-email-boundary\"\r\n\r\n" +
      "--ortho-email-boundary\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
      b64(String(input.text || "")) +
      "\r\n--ortho-email-boundary\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
      b64(String(input.html)) + "\r\n--ortho-email-boundary--"
    : "To: " + to + "\r\nSubject: " + subject +
      "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
      b64(String(input.text || ""));
  const encoded = btoa(unescape(encodeURIComponent(raw))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: encoded }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String((body as any)?.error?.message || "Gmail send failed (HTTP " + response.status + ")"));
}

async function resolveAccessToken(): Promise<string> {
  configure();
  // Never launch the account chooser from a PDF/backup button tap.
  // Recover a previously authorized account silently. Account selection or
  // first-time consent remains an explicit action in Drive Settings.
  let current = GoogleSignin.getCurrentUser();
  const saved = await loadSavedGoogleEmail();
  if (!current && (GoogleSignin.hasPreviousSignIn() || saved)) {
    try {
      await GoogleSignin.signInSilently();
      current = GoogleSignin.getCurrentUser();
    } catch {
      // Explain how to reconnect instead of showing a chooser on each button tap.
    }
  }
  if (!current && !saved) {
    throw new Error("Google Drive is not connected in this app. Open Settings → Google Drive and connect your account once, then retry.");
  }
  const savedEmail = saved || current?.user?.email || "";
  // Clinic Google is one shared account on the device/browser: if a
  // live session exists (connected under another app user), adopt it
  // for this user instead of failing every Drive read — that left
  // note images visible to admin only and other users with a blank
  // note. Only an explicit Connect/Disconnect changes the account.
  if (current?.user?.email &&
      (!saved || current.user.email.toLowerCase() !== saved.toLowerCase())) {
    savedGoogleEmail = current.user.email;
    try {
      const scope = await googleAccountScope();
      savedGoogleScope = scope;
      await storage.secureSet(scopedEmailKey(scope), current.user.email);
    } catch {}
  }
  try {
    let tokens;
    try {
      tokens = await GoogleSignin.getTokens();
    } catch (tokenError: any) {
      // Silent renewal once before asking the user: native Play services
      // and web GIS both renew the short token without a chooser when
      // the saved account is still authorized.
      if (saved) {
        await GoogleSignin.signInSilently().catch(() => {});
        tokens = await GoogleSignin.getTokens();
      } else throw tokenError;
    }
    if (!tokens.accessToken) throw new Error("Google did not return a Drive access token. Reconnect Google Drive from Settings.");
    return tokens.accessToken;
  } catch (error: any) {
    if (error?.code === statusCodes.SIGN_IN_REQUIRED || error?.code === "NO_SAVED_CREDENTIAL_FOUND") {
      // Account is saved/connected (Settings shows it); only the short
      // Drive token needs renewal, which needs one tap in the browser.
      throw new Error(savedEmail
        ? "Google connected: " + savedEmail + ". Tap Connect Google once to renew Drive access, then retry."
        : "Google Drive authorization expired. Reconnect it once from Settings → Google Drive, then retry.");
    }
    throw error;
  }
}

// react-native-google-signin cannot safely run concurrent getTokens calls.
// All Drive operations share the same in-flight token request.
async function accessToken(): Promise<string> {
  if (!accessTokenInFlight) {
    accessTokenInFlight = resolveAccessToken().finally(() => {
      accessTokenInFlight = null;
    });
  }
  return accessTokenInFlight;
}

// A cached access token can be expired while GoogleSignin.getTokens()
// keeps returning it. Clearing the cache first is what forces a fresh
// token; retrying with accessToken() alone reuses the same dead token
// and the upload fails with the same token error forever.
async function freshAccessToken(staleToken?: string, force = false): Promise<string> {
  // Web: clearing a still-valid token forces a GIS renewal popup, which
  // browsers block outside a tap — that made auto backup/PDF upload fail
  // with a token error while Settings showed Google connected. Only a
  // real 401 (force) clears the token; pre-upload keeps the valid one.
  if (!force && Platform.OS === "web" && GoogleSignin.hasValidAccessToken?.()) {
    return accessToken();
  }
  try { await GoogleSignin.clearCachedAccessToken?.(staleToken); } catch {}
  return accessToken();
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 30000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error: any) {
    if (controller.signal.aborted) throw new Error("Google Drive request timed out after " + Math.round(timeoutMs / 1000) + " seconds. Check your connection and retry.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function driveRequest(url: string, init: RequestInit = {}, authRetried = false) {
  const token = await accessToken();
  const extraHeaders = init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
    ? Object.entries(init.headers as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    : [];
  const requestInit: RequestInit = {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...Object.fromEntries(extraHeaders) },
  };
  // Retry transient network failures for read requests only. Retrying POST/PATCH/DELETE
  // blindly can duplicate folders or mutate Drive records twice if the first request succeeded.
  const canRetry = String(init.method || "GET").toUpperCase() === "GET";
  let response: Response | null = null;
  let lastNetworkError: any = null;
  for (let attempt = 0; attempt < (canRetry ? 3 : 1); attempt++) {
    try {
      response = await fetchWithTimeout(url, requestInit, 30000);
      lastNetworkError = null;
      break;
    } catch (error: any) {
      lastNetworkError = error;
      if (!canRetry || attempt >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  if (!response) {
    throw new Error("Google Drive connection failed after retrying. Check internet access and Google account permission, then retry. " + String(lastNetworkError?.message || ""));
  }
  if (response.status === 401 && !authRetried) {
    // Token expired/revoked mid-session (web tokens live ~1 hour): drop
    // only the token, renew silently for the same saved account, retry
    // once. A 401 means Drive did not process the request, so retrying
    // even a write cannot duplicate it. No account chooser here.
    await freshAccessToken(token, true);
    return driveRequest(url, init, true);
  }
  if (!response.ok) {
    let message = `Google Drive request failed (HTTP ${response.status}).`;
    try {
      const body = await response.json();
      message = body?.error?.message || message;
    } catch {}
    if (response.status === 403) {
      message += " Connected Google: " + (getConnectedGoogleAccount() || "unknown") +
        ". If this is not the clinic account, Settings -> Google Drive -> Change account to the clinic Google; if it is, admin must share Ortho Logbook Backups + Patient Image PDFs (Editor) with this exact account.";
    }
    throw new Error(message);
  }
  return response;
}

async function findLatestBackupCandidates() {
  // Search Drive itself, including files in folders and backups created by older app builds.
  // Drive search can also return a folder whose name contains "Ortho Logbook Backup";
  // folders are not backup files and must never be selected for media download.
  const q = encodeURIComponent("name contains 'Ortho Logbook Backup' and mimeType != 'application/vnd.google-apps.folder' and trashed = false");
  const files: any[] = [];
  let pageToken = "";
  do {
    const tokenParam = pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "";
    const response = await driveRequest(
      `${DRIVE_API}?q=${q}&spaces=drive&pageSize=100&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,modifiedTime,size,mimeType,parents),nextPageToken${tokenParam}`,
    );
    const data = await response.json();
    if (Array.isArray(data.files)) files.push(...data.files);
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken);
  return files.filter((file: any) =>
    file?.id &&
    file.mimeType !== "application/vnd.google-apps.folder" &&
    String(file.name || "").toLowerCase().includes("ortho logbook backup")
  );
}

function driveBackupName(filter: BackupFilter): string {
  if (filter.type === "month") {
    const month = String(filter.value || "").trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Enter the month as YYYY-MM before backing up.");
    return `Ortho Logbook Backup - Month ${month}.orbackup`;
  }
  if (filter.type === "year") {
    const year = String(filter.value || "").trim();
    if (!/^\d{4}$/.test(year)) throw new Error("Enter the year as YYYY before backing up.");
    return `Ortho Logbook Backup - Year ${year}.orbackup`;
  }
  if (filter.type === "date") {
    const date = String(filter.value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Enter the date as YYYY-MM-DD before backing up.");
    return `Ortho Logbook Backup - Date ${date}.orbackup`;
  }
  // One full master file is updated throughout each six-month period. Restore
  // can still filter any month/year inside the selected master without separate
  // monthly snapshot files.
  return sixMonthMasterName();
}

async function findBackupByName(name: string) {
  const q = encodeURIComponent("name = '" + name.replace(/'/g, "\'") + "' and trashed = false");
  const response = await driveRequest(`${DRIVE_API}?q=${q}&spaces=drive&pageSize=50&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,modifiedTime,size,mimeType,parents,owners(emailAddress),capabilities(canEdit,canAddChildren))`);
  const data = await response.json();
  const files = (Array.isArray(data.files) ? data.files : [])
    .filter((item: any) => item?.id && item.mimeType !== "application/vnd.google-apps.folder");
  if (!files.length) return null;
  // Duplicates with same name exist when several phones/accounts created
  // journal/master. Picking merely NEWEST stranded Dr Rizwan: newest copy
  // could be view-only for his connected Google, so every PATCH failed
  // forever while writable clinic copy sat beside it. Rank writable,
  // then owned by connected account, then newest.
  const connected = String(getConnectedGoogleAccount() || "").toLowerCase();
  const rank = (f: any) => {
    const writable = f.capabilities?.canEdit !== false;
    const owners = (Array.isArray(f.owners) ? f.owners : []).map((o: any) => String(o?.emailAddress || "").toLowerCase());
    const own = !!connected && owners.includes(connected);
    return (writable ? 0 : 4) + (own ? 0 : 2);
  };
  return files.slice().sort((a: any, b: any) =>
    rank(a) - rank(b) ||
    Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || "")))[0] || null;
}

async function writeHalfYearArchiveUnlocked(year: number, half: "H1" | "H2", onProgress?: (stage: string) => void, overwrite = false) {
  if (!Number.isInteger(year) || year < 2000 || year > 2200) throw new Error("Choose a valid archive year.");
  const value = String(year) + "-" + half;
  const name = halfYearArchiveName(year, half);
  const existing = await findBackupByName(name);
  if (existing?.id && !overwrite) {
    return { id: String(existing.id), name, modifiedTime: String(existing.modifiedTime || ""), skipped: true, period: value };
  }
  onProgress?.("Preparing " + value + " dated records only (January–June or July–December)…");
  const backup: any = await exportUnencryptedBackupData({ type: "halfyear", value }, onProgress);
  backup.filter = { type: "halfyear", value };
  backup.incremental = false;
  delete backup.changedTables; delete backup._rowDelta; delete backup.deletedIds;
  delete backup.fullTables; delete backup._baselineKey; delete backup._updateCount;
  pruneBackupPhotoAssets(backup);
  const uploaded: any = await uploadContent(JSON.stringify(backup), existing?.id ? String(existing.id) : undefined, onProgress, name);
  const uploadedId = String(uploaded?.id || existing?.id || "");
  if (!uploadedId) throw new Error("Google Drive did not return an ID for the " + value + " archive.");
  // Uploads create files in Drive root; keep archives with the other backups.
  await moveBackupFileIntoBackupFolder(uploadedId, name);
  onProgress?.("Verifying " + value + " archive can be restored…");
  const verified: any = await downloadDriveJsonValidated(uploadedId, onProgress);
  if (verified?.app !== "Ortho Logbook" || !Array.isArray(verified.patients) ||
      !Array.isArray(verified.inventory) || !Array.isArray(verified.users) ||
      verified?.filter?.type !== "halfyear" || String(verified?.filter?.value || "") !== value) {
    throw new Error("The uploaded " + value + " archive failed restore validation. Keep the complete master and retry.");
  }
  return { ...uploaded, id: uploadedId, name, skipped: false, period: value, verified: true };
}

async function ensurePreviousHalfYearArchive(onProgress?: (stage: string) => void) {
  const period = previousCompletedHalfYear();
  try { return await writeHalfYearArchiveUnlocked(period.year, period.half, onProgress, false); }
  catch (error) {
    console.warn("[drive-backup] completed half-year archive was not created; full master remains available", error);
    onProgress?.("The complete Drive master is safe; the completed H1/H2 archive can be retried from Sync & Backup.");
    return null;
  }
}

export function createPreviousHalfYearArchiveToGoogleDrive(onProgress?: (stage: string) => void): Promise<any> {
  const period = previousCompletedHalfYear();
  return queueDriveOperation(() => writeHalfYearArchiveUnlocked(period.year, period.half, onProgress, true), onProgress);
}


export async function listGoogleDriveBackups(): Promise<{id:string;name:string;modifiedTime:string;size?:string;period?:string;kind?:string;folder?:string}[]> {
  // List every restorable file: current Master, older Masters, H1/H2
  // archives, and the rolling Changes journal, so the user can pick
  // All-time / half-year / period data to restore. The Changes journal used
  // to be filtered out here even though Drive search finds it — the filter
  // below only accepted master/archive/month/year names — so a user who
  // could see "Ortho Logbook Backup Changes.orbackup" in Drive could never
  // select it in the app.
  const isListableBackupName = (name: string) =>
    isMasterBackupName(name) ||
    isHalfYearArchiveName(name) ||
    isChangesBackupName(name) ||
    /^Ortho Logbook Backup - Month \d{4}-\d{2}\.orbackup$/i.test(name) ||
    /^Ortho Logbook Backup - Year \d{4}\.orbackup$/i.test(name);
  const mapFile = (file: any, backupFolderId: string | null = null, inSharedFolder = false) => {
    const name = String(file?.name || "Ortho Logbook Backup");
    let period = "all-time";
    let kind = "master";
    const monthMatch = /^Ortho Logbook Backup - Month (\d{4}-\d{2})\.orbackup$/i.exec(name);
    const yearMatch = /^Ortho Logbook Backup - Year (\d{4})\.orbackup$/i.exec(name);
    if (isChangesBackupName(name)) {
      // The journal holds only edits made since its master baseline. It is
      // listed first (it carries the newest modified time) and restores by
      // composing with that master — never on its own.
      period = "changes";
      kind = "changes";
    } else if (monthMatch) { period = monthMatch[1]; kind = "period"; }
    else if (yearMatch) { period = yearMatch[1]; kind = "period"; }
    else if (isHalfYearArchiveName(name)) {
      const m = name.match(/(H[12])\s*(\d{4})|(\d{4})-(H[12])/i);
      if (m) period = (m[1] && m[2]) ? (m[2] + "-" + m[1].toUpperCase()) : (m[3] + "-" + String(m[4] || "").toUpperCase());
      else period = "half-year";
      kind = "archive";
    } else if (isSixMonthMasterName(name)) {
      const m = name.match(/(H[12])\s*(\d{4})|(\d{4})-(H[12])/i);
      if (m) period = (m[1] && m[2]) ? (m[2] + "-" + m[1].toUpperCase()) : (m[3] + "-" + String(m[4] || "").toUpperCase());
      else period = "half-year";
      kind = "master";
    }
    // Show where the file actually lives. The Drive list API returns parent
    // folder IDs; match them against the known backup folder instead of
    // assuming every file is inside it (older builds and the journal writer
    // left files in My Drive root).
    const parents = Array.isArray(file?.parents) ? file.parents.map(String) : [];
    const folder = inSharedFolder || (backupFolderId && parents.includes(backupFolderId))
      ? BACKUP_FOLDER_NAME
      : "My Drive";
    return {
      id: String(file.id),
      name,
      modifiedTime: String(file.modifiedTime || ""),
      size: file.size == null ? undefined : String(file.size),
      period,
      kind,
      folder,
    };
  };
  // Supabase is the only live multi-phone sync backend after cutover.
  // Do not let an obsolete Drive shared-workspace manifest block backup discovery.
  const supabaseCutover = Boolean(await storage.secureGet("ortho_supabase_cutover_done_v1", false));
  const sharedStatus = supabaseCutover ? null : await getSharedWorkspaceStatus();
  if (sharedStatus && !sharedStatus.connected) {
    throw new Error(sharedStatus.error || "The shared workspace is unavailable. Reconnect Drive before listing its latest backup.");
  }
  // Best-effort folder lookup for the "Folder" label only. Unlike
  // getOrCreateBackupFolder() this never creates a folder as a side effect
  // of merely listing backups.
  const backupFolderId = await findBackupFolderId();
  if (sharedStatus?.connected) {
    const folderFiles = await listFilesInDriveFolder(String(sharedStatus.folderId), "name contains 'Ortho Logbook Backup'");
    const backups = folderFiles
      .filter((file: any) => file?.id && isListableBackupName(String(file.name || "")))
      .map((file: any) => mapFile(file, String(sharedStatus.folderId), true))
      .sort((a: any, b: any) => Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || ""));
    if (backups.length) return backups;
    // Older builds placed the existing master in My Drive root rather than
    // inside the shared folder. Expose it for manual recovery without creating
    // or overwriting another backup file.
    const legacyFiles = await findLatestBackupCandidates();
    return legacyFiles.filter((file: any) => file?.id && isListableBackupName(String(file.name || "")))
      .map((file: any) => mapFile(file, backupFolderId)).sort((a: any, b: any) =>
      Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || "")
    );
  }
  const files = await findLatestBackupCandidates();
  const backups = files.filter((file: any) =>
    file?.id && isListableBackupName(String(file.name || ""))
  ).map((file: any) => mapFile(file, backupFolderId)).sort((a: any, b: any) =>
    Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || "")
  );
  return backups;
}

export async function restoreGoogleDriveBackupById(fileId: string, onProgress?: (message: string) => void) {
  if (!fileId) throw new Error("Select a Google Drive backup first.");
  const metadataResponse = await driveRequest(`${DRIVE_API}/${encodeURIComponent(fileId)}?fields=id,name,modifiedTime,size,mimeType,trashed`);
  const metadata = await metadataResponse.json();
  if (!metadata?.id || metadata.trashed || metadata.mimeType === "application/vnd.google-apps.folder") {
    throw new Error("The selected Google Drive item is not a backup file.");
  }
  // A shared workspace master is only the trusted baseline. Approved member
  // changes live in separate immutable request/decision files, so compose them
  // before either the login-page or in-app restore receives the backup.
  const supabaseCutover = Boolean(await storage.secureGet("ortho_supabase_cutover_done_v1", false));
  if (!supabaseCutover && isMasterBackupName(String(metadata.name || ""))) {
    const sharedStatus = await getSharedWorkspaceStatus();
    if (sharedStatus && !sharedStatus.connected) {
      throw new Error(sharedStatus.error || "The shared workspace is unavailable. Restore was stopped rather than loading an incomplete baseline.");
    }
    if (sharedStatus?.connected) {
      const sharedMaster = await findWorkspaceMasterFile(String(sharedStatus.folderId));
      if (sharedMaster?.id && String(sharedMaster.id) === String(fileId)) {
        const activeLocalUserId = String(await storage.secureGet("ortho_current_user", "") || "");
        const shared = await getApprovedSharedWorkspaceBackup(activeLocalUserId, onProgress);
        return {
          name: String(metadata.name || shared.name || "Shared workspace master"),
          modifiedTime: String(shared.modifiedTime || metadata.modifiedTime || ""),
          backupText: shared.backupText,
          appliedIncrementals: 0,
          appliedSharedChanges: shared.approvedEvents,
          recoveryWarnings: shared.warnings,
        };
      }
    }
  }
  onProgress?.("Downloading selected backup from Google Drive…");
  const parsed = await downloadDriveJsonValidated(fileId, onProgress);
  if (!parsed || parsed.app !== "Ortho Logbook" || !Array.isArray(parsed.patients) || !Array.isArray(parsed.inventory)) {
    throw new Error("The selected file is not a complete Ortho Logbook backup.");
  }
  // Half-year archives are standalone scoped snapshots. Do not replay the
  // full-master journal into one, or unrelated dates could leak into restore.
  const halfYearMatch = /^Ortho Logbook Backup - (H1|H2) (\d{4})\.orbackup$/i.exec(String(metadata.name || ""));
  const legacyHalfYearMatch = /^Ortho Logbook Backup - Archive (\d{4})-(H1|H2)\.orbackup$/i.exec(String(metadata.name || ""));
  if (halfYearMatch || legacyHalfYearMatch) {
    const value = halfYearMatch ? halfYearMatch[2] + "-" + halfYearMatch[1].toUpperCase() : legacyHalfYearMatch![1] + "-" + legacyHalfYearMatch![2].toUpperCase();
    parsed.filter = { type: "halfyear", value };
    parsed.incremental = false;
    delete parsed.changedTables; delete parsed._rowDelta; delete parsed.deletedIds;
    delete parsed.fullTables; delete parsed._baselineKey; delete parsed._updateCount;
    // Restore recent PDFs referenced by this archive through the same verified
    // patient-ID-matched path used by full-master restore. Older PDFs remain
    // available from the individual patient record in Drive.
    void downloadPatientImageArchivesFromDrive(parsed, onProgress).catch((error: any) => {
      onProgress?.("The H1/H2 data is ready, but recent patient-PDF recovery had a problem. You can download a patient's PDF from their record. " + String(error?.message || error));
    });
    return { name: String(metadata.name), modifiedTime: String(metadata.modifiedTime || ""),
      backupText: JSON.stringify(parsed), appliedIncrementals: 0, recoveryWarnings: [] };
  }
  // Monthly files contain full snapshots. Apply only the journal for the same
  // month and exact baseline file; never mix other months into this restore.
  const monthlyMatch = /^Ortho Logbook Backup - Month (\d{4}-\d{2})\.orbackup$/i.exec(String(metadata.name || ""));
  const yearlyMatch = /^Ortho Logbook Backup - Year (\d{4})\.orbackup$/i.exec(String(metadata.name || ""));
  const isRollingMaster = isMasterBackupName(String(metadata.name || ""));
  if (monthlyMatch || yearlyMatch) {
    parsed.filter = monthlyMatch
      ? { type: "month", value: monthlyMatch[1] }
      : { type: "year", value: yearlyMatch![1] };
    parsed.incremental = false;
    delete parsed.changedTables; delete parsed._rowDelta; delete parsed.deletedIds;
    delete parsed.fullTables; delete parsed._baselineKey; delete parsed._updateCount;
    void downloadPatientImageArchivesFromDrive(parsed, onProgress).catch((error: any) => {
      onProgress?.("The selected period's patient records are ready, but patient-PDF recovery had a problem: " + String(error?.message || error));
    });
    return { name: String(metadata.name), modifiedTime: String(metadata.modifiedTime || ""),
      backupText: JSON.stringify(parsed), appliedIncrementals: 0, recoveryWarnings: [] };
  }
  if (isRollingMaster) {
    const warnings: string[] = [];
    let applied = 0;
    // The monthly snapshot's Drive modifiedTime does not change when its
    // separate monthly journal is updated. Report the journal time when it is
    // successfully applied so the restore picker does not label current data
    // with the old snapshot date.
    let effectiveModifiedTime = String(metadata.modifiedTime || "");
    const journalFile = await findBackupByName(isRollingMaster ? "Ortho Logbook Backup Changes.orbackup" : "Ortho Logbook Backup - Month " + monthlyMatch![1] + " Changes.orbackup");
    if (journalFile?.id) {
      try {
        const journal = await downloadDriveJsonValidated(String(journalFile.id), onProgress);
        // The baseline file ID — not the timestamp — decides whether this
        // journal belongs to this master. A master repaired or rebuilt after
        // the journal was written has a newer timestamp, but the journal's
        // rows are still newer than the master's rows.
        if (journal?.incremental === true &&
            String(journal._baselineKey || "").startsWith(String(fileId) + ":") &&
            Array.isArray(journal.changedTables)) {
          applyIncrementalToMaster(parsed, journal, journal._rowDelta !== true);
          parsed.createdAt = journal.createdAt || parsed.createdAt;
          if (journalFile.modifiedTime) effectiveModifiedTime = String(journalFile.modifiedTime);
          applied = 1;
        } else if (journal) {
          warnings.push("The saved changes file does not belong to this full backup, so it was not applied. Restore the full backup, then run a fresh Drive backup.");
        }
      } catch (error: any) {
        warnings.push("The monthly changes journal could not be applied: " + String(error?.message || error));
      }
    }
    parsed.filter = { type: "all" };
    parsed.incremental = false;
    delete parsed.changedTables; delete parsed._rowDelta; delete parsed.deletedIds;
    delete parsed.fullTables; delete parsed._baselineKey; delete parsed._updateCount;
    // Start the recent-PDF restore in the background. Backup data must be
    // returned to the restore flow immediately; slow or large PDFs must not
    // hold up patient/inventory/settings restore. The helper already filters
    // to Drive PDFs modified within the latest 48 hours and leaves older PDFs
    // available through downloadPatientImageArchiveForPatient().
    void downloadPatientImageArchivesFromDrive(parsed, onProgress).catch((error: any) => {
      onProgress?.("Recent patient PDF download had a problem; the main backup is ready. You can download any patient's PDF from their record. " + String(error?.message || error));
    });
    return { name: String(metadata.name), modifiedTime: effectiveModifiedTime,
      backupText: JSON.stringify(parsed), appliedIncrementals: applied, recoveryWarnings: warnings };
  }

  // A selected Changes journal is NOT a full backup: it holds only rows
  // changed since its master baseline. Restoring it on its own (the old
  // fall-through did exactly that — the generic branch below treated the
  // journal as the whole backup) would restore an incomplete snapshot.
  // Compose it with the master named in its _baselineKey instead, and refuse
  // when that master cannot be found or does not match.
  if (isChangesBackupName(String(metadata.name || ""))) {
    const journal: any = parsed;
    if (!journal || journal.incremental !== true || !Array.isArray(journal.changedTables)) {
      throw new Error("The selected file is not a valid Ortho Logbook changes file. Your phone data was not changed.");
    }
    const baselineKey = String(journal._baselineKey || "");
    const baselineId = baselineKey.split(":")[0] || "";
    if (!baselineId) {
      throw new Error("This changes file does not say which full backup it belongs to, so it cannot be restored safely. Restore the full master backup instead. Your phone data was not changed.");
    }
    onProgress?.("Finding the full backup this changes file belongs to…");
    const masterMetaResponse = await driveRequest(`${DRIVE_API}/${encodeURIComponent(baselineId)}?supportsAllDrives=true&fields=id,name,modifiedTime,size,mimeType,trashed`);
    const masterMeta = await masterMetaResponse.json();
    if (!masterMeta?.id || masterMeta.trashed || masterMeta.mimeType === "application/vnd.google-apps.folder" ||
        !isMasterBackupName(String(masterMeta.name || ""))) {
      throw new Error("The full backup this changes file belongs to (" + String(masterMeta?.name || "unknown") + ") could not be found in Google Drive. Restore the full master backup instead, or run a fresh Drive backup first. Your phone data was not changed.");
    }
    onProgress?.("Downloading the full backup and applying the saved changes…");
    const master = await downloadDriveJsonValidated(String(masterMeta.id), onProgress);
    if (!master || master.app !== "Ortho Logbook" || !Array.isArray(master.patients) || !Array.isArray(master.inventory)) {
      throw new Error("The full backup this changes file belongs to is unreadable. Your phone data was not changed.");
    }
    applyIncrementalToMaster(master, journal, journal._rowDelta !== true);
    master.filter = { type: "all" };
    master.incremental = false;
    delete master.changedTables; delete master._rowDelta; delete master.deletedIds;
    delete master.fullTables; delete master._baselineKey; delete master._updateCount;
    void downloadPatientImageArchivesFromDrive(master, onProgress).catch((error: any) => {
      onProgress?.("The changes are ready, but recent patient-PDF recovery had a problem. You can download a patient's PDF from their record. " + String(error?.message || error));
    });
    return {
      name: String(metadata.name),
      modifiedTime: String(metadata.modifiedTime || ""),
      backupText: JSON.stringify(master),
      appliedIncrementals: 1,
      baselineName: String(masterMeta.name || ""),
      recoveryWarnings: [],
    };
  }

  // The master is intentionally stable between compactions. Automatic edits,
  // including patient deletion tombstones and Trash records, live in the
  // incremental journal. A selected-master restore must compose that journal
  // too; downloading the master alone silently restores stale patient rows.
  const composed = parsed;
  const baseTime = Date.parse(String(metadata.modifiedTime || ""));
  const deltas = (await listIncrementalFiles())
    // The baseline file ID in each journal's _baselineKey — not its Drive
    // timestamp — decides whether it belongs to this master. A master
    // repaired or rebuilt after the journal was written has a newer
    // timestamp, but the journal's rows are still newer than the master's.
    // The per-delta baseline-key check below does the filtering.
    .filter((item: any) => item?.id)
    .sort((a: any, b: any) => Date.parse(String(a.modifiedTime || "")) - Date.parse(String(b.modifiedTime || "")));
  const recoveryWarnings: string[] = [];
  let appliedIncrementals = 0;

  // Download incremental journals in small parallel batches. The old loop
  // fetched every journal serially, adding one full network round-trip per file
  // to restore time. Apply results in their original order below so merge
  // semantics and deletion ordering remain unchanged, without loading every
  // journal into memory at once.
  const recoveredDeltas: ({ data?: any; warning?: string; error?: string } | null)[] = new Array(deltas.length).fill(null);
  for (let batchStart = 0; batchStart < deltas.length; batchStart += 3) {
    const batch = deltas.slice(batchStart, batchStart + 3);
    const results = await Promise.all(batch.map(async (item: any) => {
      try {
        const recovered = await downloadIncrementalWithRecovery(String(item.id), String(item.name || "An incremental backup"));
        return { data: recovered.data, warning: recovered.warning };
      } catch (error: any) {
        return { error: String(error?.message || (String(item.name || "An incremental backup") + " could not be recovered.")) };
      }
    }));
    results.forEach((result, index) => { recoveredDeltas[batchStart + index] = result; });
  }

  for (let deltaIndex = 0; deltaIndex < deltas.length; deltaIndex++) {
    const deltaFile = deltas[deltaIndex];
    let delta: any;
    try {
      const recovered = recoveredDeltas[deltaIndex];
      if (!recovered || recovered.error) throw new Error(recovered?.error || "Incremental backup could not be recovered.");
      delta = recovered.data;
      if (recovered.warning) recoveryWarnings.push(recovered.warning);
    } catch (error: any) {
      recoveryWarnings.push(String(error?.message || (String(deltaFile.name || "An incremental backup") + " could not be recovered.")));
      continue;
    }
    if (!delta || delta.app !== "Ortho Logbook" || delta.incremental !== true || !Array.isArray(delta.changedTables)) {
      recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " has an invalid format and was skipped.");
      continue;
    }

    const deltaBaseline = String(delta._baselineKey || "");
    const belongsToSelectedBaseline = deltaBaseline
      ? deltaBaseline.startsWith(String(metadata.id) + ":")
      : Number.isFinite(baseTime) && Date.parse(String(deltaFile.modifiedTime || "")) > baseTime;
    if (!belongsToSelectedBaseline) continue;

    let appliedAnyTable = false;
    for (const table of delta.changedTables) {
      if (table === "branding" || table === "appSettings") {
        if (Object.prototype.hasOwnProperty.call(delta, table)) {
          (composed as any)[table] = (delta as any)[table];
          appliedAnyTable = true;
        } else {
          recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " is missing its " + table + " data.");
        }
        continue;
      }

      const syncTables = ["patients","procedures","inventoryCategories","inventory","patientImplants","patientCustomFields","implantRecords","expenses","users","patientHistory","inventoryMovements","inventoryPurchaseReceipts","stockReceipts","yearlyRequirements","intelligenceRecords","intelligenceRevisions","knowledgeArticles","intelligenceSettings","deptRecords","trash"];
      if (!syncTables.includes(table)) continue;
      if (!Array.isArray(delta[table])) {
        recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " is missing table data for " + table + ".");
        continue;
      }

      if (delta._recoveredFromDamage === true) {
        // A salvaged/truncated journal cannot prove that absent rows were deleted.
        // Merge its readable rows conservatively instead of replacing a full table.
        const merged = new Map<string, any>();
        for (const row of Array.isArray(composed[table]) ? composed[table] : []) {
          const key = syncRowKey(table, row);
          merged.set(key, row);
        }
        for (const row of delta[table]) {
          const key = syncRowKey(table, row);
          const existing = merged.get(key);
          if (table === "patients" && existing &&
              !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
              !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
            merged.set(key, { ...existing, ...row });
          } else {
            merged.set(key, row);
          }
        }
        // Apply only explicitly parsed deletion tombstones from a damaged journal;
        // missing rows in a truncated array alone are not proof of deletion.
        for (const deletedId of (Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table] : [])) {
          merged.delete("id:" + String(deletedId));
        }
        composed[table] = Array.from(merged.values());
      } else if (delta._rowDelta === true && !(Array.isArray(delta.fullTables) && delta.fullTables.includes(table))) {
        const merged = new Map<string, any>();
        for (const row of Array.isArray(composed[table]) ? composed[table] : []) {
          const key = syncRowKey(table, row);
          merged.set(key, row);
        }
        for (const deletedId of Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table] : []) {
          merged.delete("id:" + String(deletedId));
        }
        for (const row of delta[table]) {
          const key = syncRowKey(table, row);
          const existing = merged.get(key);
          if (table === "patients" && existing &&
              !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
              !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
            merged.set(key, { ...existing, ...row });
          } else {
            merged.set(key, row);
          }
        }
        composed[table] = Array.from(merged.values());
      } else {
        // A full-table snapshot in the journal may predate rows now in the
        // master. Merge by record recency instead of replacing the master table,
        // then apply its explicit deletion tombstones.
        let mergedRows = mergeRowsByRecency(composed[table] || [], delta[table], table);
        const deletedIds = new Set<string>(Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table].map(String) : []);
        if (deletedIds.size) mergedRows = mergedRows.filter((row: any) => !deletedIds.has(syncRowIdentity(table, row)));
        composed[table] = mergedRows;
      }
      appliedAnyTable = true;
    }
    if (appliedAnyTable) {
      appliedIncrementals++;
      composed.createdAt = delta.createdAt || composed.createdAt;
    }
  }

  composed.incremental = false;
  delete composed.changedTables;
  delete composed._rowDelta;
  delete composed.deletedIds;
  delete composed.fullTables;
  delete composed._baselineKey;
  delete composed._updateCount;
  composed.filter = { type: "all" };
  // Restore the main backup first; recent patient PDFs continue downloading
  // in the background so a slow PDF never delays the data restore.
  void downloadPatientImageArchivesFromDrive(composed, onProgress).catch((error: any) => {
    onProgress?.("Recent patient PDF download had a problem; the main backup is ready. You can download any patient's PDF from their record. " + String(error?.message || error));
  });
  return {
    name: String(metadata.name || "Ortho Logbook Backup"),
    modifiedTime: String(metadata.modifiedTime || ""),
    backupText: JSON.stringify(composed),
    appliedIncrementals,
    recoveryWarnings,
  };
}

async function findLatestBackup() {
  const current = await findBackupByName(driveBackupName({ type: "all" }));
  if (current) return current;
  const legacy = await findBackupByName("Ortho Logbook Backup - All Time.orbackup") || await findBackupByName(BACKUP_NAME);
  if (legacy) return legacy;
  const candidates = await findLatestBackupCandidates();
  return candidates
    .filter((file: any) => /^Ortho Logbook Backup - Month \d{4}-\d{2}\.orbackup$/.test(String(file.name || "")))
    .sort((a: any, b: any) => Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || "")))[0] || null;
}


// Use 512 KiB chunks (a multiple of Drive's 256 KiB requirement). Smaller
// chunks are more reliable on mobile networks and prevent one slow 4 MiB
// request from blocking a first-time, photo-heavy backup for minutes.
const DRIVE_CHUNK_SIZE = 512 * 1024;

function parseDriveResponse(text: string): any {
  try { return text ? JSON.parse(text) : {}; } catch { return {}; }
}

function uploadChunk(sessionUrl: string, token: string, bytes: Uint8Array, start: number, end: number, total: number): Promise<{ done: boolean; result?: any; nextOffset?: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", sessionUrl);
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.setRequestHeader("Content-Type", "application/json; charset=UTF-8");
    xhr.setRequestHeader("Content-Range", "bytes " + start + "-" + (end - 1) + "/" + total);
    xhr.onload = () => {
      const parsed = parseDriveResponse(xhr.responseText || "");
      if (xhr.status === 308) {
        const range = xhr.getResponseHeader("Range") || "";
        const match = /bytes=0-(\d+)/i.exec(range);
        resolve({ done: false, nextOffset: match ? Number(match[1]) + 1 : 0 });
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) { resolve({ done: true, result: parsed }); return; }
      reject(new Error(parsed?.error?.message || ("Google Drive rejected an upload chunk (HTTP " + xhr.status + ").")));
    };
    xhr.onerror = () => reject(new Error("Network error while sending a Google Drive upload chunk (readyState " + xhr.readyState + ", status " + (xhr.status || "none") + ")."));
    xhr.ontimeout = () => reject(new Error("Google Drive upload chunk timed out; checking the server's received offset before retrying."));
    // A slow mobile upload should time out per chunk, not kill the entire backup.
    xhr.timeout = 90000;
    const chunk = bytes.slice(start, end);
    xhr.send(chunk.buffer as ArrayBuffer);
  });
}

function queryUploadOffset(sessionUrl: string, token: string, total: number): Promise<{ done: boolean; nextOffset: number; result?: any }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", sessionUrl);
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.setRequestHeader("Content-Range", "bytes */" + total);
    xhr.onload = () => {
      const parsed = parseDriveResponse(xhr.responseText || "");
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ done: true, nextOffset: total, result: parsed });
        return;
      }
      if (xhr.status === 308) {
        const range = xhr.getResponseHeader("Range") || "";
        const match = /bytes=0-(\d+)/i.exec(range);
        resolve({ done: false, nextOffset: match ? Number(match[1]) + 1 : 0 });
        return;
      }
      reject(new Error(parsed?.error?.message || ("Google Drive could not resume the upload (HTTP " + xhr.status + ").")));
    };
    xhr.onerror = () => reject(new Error("Could not check Google Drive upload progress because the network returned no HTTP response."));
    xhr.ontimeout = () => reject(new Error("Timed out checking Google Drive upload progress."));
    xhr.timeout = 30000;
    xhr.send();
  });
}

async function uploadResumable(sessionUrl: string, initialToken: string, bytes: Uint8Array, onProgress?: (stage: string) => void) {
  let token = initialToken;
  let authRefreshed = false;
  let offset = 0;
  let result: any = null;
  let consecutiveFailures = 0;
  let stalledRounds = 0;
  while (offset < bytes.length) {
    const end = Math.min(offset + DRIVE_CHUNK_SIZE, bytes.length);
    let chunkResult: { done: boolean; result?: any; nextOffset?: number } | null = null;
    try {
      chunkResult = await uploadChunk(sessionUrl, token, bytes, offset, end, bytes.length);
      consecutiveFailures = 0;
    } catch (error: any) {
      if (!authRefreshed && /HTTP 401|unauthorized|invalid.*token|token.*expired/i.test(String(error?.message || error || ""))) {
        authRefreshed = true;
        token = await freshAccessToken(token, true);
        continue;
      }
      // A timed-out request may still have reached Drive. Ask Drive for its
      // committed byte range instead of blindly restarting or resending data.
      let status: { done: boolean; nextOffset: number; result?: any };
      try {
        status = await queryUploadOffset(sessionUrl, token, bytes.length);
      } catch (statusError: any) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 5) {
          throw new Error("Google Drive upload could not recover after repeated network interruptions. Last chunk error: " +
            String(error?.message || "unknown error") + "; progress check: " +
            String(statusError?.message || "failed") + ". Your local data is unchanged; retry when the connection is stable.");
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(1500 * consecutiveFailures, 8000)));
        continue;
      }
      if (status.done) {
        result = status.result;
        offset = bytes.length;
        break;
      }
      if (status.nextOffset > bytes.length) {
        throw new Error("Google Drive returned an invalid upload offset.");
      }
      offset = status.nextOffset;
      consecutiveFailures += 1;
      if (consecutiveFailures >= 10) {
        throw new Error("Google Drive upload repeatedly lost its connection. The upload can be retried and local data is unchanged.");
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(800 * consecutiveFailures, 5000)));
      continue;
    }
    if (!chunkResult) continue;
    if (chunkResult.done) {
      result = chunkResult.result;
      offset = bytes.length;
      break;
    }
    const nextOffset = chunkResult.nextOffset ?? 0;
    if (nextOffset <= offset || nextOffset > end) {
      // Drive may accept only part of a chunk or fail to acknowledge it.
      // Reconcile against its own range so the loop can never spin forever.
      const status = await queryUploadOffset(sessionUrl, token, bytes.length);
      if (status.done) {
        result = status.result;
        offset = bytes.length;
        break;
      }
      if (status.nextOffset < 0 || status.nextOffset > bytes.length) {
        throw new Error("Google Drive returned an invalid upload offset.");
      }
      if (status.nextOffset <= offset) {
        stalledRounds += 1;
        if (stalledRounds >= 10) {
          throw new Error("Google Drive has not confirmed any uploaded bytes after repeated retries. Your local data is unchanged; retry on a stronger connection.");
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(800 * stalledRounds, 5000)));
        continue;
      }
      stalledRounds = 0;
      offset = status.nextOffset;
    } else {
      stalledRounds = 0;
      offset = nextOffset;
    }
    onProgress?.("Uploading backup to Google Drive… " + Math.min(100, Math.round((offset / bytes.length) * 100)) + "%");
  }
  return result || {};
}
async function uploadNativeBackground(
  sessionUrl: string,
  token: string,
  fileUri: string,
  totalBytes: number,
  onProgress?: (stage: string) => void,
  authRetry = 0,
  taskLabel = "backup",
): Promise<any> {
  const nativeUploader = NativeModules.DriveBackgroundUpload;
  if (!nativeUploader?.startUpload || !nativeUploader?.getStatus) {
    throw new Error("This Android build does not include the background upload service. Install the latest Ortho Logbook APK.");
  }
  const taskId: string = await nativeUploader.startUpload(sessionUrl, token, fileUri, totalBytes);
  let lastUploadedBytes = -1;
  let lastProgressAt = Date.now();
  const noProgressLimitMs = 8 * 60 * 1000;
  const formatBytes = (value: number) => {
    const bytes = Math.max(0, value);
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return Math.round(bytes / 1024) + " KB";
  };
  while (true) {
    const status = await nativeUploader.getStatus(taskId);
    if (status?.status === "unknown") {
      throw new Error("Android could not find the saved Google Drive upload task. The background service may have stopped before starting; your local data and existing Drive backups are unchanged. Retry once, and if it happens again reconnect Google Drive.");
    }
    if (status?.status === "queued") {
      const queuedAt = Number(status?.queuedAt || 0);
      if (queuedAt > 0 && Date.now() - queuedAt > 45000) {
        throw new Error("Android did not start the Google Drive background upload within 45 seconds. The upload was not marked successful; your local data and existing Drive backups are unchanged. Check that battery restrictions are not stopping Ortho Logbook, then retry.");
      }
    }
    if (status?.status === "completed") {
      try { return status.result ? JSON.parse(status.result) : {}; } catch { return {}; }
    }
    if (status?.status === "error") {
      const detail = String(status.error || "Google Drive background upload failed.");
      if (authRetry < 1 && /HTTP 401|authorization expired|unauthorized/i.test(detail)) {
        onProgress?.("Refreshing Google authorization and resuming the existing upload…");
        const refreshedToken = await freshAccessToken(token, true);
        return uploadNativeBackground(sessionUrl, refreshedToken, fileUri, totalBytes, onProgress, authRetry + 1, taskLabel);
      }
      throw new Error(detail + " Your local data is unchanged; retry when connected.");
    }
    const uploadedBytes = Math.max(0, Math.min(totalBytes, Number(status?.uploadedBytes ?? 0)));
    const progress = Number(status?.progress ?? Math.floor((uploadedBytes / Math.max(1, totalBytes)) * 100));
    // Integer percent can remain unchanged for many minutes on very large files.
    // Heartbeat from byte advancement instead, and show a decimal percentage so
    // a growing backup does not look frozen at e.g. 56%.
    if (uploadedBytes > lastUploadedBytes) {
      lastUploadedBytes = uploadedBytes;
      lastProgressAt = Date.now();
      const exactPercent = Math.min(100, (uploadedBytes / Math.max(1, totalBytes)) * 100);
      onProgress?.(
        "Uploading " + taskLabel + " to Google Drive in background… " + exactPercent.toFixed(1) +
        "% (" + formatBytes(uploadedBytes) + " / " + formatBytes(totalBytes) + ")"
      );
    } else if (Date.now() - lastProgressAt >= noProgressLimitMs) {
      throw new Error(
        "Google Drive background upload has received no additional bytes for 8 minutes (last confirmed " +
        formatBytes(uploadedBytes) + " of " + formatBytes(totalBytes) + "). The backup was not marked successful; local data remains on this phone. Retry on a stable connection."
      );
    }
    await new Promise<void>(resolve => setTimeout(resolve, 1000));
  }
}

async function verifyStreamedDriveFile(fileId: string, expectedName: string, expectedBytes?: number): Promise<any> {
  const response = await driveRequest(DRIVE_API + "/" + encodeURIComponent(fileId) + "?fields=id,name,size,modifiedTime,mimeType,trashed");
  const file = await response.json();
  if (!file?.id || file.trashed === true || file.name !== expectedName ||
      file.mimeType === "application/vnd.google-apps.folder" ||
      (expectedBytes !== undefined && Number(file.size) !== expectedBytes) || !Number(file.size)) {
    throw new Error("Google Drive could not confirm the complete streamed backup file. The sync is not marked successful; local data remains on this phone.");
  }
  return file;
}
async function verifyUploadedFile(
  result: any,
  expectedName: string,
  expectedBytes: number,
  existingId?: string,
): Promise<any> {
  // Never report success or advance the incremental snapshot cache just because
  // the transfer loop ended. Confirm Drive has a real file with the full byte size.
  let fileId = String(existingId || result?.id || "");
  if (!fileId) {
    const q = encodeURIComponent("name = '" + expectedName.replace(/'/g, "\\'") + "' and trashed = false");
    const response = await driveRequest(
      `${DRIVE_API}?q=${q}&spaces=drive&pageSize=10&orderBy=modifiedTime%20desc&fields=files(id,name,size,modifiedTime,mimeType,trashed)`,
    );
    const data = await response.json();
    const match = Array.isArray(data.files)
      ? data.files.find((item: any) => item?.name === expectedName && item?.id && item?.mimeType !== "application/vnd.google-apps.folder" && !item?.trashed && Number(item?.size) === expectedBytes)
      : null;
    if (!match) throw new Error("Google Drive did not confirm the complete backup file. The upload is not marked successful; local data is safe. Retry when connected.");
    return match;
  }

  // Drive metadata can lag a just-finished resumable PATCH: an immediate
  // read may still report the previous file size, which read as
  // "incomplete or mismatched" even though the upload completed.
  // Poll briefly for the committed size before declaring failure.
  let file: any = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await driveRequest(`${DRIVE_API}/${encodeURIComponent(fileId)}?fields=id,name,size,modifiedTime,mimeType,trashed`);
    file = await response.json();
    if (file?.id && file.trashed !== true && Number(file.size) === expectedBytes && file.name === expectedName) return file;
    if (attempt < 5) await new Promise<void>(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  throw new Error(
    "Google Drive received an incomplete or mismatched backup file (expected " + expectedBytes +
    " bytes, Drive reports " + String(file?.size ?? "unknown") + "). The upload is not marked successful; local data is safe. Retry when connected.",
  );
}

async function writeBackupTextInChunks(uri: string, content: string, chunkChars = 64 * 1024): Promise<void> {
  // Expo's writeAsStringAsync does not provide a portable append option. Use the
  // native module's real append writer so each chunk is added to the same file,
  // rather than overwriting the previous chunk and silently backing up only the tail.
  const writer = NativeModules.DriveBackgroundUpload;
  if (!writer?.writeTextChunk) {
    throw new Error("This Android build is missing the safe large-backup file writer. Install the latest APK before retrying Drive backup.");
  }
  chunkChars = Math.max(8 * 1024, Math.floor(chunkChars));
  let offset = 0;
  let first = true;
  while (offset < content.length) {
    let end = Math.min(offset + chunkChars, content.length);
    // Do not split a UTF-16 surrogate pair across native UTF-8 writes.
    if (end < content.length && end > offset) {
      const last = content.charCodeAt(end - 1);
      if (last >= 0xD800 && last <= 0xDBFF) end--;
    }
    await writer.writeTextChunk(uri, content.slice(offset, end), !first);
    first = false;
    offset = end;
  }
  if (first) await writer.writeTextChunk(uri, "", false);
}

async function writeBackupObjectToFile(uri: string, value: any, onProgress?: (stage: string) => void): Promise<string> {
  pruneBackupPhotoAssets(value);
  const writer = NativeModules.DriveBackgroundUpload;
  if (!writer?.writeTextChunk) throw new Error("This Android build is missing the safe large-backup file writer. Install the latest APK and retry.");
  let buffer = "";
  let first = true;
  let charactersWritten = 0;
  let lastReportedCharacters = 0;
  // Hash the JSON as it is streamed, avoiding a second full-size string or
  // reading a potentially multi-hundred-MB file back into Android memory.
  // Ignore only the root createdAt value so opening the app does not make an
  // unchanged backup look different merely because its timestamp advanced.
  let contentHash = 2166136261;
  const append = async (part: string, includeInHash = true) => {
    charactersWritten += part.length;
    if (includeInHash) {
      for (let i = 0; i < part.length; i++) {
        contentHash ^= part.charCodeAt(i);
        contentHash = Math.imul(contentHash, 16777619);
      }
    }
    for (let offset = 0; offset < part.length; offset += 16 * 1024) {
      buffer += part.slice(offset, offset + 16 * 1024);
      // Larger but bounded bridge writes reduce overhead for 700+ MB backups.
      if (buffer.length >= 256 * 1024) await flush();
    }
  };
  const flush = async () => {
    if (!buffer) return;
    await writer.writeTextChunk(uri, buffer, !first);
    first = false;
    buffer = "";
    if (charactersWritten - lastReportedCharacters >= 4 * 1024 * 1024) {
      lastReportedCharacters = charactersWritten;
      onProgress?.("Preparing backup file… " + (charactersWritten / (1024 * 1024)).toFixed(1) + " MB written");
    }
  };
  const writeValue = async (item: any, includeInHash = true, depth = 0): Promise<void> => {
    if (typeof item === "string") {
      // Never JSON.stringify an entire image-heavy string (photos_json,
      // snapshot_json, or payload_json) at once. Escape bounded pieces and
      // stream them inside one valid JSON string literal.
      await append('"');
      const stringChunkChars = 8 * 1024;
      for (let offset = 0; offset < item.length; offset += stringChunkChars) {
        const encodedChunk = JSON.stringify(item.slice(offset, Math.min(item.length, offset + stringChunkChars)));
        await append(encodedChunk.slice(1, -1), includeInHash);
      }
      await append('"');
      return;
    }
    if (item === null || typeof item !== "object") {
      const encoded = JSON.stringify(item);
      await append(encoded === undefined ? "null" : encoded, includeInHash);
      return;
    }
    if (Array.isArray(item)) {
      await append("[");
      for (let i = 0; i < item.length; i++) {
        if (i) await append(",");
        await writeValue(item[i], includeInHash, depth + 1);
      }
      await append("]");
      return;
    }
    await append("{");
    let firstKey = true;
    for (const key of Object.keys(item)) {
      const child = item[key];
      if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
      if (!firstKey) await append(",");
      firstKey = false;
      await append(JSON.stringify(key));
      await append(":");
      const hashChild = includeInHash && !(depth === 0 && key === "createdAt");
      await writeValue(child, hashChild, depth + 1);
    }
    await append("}");
  };
  await writeValue(value);
  await flush();
  if (first) await writer.writeTextChunk(uri, "", false);
  onProgress?.("Backup file preparation complete · " + (charactersWritten / (1024 * 1024)).toFixed(1) + " MB");
  return `fnv1a-${(contentHash >>> 0).toString(16)}-${charactersWritten}`;
}

async function uploadStagedJsonFile(uri: string, totalBytes: number, existingId?: string, onProgress?: (stage: string) => void, fileName: string = BACKUP_NAME) {
  let lastError: any = null;
  // A failed native transfer must not leave sync permanently failed after a
  // transient mobile-network interruption. Start a fresh resumable session once;
  // first check whether Drive actually committed the previous attempt.
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken();
    try {
      const target = existingId
        ? DRIVE_UPLOAD + "/" + encodeURIComponent(existingId) + "?uploadType=resumable&fields=id,name,modifiedTime,size"
        : DRIVE_UPLOAD + "?uploadType=resumable&fields=id,name,modifiedTime,size";
      const response = await fetchWithTimeout(target, {
        method: existingId ? "PATCH" : "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/json",
          "X-Upload-Content-Length": String(totalBytes),
        },
        body: JSON.stringify({ name: fileName, mimeType: "application/json" }),
      }, 30000);
      if (!response.ok) {
        let message = "Google Drive could not start upload (HTTP " + response.status + ").";
        try { const data = await response.json(); message = data?.error?.message || message; } catch {}
        throw new Error(message);
      }
      const sessionUrl = response.headers.get("Location");
      if (!sessionUrl) throw new Error("Google Drive did not provide an upload session. Reconnect your Google account and retry.");
      const uploaded = await uploadNativeBackground(sessionUrl, token, uri, totalBytes, onProgress, 0, fileName);
      return await verifyUploadedFile(uploaded, fileName, totalBytes, existingId);
    } catch (error: any) {
      lastError = error;
      const message = String(error?.message || error || "");
      if (/HTTP 401|unauthorized/i.test(message) && attempt === 0) {
        try { await GoogleSignin.clearCachedAccessToken?.(token); } catch {}
      } else if (attempt > 0 || /HTTP 40[03]|permission|invalid_grant|missing the safe large-backup file writer/i.test(message)) throw error;
      // A timed-out response can arrive after Drive commits the file. Reuse it
      // only after exact filename and byte-size verification.
      try {
        const confirmed = await verifyUploadedFile({}, fileName, totalBytes, existingId);
        if (confirmed?.id) return confirmed;
      } catch {}
      onProgress?.("Drive upload was interrupted; safely retrying the same backup…");
      await new Promise<void>(resolve => setTimeout(resolve, 1200));
    }
  }
  throw new Error("Google Drive upload failed after a safe retry: " + String(lastError?.message || lastError || "network error") + ". Your phone data remains unchanged.");
}


function escapeDriveQuery(value: string): string {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
async function findClinicFoldersByName(folderName: string): Promise<any[]> {
  // Two supported setups, both landing in the ADMIN's Drive:
  // (a) same clinic Google account connected on every phone (folder in
  //     that account's root), and
  // (b) each user connects their OWN Google account and the admin shares
  //     the clinic folders with that exact address (sharedWithMe).
  // Prefer a writable folder owned by the connected account (setup a),
  // then a writable shared folder (setup b). Never create a private
  // duplicate when a shared clinic folder is visible.
  const base = "name = '" + escapeDriveQuery(folderName) + "' and mimeType = '" + DRIVE_FOLDER_MIME + "' and trashed = false";
  const folders: any[] = []; const seen = new Set<string>();
  for (const scope of ["'root' in parents", "sharedWithMe"]) {
    try {
      const q = encodeURIComponent(base + " and " + scope);
      const response = await driveRequest(DRIVE_API + "?q=" + q +
        "&spaces=drive&pageSize=50&includeItemsFromAllDrives=true&supportsAllDrives=true" +
        "&fields=files(id,name,mimeType,parents,shared,owners(emailAddress),capabilities(canAddChildren,canListChildren,canEdit))");
      const data = await response.json();
      for (const f of Array.isArray(data.files) ? data.files : []) {
        if (f?.id && f.mimeType === DRIVE_FOLDER_MIME && !seen.has(String(f.id))) {
          seen.add(String(f.id)); folders.push(f);
        }
      }
    } catch { /* one scope failing must not hide the other */ }
  }
  const connected = String(getConnectedGoogleAccount() || "").toLowerCase();
  // Canonical clinic folder: admin's own folder is canonical. For a
  // NON-admin on their own Google, a writable folder SHARED by admin
  // must beat any own folder left from an older build — preferring own
  // put note images/PDFs in a private folder other users could never
  // see, while every self-check passed ("adder sees, others blank").
  const role = await currentLocalDriveRole().catch(() => "");
  const preferShared = role !== "admin";
  const rank = (f: any) => {
    const owners = (Array.isArray(f.owners) ? f.owners : []).map((o: any) => String(o?.emailAddress || "").toLowerCase());
    const own = connected && owners.includes(connected);
    const writable = f.capabilities?.canAddChildren !== false;
    const ownerScore = preferShared ? (own ? 1 : 0) : (own ? 0 : 1);
    return (writable ? 0 : 2) + ownerScore;
  };
  return folders.sort((a, b) => rank(a) - rank(b));
}
async function getOrCreateBackupFolder(): Promise<any> {
  const existing = (await findClinicFoldersByName(BACKUP_FOLDER_NAME))[0] || null;
  if (existing?.id) return existing;
  if ((await currentLocalDriveRole()) !== "admin") {
    throw new Error("The clinic's Ortho Logbook Backups folder is not shared with " +
      (getConnectedGoogleAccount() || "this Google account") +
      ". Ask the administrator to share that folder (Editor) with this exact Google account, then retry. The app will not create a private backup folder.");
  }
  const createdResponse = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: BACKUP_FOLDER_NAME, mimeType: DRIVE_FOLDER_MIME }) });
  const created = await createdResponse.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) throw new Error("Google Drive did not confirm the Ortho Logbook Backups folder.");
  return created;
}
// Non-creating lookup used only to label where a listed file lives. Returns
// null when the folder does not exist or cannot be read; callers must cope.
async function findBackupFolderId(): Promise<string | null> {
  try {
    const found = (await findClinicFoldersByName(BACKUP_FOLDER_NAME))[0] || null;
    return found?.id ? String(found.id) : null;
  } catch {
    return null;
  }
}
// New files are created by the resumable upload with no parents, i.e. in My
// Drive root. The full master was already moved into the backup folder after
// upload, but the Changes journal (and half-year archives) never were, so
// users found them outside the folder they expected. Best-effort: a failed
// move must never fail an otherwise confirmed backup.
async function moveBackupFileIntoBackupFolder(fileId: string, fileNameForLog: string): Promise<void> {
  try {
    const backupFolder = await getOrCreateBackupFolder();
    await ensureDriveFileInFolder(String(fileId), String(backupFolder.id));
  } catch (error) {
    console.warn("[drive-backup] " + fileNameForLog + " could not be moved into the backup folder; it remains where Drive created it", error);
  }
}
async function ensureDriveFileInFolder(fileId: string, folderId: string): Promise<any> {
  const response = await driveRequest(DRIVE_API + "/" + encodeURIComponent(fileId) + "?supportsAllDrives=true&fields=id,name,mimeType,parents,trashed");
  const item = await response.json();
  if (!item?.id || item.trashed) throw new Error("Google Drive file could not be verified before folder placement.");
  const parents = Array.isArray(item.parents) ? item.parents.map(String) : [];
  if (parents.includes(folderId)) return item;
  const remove = parents.filter((id: string) => id !== folderId).join(",");
  const query = "addParents=" + encodeURIComponent(folderId) + (remove ? "&removeParents=" + encodeURIComponent(remove) : "") + "&supportsAllDrives=true&fields=id,name,mimeType,parents,trashed";
  const movedResponse = await driveRequest(DRIVE_API + "/" + encodeURIComponent(fileId) + "?" + query, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
  const moved = await movedResponse.json();
  if (!moved?.id || !Array.isArray(moved.parents) || !moved.parents.map(String).includes(folderId)) throw new Error("Google Drive could not move " + String(item.name || "the file") + " into its required folder.");
  return moved;
}
async function currentLocalDriveRole(): Promise<string> {
  // A missing local identity occurs only during the explicit login-screen
  // Drive restore flow, before the user has logged into this device. Preserve
  // that legacy restore behaviour; signed-in staff are always checked by ID.
  try {
    const userId = String(await storage.secureGet("ortho_current_user", "") || "").trim();
    if (!userId) return "admin";
    const row = db.getFirstSync<any>(
      "SELECT role FROM users WHERE id=? AND disabled=0 LIMIT 1",
      [userId],
    );
    return String(row?.role || "");
  } catch {
    return "";
  }
}

async function findPatientImagePdfFolders(): Promise<any[]> {
  // Same-account root folder OR admin-shared folder (own Google account).
  return findClinicFoldersByName(PATIENT_IMAGE_PDF_FOLDER);
}

async function findPatientImagePdfFolder(): Promise<any | null> {
  const folders = await findPatientImagePdfFolders();
  return folders[0] || null;
}

/** Heal duplicate "Patient Image PDFs" ROOT folders (screenshot
 * 2026-12-22: duplicate folders + loose PDFs in Drive): move every
 * patient folder / loose PDF out of each extra root into the canonical
 * root — merging a patient folder into the same patient's canonical
 * folder when one exists — then trash the extra root only once empty.
 * Best-effort and once per session per canonical folder; a shared
 * folder this account cannot move files out of is left untouched. */
let healedPatientPdfRootId = "";
async function healDuplicatePatientImagePdfRootFolders(canonical: any, extras: any[]): Promise<void> {
  if (!canonical?.id || !extras.length) return;
  if (healedPatientPdfRootId === String(canonical.id)) return;
  healedPatientPdfRootId = String(canonical.id);
  for (const extra of extras) {
    if (!extra?.id || String(extra.id) === String(canonical.id)) continue;
    try {
      const q = encodeURIComponent("'" + escapeDriveQuery(String(extra.id)) + "' in parents and trashed = false");
      const listed = await driveRequest(DRIVE_API + "?q=" + q +
        "&spaces=drive&pageSize=100&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,parents,appProperties)");
      const data = await listed.json();
      const children = Array.isArray(data?.files) ? data.files.filter((f: any) => f?.id) : [];
      let movedAll = children.length < 100;
      for (const child of children) {
        try {
          if (child.mimeType === DRIVE_FOLDER_MIME) {
            // One folder only: flatten old per-patient subfolders —
            // move their PDFs directly into the canonical folder and
            // trash the subfolder once empty. No patient subfolder
            // is kept or created.
            await healDuplicatePatientPdfFolders(String(canonical.id), [child]);
        } else {
            await ensureDriveFileInFolder(String(child.id), String(canonical.id));
          }
        } catch { movedAll = false; }
      }
      // Only trash the duplicate root once everything moved out.
      if (movedAll) {
        await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(extra.id)) + "?supportsAllDrives=true",
          { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) })
          .catch(() => {});
      }
    } catch { /* healing is best-effort; the canonical folder still works */ }
  }
}


let flattenedPatientPdfRootId = "";
/** One folder only: move PDFs out of old per-patient subfolders in the
 *  canonical Patient Image PDFs folder directly into it (same Drive
 *  files modified/moved, never duplicated), trash each subfolder once
 *  empty. Once per session, best-effort. */
async function flattenPatientPdfSubfolders(root: any): Promise<void> {
  if (!root?.id || flattenedPatientPdfRootId === String(root.id)) return;
  flattenedPatientPdfRootId = String(root.id);
  try {
    const q = encodeURIComponent("'" + escapeDriveQuery(String(root.id)) +
      "' in parents and mimeType = '" + DRIVE_FOLDER_MIME + "' and trashed = false");
    const listed = await driveRequest(DRIVE_API + "?q=" + q +
      "&spaces=drive&pageSize=100&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,parents)");
    const data = await listed.json();
    const subfolders = (Array.isArray(data?.files) ? data.files : []).filter((f: any) => f?.id);
    if (subfolders.length) await healDuplicatePatientPdfFolders(String(root.id), subfolders);
  } catch { /* best-effort; uploads still go directly to the one folder */ }
}

export async function sharePatientImagePdfFolderWithEmail(email: string, canEdit = true): Promise<void> {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Error("A valid email is required to share patient PDFs.");
  const folder = await getOrCreatePatientImagePdfFolder();
  const desiredRole = canEdit ? "writer" : "reader";
  const listResponse = await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(String(folder.id)) + "/permissions?supportsAllDrives=true&fields=permissions(id,emailAddress,role,type)",
  );
  const listData = await listResponse.json();
  const permissions = Array.isArray(listData.permissions) ? listData.permissions : [];
  const existing = permissions.find((item: any) =>
    item?.id && item.type === "user" && String(item.emailAddress || "").toLowerCase() === cleanEmail
  );
  if (existing?.id) {
    if (existing.role !== desiredRole) {
      const update = await driveRequest(
        DRIVE_API + "/" + encodeURIComponent(String(folder.id)) + "/permissions/" + encodeURIComponent(String(existing.id)) + "?supportsAllDrives=true&fields=id,emailAddress,role",
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role: desiredRole }) },
      );
      const updated = await update.json();
      if (!updated?.id || updated.role !== desiredRole) throw new Error("Google Drive did not confirm the updated patient-PDF permission.");
    }
    return;
  }
  const createdResponse = await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(String(folder.id)) + "/permissions?sendNotificationEmail=true&supportsAllDrives=true&fields=id,emailAddress,role",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "user", role: desiredRole, emailAddress: cleanEmail }) },
  );
  const created = await createdResponse.json();
  if (!created?.id || String(created.emailAddress || "").toLowerCase() !== cleanEmail) {
    throw new Error("Google Drive did not confirm sharing the patient-PDF folder with " + cleanEmail + ".");
  }
}

export async function revokePatientImagePdfFolderAccess(email: string): Promise<void> {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail) return;
  const folder = await findPatientImagePdfFolder();
  if (!folder?.id) return;
  const listResponse = await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(String(folder.id)) + "/permissions?supportsAllDrives=true&fields=permissions(id,emailAddress,role,type)",
  );
  const listData = await listResponse.json();
  const existing = (Array.isArray(listData.permissions) ? listData.permissions : []).find((item: any) =>
    item?.id && item.type === "user" && String(item.emailAddress || "").toLowerCase() === cleanEmail
  );
  if (!existing?.id || existing.role === "owner") return;
  await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(String(folder.id)) + "/permissions/" + encodeURIComponent(String(existing.id)) + "?supportsAllDrives=true",
    { method: "DELETE" },
  );
}
async function getOrCreatePatientImagePdfFolder(): Promise<any> {
  const folders = await findPatientImagePdfFolders();
  const existing = folders[0] || null;
  if (existing?.id) {
    await healDuplicatePatientImagePdfRootFolders(existing, folders.slice(1));
    await flattenPatientPdfSubfolders(existing);
    return existing;
  }
  if ((await currentLocalDriveRole()) !== "admin") {
    throw new Error("The clinic's Patient Image PDFs folder is not shared with " + (getConnectedGoogleAccount() || "this Google account") + ". Ask the administrator to share that folder (Editor) with this exact Google account, or connect the same clinic Google account the administrator uses. The app will not create a private staff folder.");
  }
  const response = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: PATIENT_IMAGE_PDF_FOLDER, mimeType: DRIVE_FOLDER_MIME }),
  });
  const created = await response.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) throw new Error("Google Drive did not confirm the separate Patient Image PDFs folder.");
  return created;
}

/** Subfolder under Patient Image PDFs named with the patient name (and MR when present).
 *  One patient = ONE folder, forever: the folder is tagged with the patient
 *  ID (appProperties.orthoPatientId) and found by that ID first, so editing
 *  the patient name/MR renames the same folder instead of creating another
 *  one. Exact-name duplicate folders left by older builds are healed: their
 *  PDFs move into the canonical folder and the empty duplicates are trashed. */
async function listPatientPdfFolders(parentFolderId: string, query: string): Promise<any[]> {
  const q = encodeURIComponent(
    "'" + escapeDriveQuery(parentFolderId) + "' in parents and " + query +
    " and mimeType = '" + DRIVE_FOLDER_MIME + "' and trashed = false"
  );
  const listed = await driveRequest(DRIVE_API + "?q=" + q +
    "&spaces=drive&pageSize=50&orderBy=createdTime&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,parents,appProperties,createdTime)");
  const data = await listed.json();
  return Array.isArray(data?.files)
    ? data.files.filter((f: any) => f?.id && f.mimeType === DRIVE_FOLDER_MIME)
    : [];
}
async function healDuplicatePatientPdfFolders(canonicalId: string, extras: any[]): Promise<void> {
  for (const extra of extras) {
    if (!extra?.id || String(extra.id) === String(canonicalId)) continue;
    try {
      const q = encodeURIComponent("'" + escapeDriveQuery(String(extra.id)) + "' in parents and trashed = false");
      const listed = await driveRequest(DRIVE_API + "?q=" + q +
        "&spaces=drive&pageSize=100&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,parents)");
      const data = await listed.json();
      const children = Array.isArray(data?.files) ? data.files.filter((f: any) => f?.id) : [];
      let movedAll = true;
      for (const child of children) {
        try { await ensureDriveFileInFolder(String(child.id), String(canonicalId)); }
        catch { movedAll = false; }
      }
      // Only trash the duplicate folder once it is empty — never lose a PDF.
      if (movedAll) {
        await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(extra.id)) + "?supportsAllDrives=true",
          { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) })
          .catch(() => {});
      }
    } catch { /* healing is best-effort; the canonical folder still works */ }
  }
}
async function getOrCreatePatientNamedPdfFolder(patientName: string, mrNo: string, parentFolderId: string, patientId?: string): Promise<any> {
  const safe = (value: string) => String(value || "")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "Patient";
  const folderName = safe(patientName) + (mrNo ? " - MR-" + safe(mrNo) : "");
  const pid = String(patientId || "").trim().slice(0, 100);
  // Merge BOTH searches: a tagged canonical folder AND an untagged
  // exact-name duplicate (older builds) must heal into one — searching
  // by patient ID only left the untagged duplicate folder behind.
  const byId = pid
    ? await listPatientPdfFolders(parentFolderId,
        "appProperties has { key='orthoPatientId' and value='" + escapeDriveQuery(pid) + "' }")
    : [];
  const byName = (await listPatientPdfFolders(parentFolderId,
    "name = '" + escapeDriveQuery(folderName) + "'"))
    // Never adopt a folder already tagged for a different patient.
    .filter((f: any) => {
      const owner = String(f.appProperties?.orthoPatientId || "");
      return !owner || !pid || owner === pid;
    });
  const seenFolderIds = new Set<string>();
  const candidates = [...byId, ...byName].filter((f: any) => {
    if (!f?.id || seenFolderIds.has(String(f.id))) return false;
    seenFolderIds.add(String(f.id));
    return true;
  });
  if (candidates.length) {
    const canonical = candidates[0];
    await healDuplicatePatientPdfFolders(String(canonical.id), candidates.slice(1));
    // Rename + tag the SAME folder when the name/MR changed; no new folder.
    if (String(canonical.name || "") !== folderName ||
        (pid && String(canonical.appProperties?.orthoPatientId || "") !== pid)) {
      try {
        const renamed = await driveRequest(
          DRIVE_API + "/" + encodeURIComponent(String(canonical.id)) + "?supportsAllDrives=true&fields=id,name,mimeType,parents,appProperties",
          { method: "PATCH", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: folderName, appProperties: pid ? { orthoPatientId: pid } : undefined }) });
        const updated = await renamed.json();
        if (updated?.id) return updated;
      } catch { /* keep using the existing folder even if rename fails */ }
    }
    return canonical;
  }
  const response = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents,appProperties", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: folderName,
      mimeType: DRIVE_FOLDER_MIME,
      parents: [parentFolderId],
      appProperties: pid ? { orthoPatientId: pid } : undefined,
    }),
  });
  const created = await response.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) {
    throw new Error("Google Drive did not create the patient PDF folder for " + folderName + ".");
  }
  return created;
}
/** Legacy PDFs (no appProperties) sit in the per-patient named subfolder,
 *  so a root-children-only name search misses them. Search the exact
 *  generated filename (includes patient ID suffix) across Drive; the
 *  caller still verifies folder-tree membership before downloading. */
async function findPatientPdfsByExactName(fileName: string): Promise<any[]> {
  const q = encodeURIComponent("name = '" + escapeDriveQuery(fileName) + "' and mimeType = 'application/pdf' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=50&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)");
  const data = await response.json();
  return Array.isArray(data.files)
    ? data.files.filter((x: any) => x?.id && x.mimeType === "application/pdf" && String(x.name || "") === fileName)
    : [];
}

async function findPatientPdfInFolder(fileName: string, folderId: string): Promise<any | null> {
  const q = encodeURIComponent("'" + escapeDriveQuery(folderId) + "' in parents and name = '" + escapeDriveQuery(fileName) + "' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=50&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)");
  const data = await response.json();
  return Array.isArray(data.files) ? data.files.find((x: any) => x?.id && x.mimeType !== DRIVE_FOLDER_MIME) || null : null;
}

// Patient PDFs are uploaded into a per-patient named subfolder under the
// "Patient Image PDFs" root folder (see getOrCreatePatientNamedPdfFolder),
// so a PDF is inside the tree when it sits directly in the root folder, or
// in a folder whose own parent is the root folder. Anything else is
// rejected, so another patient's images — or an unrelated Drive PDF — can
// never be attached to this patient.
async function isPatientPdfInsideRootFolder(file: any, rootFolderId: string): Promise<boolean> {
  const parents = Array.isArray(file?.parents) ? file.parents.map(String) : [];
  if (parents.includes(String(rootFolderId))) return true;
  for (const parentId of parents) {
    try {
      const response = await driveRequest(DRIVE_API + "/" + encodeURIComponent(parentId) + "?supportsAllDrives=true&fields=id,mimeType,parents");
      const parent = await response.json();
      if (parent?.mimeType === DRIVE_FOLDER_MIME && Array.isArray(parent.parents) &&
          parent.parents.map(String).includes(String(rootFolderId))) return true;
    } catch { /* fail closed: an unreadable parent does not prove membership */ }
  }
  return false;
}

// Recover the existing PDF by patient identity even if an older app version
// saved it under a previous filename or outside the dedicated folder. Reuse
// and move that same Drive file instead of creating a duplicate.
async function findPatientPdfByPatientId(patientId: string): Promise<any | null> {
  const id = String(patientId || "").trim().slice(0, 100);
  if (!id) return null;
  const q = encodeURIComponent("appProperties has { key='orthoPatientId' and value='" +
    escapeDriveQuery(id) + "' } and mimeType = 'application/pdf' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q +
    "&spaces=drive&pageSize=100&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)");
  const data = await response.json();
  const files = Array.isArray(data.files)
    ? data.files.filter((item: any) => item?.id && item.mimeType === "application/pdf" &&
        String(item.appProperties?.orthoPatientId || "") === id)
    : [];
  // Fullest copy first (then newest): choosing merely the newest let a
  // partial duplicate win while the fuller PDF stayed loose/duplicated.
  files.sort((a: any, b: any) =>
    (Number(b.appProperties?.orthoImageCount || 0) - Number(a.appProperties?.orthoImageCount || 0)) ||
    String(b.modifiedTime || "").localeCompare(String(a.modifiedTime || "")));
  return files[0] || null;
}
async function findPatientPdfsByPatientId(patientId: string): Promise<any[]> {
  const id = String(patientId || "").trim().slice(0, 100);
  if (!id) return [];
  const q = encodeURIComponent("appProperties has { key='orthoPatientId' and value='" +
    escapeDriveQuery(id) + "' } and mimeType = 'application/pdf' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q +
    "&spaces=drive&pageSize=100&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)");
  const data = await response.json();
  return Array.isArray(data.files)
    ? data.files.filter((item: any) => item?.id && item.mimeType === "application/pdf" &&
        String(item.appProperties?.orthoPatientId || "") === id)
    : [];
}
/** One patient = one PDF in the one named folder: file every loose /
 * duplicate PDF for this patient into the canonical folder, and trash
 * exact duplicates (same stamp + image count as the kept PDF). A
 * differing copy is never trashed here — it stays in the one folder
 * until a successful upload supersedes it (below), so no image is lost. */
async function healLoosePatientPdfs(patientId: string, folderId: string, keep: any): Promise<void> {
  if (!patientId || !folderId || !keep?.id) return;
  try {
    const all = await findPatientPdfsByPatientId(patientId);
    for (const extra of all) {
      if (String(extra.id) === String(keep.id)) continue;
      const sameContent =
        String(extra.appProperties?.orthoSourceStamp || "") !== "" &&
        String(extra.appProperties?.orthoSourceStamp || "") ===
          String(keep.appProperties?.orthoSourceStamp || "") &&
        String(extra.appProperties?.orthoImageCount || "") ===
          String(keep.appProperties?.orthoImageCount || "");
      if (sameContent) {
        await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(extra.id)) + "?supportsAllDrives=true",
          { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) })
          .catch(() => {});
      } else {
        await ensureDriveFileInFolder(String(extra.id), folderId).catch(() => {});
      }
    }
  } catch { /* healing is best-effort; the kept PDF still uploads */ }
}

/** After the kept PDF is confirmed on Drive with finalImageCount images,
 * trash duplicate copies it supersedes (known count <= final). A fuller
 * or unknown-count copy is kept in the one folder — never lose images. */
async function trashSupersededPatientPdfs(patientId: string, keepId: string, finalImageCount: number): Promise<void> {
  if (!patientId || !keepId) return;
  try {
    const all = await findPatientPdfsByPatientId(patientId);
    for (const extra of all) {
      if (String(extra.id) === String(keepId)) continue;
      const raw = extra.appProperties?.orthoImageCount;
      const count = raw === undefined || raw === null || raw === "" ? null : Number(raw);
      if (count === null || !Number.isFinite(count) || count > finalImageCount) continue;
      await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(extra.id)) + "?supportsAllDrives=true",
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) })
        .catch(() => {});
    }
  } catch { /* best-effort */ }
}

// Legacy PDFs may have no appProperties and sit in the root folder under a
// previous patient name. The file name always ends with the patient id
// suffix, so search by that before ever creating a second PDF.
async function findPatientPdfByIdSuffix(patientId: string, rootFolderId: string): Promise<any | null> {
  const suffix = String(patientId || "").replace(/[^a-zA-Z0-9 -]/g, "").trim().slice(-10);
  if (suffix.length < 6) return null;
  const q = encodeURIComponent("name contains '" + escapeDriveQuery(suffix) +
    "' and mimeType = 'application/pdf' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q +
    "&spaces=drive&pageSize=50&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)");
  const data = await response.json();
  const files = Array.isArray(data.files) ? data.files : [];
  for (const file of files) {
    if (!file?.id || file.mimeType !== "application/pdf") continue;
    const owner = String(file.appProperties?.orthoPatientId || "");
    if (owner && owner !== String(patientId).slice(0, 100)) continue;
    if (!String(file.name || "").includes(suffix)) continue;
    if (await isPatientPdfInsideRootFolder(file, rootFolderId)) return file;
  }
  return null;
}
function patientPdfUploadDecision(archive: PatientImageArchive, remote: any, intentionalDeleteCount = 0) {
  const remoteCountRaw = remote?.appProperties?.orthoImageCount;
  return decidePatientPdfUpload({
    remoteExists: !!remote?.id,
    remoteStamp: String(remote?.appProperties?.orthoSourceStamp || ""),
    remoteImageCount: remoteCountRaw === undefined || remoteCountRaw === null || remoteCountRaw === ""
      ? null : Number(remoteCountRaw),
    archiveStamp: archive.sourceStamp,
    archiveImageCount: Number(archive.imageCount || 0),
    baseRemoteStamp: archive.baseDriveSourceStamp || archive.driveSourceStamp || "",
    intentionalDeleteCount,
  });
}
const MERGE_REQUIRED_MESSAGE =
  "This patient's Google Drive PDF has images that are not on this phone yet. " +
  "The Drive PDF was left unchanged so no image is lost. Connect the clinic Google account " +
  "and open the patient file so the images merge first; the upload is waiting and will retry.";
async function verifyPatientPdf(fileId: string): Promise<any> {
  const response = await driveRequest(DRIVE_API + "/" + encodeURIComponent(fileId) + "?supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime,parents,appProperties,trashed");
  const item = await response.json();
  if (!item?.id || item.trashed || item.mimeType !== "application/pdf" || Number(item.size || 0) < 8) {
    throw new Error("Google Drive did not verify the patient image PDF.");
  }
  return item;
}
async function uploadPatientPdf(archive: PatientImageArchive, folderId: string, existing?: any): Promise<any> {
  const info = await localPatientPdfInfo(archive.localUri);
  if (!info.exists) throw new Error("Patient PDF is missing: " + archive.fileName);
  const size = Number(info.size || 0);
  if (size < 8) throw new Error("Patient PDF is empty: " + archive.fileName);
  let token = await freshAccessToken(await accessToken());
  const fields = "id,name,mimeType,size,modifiedTime,parents,appProperties";
  const target = existing?.id
    ? DRIVE_UPLOAD + "/" + encodeURIComponent(String(existing.id)) + "?uploadType=resumable&fields=" + fields
    : DRIVE_UPLOAD + "?uploadType=resumable&fields=" + fields;
  const metadata: any = {
    name: archive.fileName, mimeType: "application/pdf",
    appProperties: { orthoPatientId: archive.patientId.slice(0, 100), orthoSourceStamp: archive.sourceStamp.slice(0, 100), orthoImageCount: String(archive.imageCount) },
  };
  if (!existing?.id) metadata.parents = [folderId];
  let response: Response | null = null;
  let lastSessionError: any = null;
  // Session creation can fail transiently on mobile data. Retry network exceptions only;
  // HTTP responses are handled below and are never blindly replayed.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      response = await fetchWithTimeout(target, {
        method: existing?.id ? "PATCH" : "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/pdf", "X-Upload-Content-Length": String(size) },
        body: JSON.stringify(metadata),
      }, 30000);
      lastSessionError = null;
      break;
    } catch (error: any) {
      lastSessionError = error;
      if (attempt < 2) await new Promise<void>(resolve => setTimeout(resolve, 700 * (attempt + 1)));
    }
  }
  if (!response) {
    throw new Error("Google Drive could not start uploading patient PDF " + archive.fileName + " after 3 network attempts: " + String(lastSessionError?.message || lastSessionError || "network error") + ". Local PDF remains on this phone.");
  }
  if (!response.ok) {
    let message = "Google Drive could not start patient PDF upload (HTTP " + response.status + ").";
    try { const body = await response.json(); message = body?.error?.message || message; } catch {}
    throw new Error(message);
  }
  const sessionUrl = response.headers.get("Location");
  if (!sessionUrl) throw new Error("Google Drive did not provide a patient PDF upload session.");
  let transferStatus = 0;
  let transferBody = "";
  if (Platform.OS === "web") {
    const bytes = await getPatientArchivePdfBytes(archive.localUri);
    if (!bytes || bytes.length !== size) throw new Error("Patient PDF bytes could not be read in the browser: " + archive.fileName);
    const put = await fetchWithTimeout(sessionUrl, {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/pdf",
        "Content-Range": "bytes 0-" + String(size - 1) + "/" + String(size) },
      body: bytes as any,
    }, 120000);
    transferStatus = put.status;
    transferBody = await put.text().catch(() => "");
  } else {
    const transfer = await FileSystem.uploadAsync(sessionUrl, archive.localUri, {
      httpMethod: "PUT", uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/pdf",
        "Content-Length": String(size), "Content-Range": "bytes 0-" + String(size - 1) + "/" + String(size) },
    });
    transferStatus = Number(transfer.status);
    transferBody = String(transfer.body || "");
  }
  if (transferStatus === 401) {
    // Token died mid-upload: clear cache, fresh token, retry transfer once
    // on the same resumable session (no duplicate PDF).
    token = await freshAccessToken(token, true);
    if (Platform.OS === "web") {
      const bytes = await getPatientArchivePdfBytes(archive.localUri);
      const put = await fetchWithTimeout(sessionUrl, {
        method: "PUT",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/pdf",
          "Content-Range": "bytes 0-" + String(size - 1) + "/" + String(size) },
        body: bytes as any,
      }, 120000);
      transferStatus = put.status;
      transferBody = await put.text().catch(() => "");
    } else {
      const transfer = await FileSystem.uploadAsync(sessionUrl, archive.localUri, {
        httpMethod: "PUT", uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/pdf",
          "Content-Length": String(size), "Content-Range": "bytes 0-" + String(size - 1) + "/" + String(size) },
      });
      transferStatus = Number(transfer.status);
      transferBody = String(transfer.body || "");
    }
  }
  if (transferStatus < 200 || transferStatus >= 300) {
    throw new Error("Google Drive rejected patient PDF " + archive.fileName + " (HTTP " + transferStatus + ").");
  }
  const uploaded = transferBody ? (() => { try { return JSON.parse(transferBody); } catch { return {}; } })() : {};
  const id = String(uploaded.id || existing?.id || "");
  if (!id) throw new Error("Google Drive did not return an ID for patient PDF " + archive.fileName + ".");
  await ensureDriveFileInFolder(id, folderId);
  const verified = await verifyPatientPdf(id);
  const parents = Array.isArray(verified.parents) ? verified.parents : [];
  if (verified.name !== archive.fileName || Number(verified.size || 0) !== size ||
      (!parents.includes(folderId) && !existing?.id) ||
      String(verified.appProperties?.orthoSourceStamp || "") !== archive.sourceStamp) {
    throw new Error("Google Drive patient PDF verification failed for " + archive.fileName + ".");
  }
  return verified;
}
export async function ensurePatientImagePdfOnDrive(patientId: string, onProgress?: (stage: string) => void, options?: { intentionalDeleteCount?: number }): Promise<{ fileId: string; fileName: string; url: string }> {
  return queueDriveOperation(async () => {
    let archive: Awaited<ReturnType<typeof archivePatientImagesForPatient>>;
    try {
      archive = await archivePatientImagesForPatient(patientId, onProgress, false, { intentionalDeleteCount: options?.intentionalDeleteCount });
    } catch (error: any) {
      const msg = String(error?.message || error || "");
      if (/no images|no locally available images|empty PDF was created|No patient images/i.test(msg)) {
        onProgress?.("No patient images on this phone — existing Drive PDF left unchanged.");
        throw new Error("This patient has no images. The Google Drive PDF was not changed.");
      }
      throw error;
    }
    // Zero images: never touch Drive EXCEPT intentional last-image delete
    // (tombstone-proven empty archive replaces the same file with 0 pages).
    if (!archive || (Number(archive.imageCount || 0) <= 0 &&
        !(Number(options?.intentionalDeleteCount || 0) > 0))) {
      onProgress?.("No patient images on this phone — existing Drive PDF left unchanged.");
      if (archive?.driveFileId) {
        return {
          fileId: String(archive.driveFileId),
          fileName: String(archive.fileName || ""),
          url: "https://drive.google.com/file/d/" + encodeURIComponent(String(archive.driveFileId)) + "/view",
        };
      }
      throw new Error("This patient has no images. The Google Drive PDF was not changed.");
    }
    onProgress?.("Checking the Patient Image PDFs folder in Google Drive…");
    const rootFolder = await getOrCreatePatientImagePdfFolder();
    // ONE folder only: every patient PDF lives directly in Patient
    // Image PDFs. No per-patient subfolder is created any more;
    // an existing PDF in an old subfolder is found by patient ID,
    // modified in place (same Drive file, no duplicate) and moved
    // into this one folder.
    const folderId = String(rootFolder.id);
    const local = await localPatientPdfInfo(archive.localUri);
    if (!local.exists || Number(local.size || 0) < 8) throw new Error("The patient's local PDF is missing or empty.");
    let remote: any = null;
    if (archive.driveFileId) {
      try {
        const verified = await verifyPatientPdf(archive.driveFileId);
        if (String(verified.appProperties?.orthoPatientId || "") === archive.patientId) remote = verified;
      } catch { remote = null; }
    }
    if (!remote) remote = await findPatientPdfByPatientId(archive.patientId);
    if (!remote) remote = await findPatientPdfInFolder(archive.fileName, folderId);
    if (!remote) remote = await findPatientPdfInFolder(archive.fileName, String(rootFolder.id));
    if (!remote) remote = await findPatientPdfByIdSuffix(archive.patientId, String(rootFolder.id));
    // One patient = one Drive PDF in the one named folder: file loose
    // duplicates into it and trash exact duplicates; differing copies
    // stay in that folder and the merge guard below decides.
    if (remote?.id) await healLoosePatientPdfs(archive.patientId, folderId, remote);
    // SERIOUS merge guard: never overwrite a Drive PDF that may hold
    // images this phone does not have (staff adds 1, Drive has 3).
    if (remote?.id && patientPdfUploadDecision(archive, remote, options?.intentionalDeleteCount) === "merge-required") {
      onProgress?.(MERGE_REQUIRED_MESSAGE);
      throw new Error(MERGE_REQUIRED_MESSAGE);
    }
    if (remote && remote.mimeType === "application/pdf" &&
        Number(remote.size || 0) === Number(local.size || 0) &&
        String(remote.appProperties?.orthoPatientId || "") === archive.patientId &&
        String(remote.appProperties?.orthoSourceStamp || "") === archive.sourceStamp) {
      await ensureDriveFileInFolder(String(remote.id), folderId);
      await trashSupersededPatientPdfs(archive.patientId, String(remote.id), Number(archive.imageCount || 0));
      await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(remote.id), archive.patientId);
      return { fileId: String(remote.id), fileName: archive.fileName, url: "https://drive.google.com/file/d/" + encodeURIComponent(String(remote.id)) + "/view" };
    }
    onProgress?.("Uploading this patient's PDF to Google Drive…");
    try { setDriveSyncState({ phase: "uploading", updates: 1, source: "pdf", message: "Backing up patient PDF: " + String(archive.patientName || "patient") }); } catch {}
    const verified = await uploadPatientPdf(archive, folderId, remote);
    await trashSupersededPatientPdfs(archive.patientId, String(verified.id), Number(archive.imageCount || 0));
    await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(verified.id), archive.patientId);
    try { setDriveSyncState({ phase: "success", updates: 0, source: "pdf", message: "Patient PDF updated in Drive · " + String(archive.patientName || "patient") }); } catch {}
    return { fileId: String(verified.id), fileName: archive.fileName, url: "https://drive.google.com/file/d/" + encodeURIComponent(String(verified.id)) + "/view" };
  }, onProgress);
}



async function readPendingPatientPdfDeletes(): Promise<string[]> {
  try {
    const raw = await storage.secureGet(PENDING_PATIENT_PDF_DELETE_KEY, "[]");
    const value = JSON.parse(String(raw || "[]"));
    return Array.isArray(value) ? Array.from(new Set(value.map(String).filter(Boolean))) : [];
  } catch { return []; }
}
async function writePendingPatientPdfDeletes(ids: string[]): Promise<void> {
  await storage.secureSet(PENDING_PATIENT_PDF_DELETE_KEY, JSON.stringify(Array.from(new Set(ids.filter(Boolean)))));
}
async function deletePatientPdfFilesFromDrive(patientId: string): Promise<void> {
  const id = String(patientId || "").trim().slice(0, 100);
  if (!id) return;
  const q = encodeURIComponent("appProperties has { key='orthoPatientId' and value='" + escapeDriveQuery(id) + "' } and mimeType = 'application/pdf' and trashed = false");
  const response = await driveRequest(DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=100&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,appProperties)");
  const data = await response.json();
  const files = Array.isArray(data.files) ? data.files : [];
  for (const file of files) {
    if (!file?.id || file.mimeType !== "application/pdf" ||
        String(file.appProperties?.orthoPatientId || "") !== id) continue;
    await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(file.id)) + "?supportsAllDrives=true", { method: "DELETE" });
  }
}
async function queuePatientPdfDeletion(patientId: string): Promise<void> {
  const id = String(patientId || "").trim();
  if (!id) return;
  const pending = await readPendingPatientPdfDeletes();
  if (!pending.includes(id)) pending.push(id);
  await writePendingPatientPdfDeletes(pending);
  // Remove local metadata immediately. The queued remote delete is retried by
  // the next successful Drive upload and never blocks patient-table restore.
  await removePatientImageArchive(id);
}

async function processPendingPatientPdfDeletes(onProgress?: (stage: string) => void): Promise<void> {
  const pending = await readPendingPatientPdfDeletes();
  if (!pending.length) return;
  const remaining: string[] = [];
  for (let i = 0; i < pending.length; i++) {
    try {
      onProgress?.("Removing deleted patient's PDF from Google Drive (" + (i + 1) + "/" + pending.length + ")…");
      await deletePatientPdfFilesFromDrive(pending[i]);
    } catch { remaining.push(pending[i]); }
  }
  await writePendingPatientPdfDeletes(remaining);
}

export async function deletePatientImagePdfFromDrive(patientId: string): Promise<void> {
  const id = String(patientId || "").trim();
  if (!id) return;
  await queuePatientPdfDeletion(id);
  try {
    await queueDriveOperation(async () => {
      await deletePatientPdfFilesFromDrive(id);
      await writePendingPatientPdfDeletes((await readPendingPatientPdfDeletes()).filter(value => value !== id));
    });
  } catch {
    // Leave the ID queued for the next successful Drive backup.
  }
}

export async function uploadPatientImageArchivesToDrive(
  onProgress?: (stage: string) => void,
  patientIds?: string[],
  verifyExisting = false,
): Promise<void> {
  try {
    await processPendingPatientPdfDeletes(onProgress);
    const allArchives = await getLocalPatientImageArchives();
    const requestedPatientIds = patientIds === undefined ? null : new Set(patientIds.map(String));
    const selectedArchives = requestedPatientIds
      ? allArchives.filter((archive) => requestedPatientIds.has(String(archive.patientId)))
      : allArchives;
    const archives = selectedArchives.filter((archive) =>
      Number(archive.imageCount || 0) > 0 &&
      (verifyExisting || !archive.driveFileId ||
        String(archive.driveSourceStamp || "") !== String(archive.sourceStamp || ""))
    );
    if (!archives.length) {
      onProgress?.("Patient PDFs unchanged; the main backup can continue.");
      return;
    }
    let rootFolderId = "";
    try {
      const folder = await getOrCreatePatientImagePdfFolder();
      rootFolderId = String(folder.id);
    } catch (error: any) {
      // A network/auth failure is not proof that the remote file was deleted.
      // Preserve last-known-good metadata; changed source stamps are already
      // excluded from the master PDF manifest until a matching upload confirms.
      onProgress?.("Patient PDF verification deferred: " + String(error?.message || error) + ". Previous Drive copies were left untouched; the main data backup can continue.");
      return;
    }
    onProgress?.("Verifying " + archives.length + " patient PDF(s) in Google Drive…");
    for (let i = 0; i < archives.length; i++) {
      const archive = archives[i];
      try {
        onProgress?.("Checking patient image PDF " + (i + 1) + "/" + archives.length + ": " + archive.patientName);
        // Same ONE named folder the patient-save path uses. Uploading the
        // backup pass into the root folder while patient save used the
        // named folder made the two paths fight: loose root PDFs, moved
        // files and duplicate folders on every modify.
        const folderId = rootFolderId;
        let remote: any = null;
        if (archive.driveFileId) {
          try {
            const verified = await verifyPatientPdf(archive.driveFileId);
            if (String(verified.appProperties?.orthoPatientId || "") === archive.patientId) remote = verified;
          } catch { remote = null; }
        }
        if (!remote) remote = await findPatientPdfByPatientId(archive.patientId);
        if (!remote) remote = await findPatientPdfInFolder(archive.fileName, folderId);
        if (!remote) remote = await findPatientPdfInFolder(archive.fileName, rootFolderId);
        if (!remote) remote = await findPatientPdfByIdSuffix(archive.patientId, rootFolderId);
        if (remote?.id) await healLoosePatientPdfs(archive.patientId, folderId, remote);
        const local = archive.localUri ? await FileSystem.getInfoAsync(archive.localUri) : null;
        const localExists = !!local?.exists && Number(local?.size || 0) >= 8;
        const remoteMatchesArchive = !!remote &&
          remote.mimeType === "application/pdf" &&
          String(remote.appProperties?.orthoSourceStamp || "") === archive.sourceStamp &&
          String(remote.appProperties?.orthoPatientId || "") === archive.patientId;
        if (remoteMatchesArchive) {
          await ensureDriveFileInFolder(String(remote.id), folderId);
          await trashSupersededPatientPdfs(archive.patientId, String(remote.id), Number(archive.imageCount || 0));
          await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(remote.id), archive.patientId);
          continue;
        }
        if (!localExists) {
          // Clear the cached remote-confirmation flag. The following master
          // export will then embed available local patient photos instead of
          // writing a manifest reference to a Drive file that was not verified.
          await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, "", archive.patientId);
          onProgress?.("Patient PDF not verified on Drive and no local PDF is available to upload: " + archive.fileName + ". The main patient data backup will continue.");
          continue;
        }
        // SERIOUS merge guard (backup pass too): a partial local PDF must
        // never replace the fuller Drive PDF. Defer; merge on patient
        // open/add brings the full set back, then the upload retries.
        if (remote?.id && patientPdfUploadDecision(archive, remote) === "merge-required") {
          onProgress?.("Patient PDF merge waiting for " + archive.patientName + ": Drive has images not on this phone; Drive PDF left unchanged.");
          continue;
        }
        onProgress?.("Uploading patient PDF " + (i + 1) + "/" + archives.length + ": " + archive.fileName);
        const verified = await uploadPatientPdf(archive, folderId, remote);
        await trashSupersededPatientPdfs(archive.patientId, String(verified.id), Number(archive.imageCount || 0));
        await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(verified.id), archive.patientId);
      } catch (error: any) {
        // A failed request may be temporary; do not treat it as proof the old
        // remote file disappeared. New photo stamps still cannot enter the
        // master manifest until their upload has been confirmed.
        onProgress?.("Patient PDF sync deferred for " + archive.patientName + ": " + String(error?.message || error) + ". The main data backup will continue.");
      }
    }
  } catch (error: any) {
    onProgress?.("Patient PDF sync deferred: " + String(error?.message || error) + ". The main data backup will continue.");
  }
}
let pendingPatientPdfRetry: Promise<number> | null = null;

/** Counts patient PDFs whose local image archive has not been confirmed on Drive. */
/** Patient IDs whose image PDF is not yet confirmed on Drive (card badge). */
function locallyPendingPdfArchives(archives: PatientImageArchive[]): PatientImageArchive[] {
  return archives.filter((archive) =>
    Number(archive.imageCount || 0) > 0 &&
    (!archive.driveFileId || String(archive.driveSourceStamp || "") !== String(archive.sourceStamp || ""))
  );
}

let pendingPdfReconcileAt = 0;
/**
 * Clear false "PDF not uploaded" state: the badge/pending count read only
 * the local archive manifest, so a PDF already on Drive (uploaded by this
 * phone before a name/layout rebuild changed the local stamp, or by
 * another phone) still showed pending forever. Reconcile each locally
 * pending archive against Drive by patient ID and confirm it when Drive
 * provably holds it (see isPatientPdfConfirmedOnDrive). Throttled; a
 * Drive/auth failure leaves the local state untouched.
 */
async function reconcilePendingPatientPdfsWithDrive(): Promise<void> {
  const pending = locallyPendingPdfArchives(await getLocalPatientImageArchives());
  if (!pending.length) return;
  if (Date.now() - pendingPdfReconcileAt < 60_000) return;
  pendingPdfReconcileAt = Date.now();
  const email = await restoreGoogleAccountSilently().catch(() => null);
  if (!email && !getConnectedGoogleAccount()) return;
  for (const archive of pending) {
    try {
      let remote: any = null;
      if (archive.driveFileId) {
        try {
          const verified = await verifyPatientPdf(archive.driveFileId);
          const owner = String(verified.appProperties?.orthoPatientId || "");
          // Legacy uploaded PDFs may have no appProperties; the stored
          // Drive file id itself is identity proof when file is a live PDF.
          if (!owner || owner === archive.patientId) remote = verified;
        } catch { remote = null; }
      }
      if (!remote) remote = await findPatientPdfByPatientId(archive.patientId);
      let folderId = "";
      if (!remote) {
        const folder = await findPatientImagePdfFolder().catch(() => null);
        folderId = String(folder?.id || "");
        if (folderId) {
          remote = await findPatientPdfInFolder(archive.fileName, folderId).catch(() => null);
          if (!remote) remote = await findPatientPdfByIdSuffix(archive.patientId, folderId).catch(() => null);
        }
      }
      if (!remote) continue;
      const remoteInFolder = folderId
        ? await isPatientPdfInsideRootFolder(remote, folderId).catch(() => false)
        : Array.isArray(remote.parents) && remote.parents.length > 0;
      const remoteCountRaw = remote.appProperties?.orthoImageCount;
      const confirmed = isPatientPdfConfirmedOnDrive({
        remoteExists: !!remote.id,
        remoteStamp: String(remote.appProperties?.orthoSourceStamp || ""),
        remoteImageCount: remoteCountRaw === undefined || remoteCountRaw === null || remoteCountRaw === ""
          ? null : Number(remoteCountRaw),
        archiveStamp: archive.sourceStamp,
        archiveImageCount: Number(archive.imageCount || 0),
        baseRemoteStamp: archive.baseDriveSourceStamp || archive.driveSourceStamp || "",
        remotePatientIdMatches: String(remote.appProperties?.orthoPatientId || "") === archive.patientId,
        remoteNameMatches: String(remote.name || "") === archive.fileName,
        remoteInPatientPdfFolder: remoteInFolder,
        remoteFileIdMatchesArchive: !!archive.driveFileId && String(remote.id) === String(archive.driveFileId),
      });
      if (confirmed) {
        await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(remote.id), archive.patientId);
      }
    } catch { /* offline/auth: keep local pending state, retry later */ }
  }
}

export async function getPendingPatientPdfPatientIds(): Promise<string[]> {
  await reconcilePendingPatientPdfsWithDrive().catch(() => {});
  const archives = await getLocalPatientImageArchives();
  return locallyPendingPdfArchives(archives).map((archive) => String(archive.patientId));
}

export async function getPendingPatientImagePdfUploadCount(): Promise<number> {
  await reconcilePendingPatientPdfsWithDrive().catch(() => {});
  const archives = await getLocalPatientImageArchives();
  return locallyPendingPdfArchives(archives).length;
}

/**
 * Pure decision used by the Logbook banner and the guard tests: patient PDFs
 * are blocked by a missing Google account exactly when PDFs are pending and
 * no account is connected on this phone.
 */
export function isPatientPdfUploadBlocked(pendingCount: number, hasGoogleAccount: boolean): boolean {
  return Number(pendingCount || 0) > 0 && !hasGoogleAccount;
}

export type PatientPdfUploadBlock = "no-account" | "folder-not-shared" | "unknown";
export type PatientPdfUploadStatus = {
  pending: number;
  blocked: PatientPdfUploadBlock | null;
  accountEmail: string | null;
  message: string;
};

/**
 * Why patient PDFs are stuck, in words the Logbook banner can show. The
 * retry queue itself used to fail silently in both cases: with no Google
 * account it returned the pending count with no message, and with an
 * unshared folder the folder error was swallowed per archive. A staff phone
 * with no Google account cannot reach Drive at all — every Drive call needs
 * an authenticated Google account on the device, and images must never go to
 * Supabase — so the fix is to say so on the screen where the user works and
 * offer the connect screen, not to pretend the upload will happen on its own.
 * The PDFs upload into the clinic-shared Patient Image PDFs folder using the
 * staff member's own connected Google account (the administrator shares the
 * folder with that exact address).
 */
export async function getPatientPdfUploadStatus(): Promise<PatientPdfUploadStatus> {
  const pending = await getPendingPatientImagePdfUploadCount();
  if (!pending) return { pending: 0, blocked: null, accountEmail: getConnectedGoogleAccount(), message: "" };
  let email: string | null = null;
  try { email = await restoreGoogleAccountSilently(); } catch { email = null; }
  if (!email) email = getConnectedGoogleAccount();
  if (!email) {
    return {
      pending,
      blocked: "no-account",
      accountEmail: null,
      message: "Connect a Google account to upload patient-image PDFs.",
    };
  }
  try {
    const folder = await findPatientImagePdfFolder();
    if (!folder?.id) {
      return {
        pending,
        blocked: "folder-not-shared",
        accountEmail: email,
        message: "The clinic's Patient Image PDFs folder is not shared with " + email + ". Ask the administrator to share it with this Google account.",
      };
    }
  } catch (error: any) {
    return {
      pending,
      blocked: "unknown",
      accountEmail: email,
      message: String(error?.message || error || "Could not check the Patient Image PDFs folder."),
    };
  }
  return { pending, blocked: null, accountEmail: email, message: "" };
}

/**
 * Retry the durable local patient-PDF queue independently of the main backup.
 * The archive manifest is the queue: a PDF stays pending until Drive confirms
 * the same patient ID and source stamp.
 */
export function retryPendingPatientImagePdfUploads(): Promise<number> {
  if (pendingPatientPdfRetry) return pendingPatientPdfRetry;
  pendingPatientPdfRetry = (async () => {
    // Reconcile every local patient with image bytes before checking the queue.
    // This also creates archives for older patients that predate the PDF
    // manifest; retrying only existing manifest rows left those patients out.
    await archiveEligiblePatientImages();
    let pending = await getPendingPatientImagePdfUploadCount();
    if (!pending) return 0;
    if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently();
    if (!getConnectedGoogleAccount()) return pending;
    // Rebuild only archives already marked pending, in case an earlier build
    // saved the manifest but the local PDF file was lost or incomplete.
    const archives = await getLocalPatientImageArchives();
    const pendingArchives = archives.filter((archive) =>
      Number(archive.imageCount || 0) > 0 &&
      (!archive.driveFileId || String(archive.driveSourceStamp || "") !== String(archive.sourceStamp || ""))
    );
    for (const archive of pendingArchives) {
      try {
        await archivePatientImagesForPatient(archive.patientId);
      } catch (error) {
        console.warn("[drive-patient-pdf] local archive rebuild deferred:", archive.patientId, error);
      }
    }
    await uploadPatientImageArchivesToDrive();
    pending = await getPendingPatientImagePdfUploadCount();
    return pending;
  })().finally(() => {
    pendingPatientPdfRetry = null;
  });
  return pendingPatientPdfRetry;
}

async function downloadPatientImageArchivesFromDrive(backup: any, onProgress?: (stage: string) => void): Promise<void> {
  const patientById = new Map<string, any>(
    (Array.isArray(backup?.patients) ? backup.patients : [])
      .filter((patient: any) => patient?.id != null)
      .map((patient: any) => [String(patient.id), patient]),
  );
  const refs = new Map<string, any>();
  // Restore only patient PDFs created/updated in the last 48 hours. Older PDFs
  // remain in Drive and can be downloaded from the individual patient's record.
  const isActivePatient = (_ref: any, patientId: string): boolean => patientById.has(patientId);
  for (const item of Array.isArray(backup?.patientImageArchives) ? backup.patientImageArchives : []) {
    if (item?.patientId && item?.fileName && isActivePatient(item, String(item.patientId))) {
      refs.set(String(item.fileName), item);
    }
  }
  for (const patient of Array.isArray(backup?.patients) ? backup.patients : []) {
    if (patient?.id && patient?.photo_archive_file_name) {
      const fileName = String(patient.photo_archive_file_name);
      const ref = {
        patientId: String(patient.id), patientName: String(patient.name || "Patient"), mrNo: String(patient.mr_no || ""),
        fileName, sourceStamp: String(patient.photo_archive_source_stamp || ""),
        archivedAt: String(patient.photo_archived_at || patient.date || patient.created_at || ""),
        imageCount: Number(patient.photo_archive_image_count || 0),
      };
      if (isActivePatient(ref, String(patient.id)) && !refs.has(fileName)) refs.set(fileName, ref);
    }
  }
  const folder = await findPatientImagePdfFolder();
  if (!folder?.id) {
    onProgress?.("Patient PDFs skipped: the Patient Image PDFs folder is missing. Patient and inventory data can still be restored.");
    return;
  }
  // Older master backups may not contain a PDF manifest. Discover those PDFs
  // by their Drive appProperties patient ID, not by patient name alone, so a
  // new phone can restore archives that already exist in Drive without asking
  // the user to select PDFs manually or attaching another patient's images.
  const cutoffIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const cutoffMs = Date.parse(cutoffIso);
  const recentFileNames = new Set<string>();
  // Let Drive filter old archives server-side so restore does not enumerate or
  // inspect the whole patient PDF library on the phone.
  const folderQuery = encodeURIComponent("'" + escapeDriveQuery(String(folder.id)) +
    "' in parents and mimeType = 'application/pdf' and trashed = false and modifiedTime > '" + cutoffIso + "'");
  let pageToken = "";
  do {
    const tokenParam = pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "";
    const response = await driveRequest(DRIVE_API + "?q=" + folderQuery +
      "&spaces=drive&pageSize=1000&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true" +
      "&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties),nextPageToken" + tokenParam);
    const data = await response.json();
    for (const remote of Array.isArray(data.files) ? data.files : []) {
      const fileName = String(remote?.name || "");
      const manifestRef = refs.get(fileName);
      // Legacy PDFs without appProperties can only be matched using an exact
      // filename already referenced by the backup manifest.
      const remotePatientId = String(remote?.appProperties?.orthoPatientId || "");
      const patientId = remotePatientId || String(manifestRef?.patientId || "");
      const modifiedMs = Date.parse(String(remote?.modifiedTime || ""));
      if (!remote?.id || !patientId || !patientById.has(patientId) ||
          (remotePatientId && manifestRef?.patientId && remotePatientId !== String(manifestRef.patientId)) ||
          !Number.isFinite(modifiedMs) || modifiedMs <= cutoffMs ||
          remote.mimeType !== "application/pdf" || !/^[^/\\]{1,180}\.pdf$/i.test(fileName)) continue;
      const patient = patientById.get(patientId);
      recentFileNames.add(fileName);
      refs.set(fileName, {
        ...(manifestRef || {}),
        patientId,
        patientName: String(patient?.name || manifestRef?.patientName || "Patient"),
        mrNo: String(patient?.mr_no || manifestRef?.mrNo || ""),
        fileName,
        sourceStamp: String(remote?.appProperties?.orthoSourceStamp || manifestRef?.sourceStamp || ""),
        archivedAt: String(remote?.modifiedTime || manifestRef?.archivedAt || patient?.date || patient?.created_at || ""),
        imageCount: Number(remote?.appProperties?.orthoImageCount ?? manifestRef?.imageCount ?? 0),
        driveFileId: String(remote.id),
        driveModifiedTime: String(remote.modifiedTime),
      });
    }
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken);
  // The manifest may mention many older PDFs. Remove every one that was not
  // confirmed by Drive as modified within the latest 48 hours.
  // PDFs live in per-patient named subfolders, so the root-folder listing
  // above never sees them: confirm those by patient ID before pruning, or
  // a restore would drop every recently-uploaded patient PDF.
  for (const [fileName, ref] of Array.from(refs)) {
    if (recentFileNames.has(fileName)) continue;
    try {
      const byId = await findPatientPdfByPatientId(String(ref.patientId));
      const modifiedMs = Date.parse(String(byId?.modifiedTime || ""));
      if (byId?.id && Number.isFinite(modifiedMs) && modifiedMs > cutoffMs) {
        recentFileNames.add(fileName);
        refs.set(fileName, {
          ...ref,
          driveFileId: String(byId.id),
          driveModifiedTime: String(byId.modifiedTime),
          sourceStamp: String(byId.appProperties?.orthoSourceStamp || ref.sourceStamp || ""),
          imageCount: Number(byId.appProperties?.orthoImageCount ?? ref.imageCount ?? 0),
        });
      }
    } catch { /* unconfirmed refs are pruned below */ }
  }
  for (const fileName of Array.from(refs.keys())) {
    if (!recentFileNames.has(fileName)) refs.delete(fileName);
  }
  if (!refs.size) {
    onProgress?.("No patient PDFs from the latest 48 hours need restoring. Older patient PDFs remain in Google Drive and can be downloaded manually from that patient's record.");
    return;
  }
  if (Platform.OS !== "web" && !FileSystem.cacheDirectory) {
    onProgress?.("Patient PDFs skipped: temporary phone storage is unavailable. Patient and inventory data can still be restored.");
    return;
  }
  const token = await accessToken();
  const downloaded: { ref: any; uri: string; id: string; bytes?: Uint8Array }[] = [];
  try {
    let i = 0;
    for (const [fileName, ref] of refs) {
      i++;
      if (!/^[^/\\]{1,180}\.pdf$/i.test(fileName)) {
        onProgress?.("Skipping invalid patient PDF filename: " + fileName);
        continue;
      }
      onProgress?.("Verifying recent patient PDF " + i + "/" + refs.size + ": " + fileName);
      let remote: any = null;
      try {
        if (ref.driveFileId) {
          try { remote = await verifyPatientPdf(String(ref.driveFileId)); } catch { remote = null; }
        }
        if (!remote?.id) remote = await findPatientPdfByPatientId(String(ref.patientId));
        if (!remote?.id) remote = await findPatientPdfInFolder(fileName, String(folder.id));
      } catch (error: any) {
        onProgress?.("Skipping patient PDF " + fileName + ": " + String(error?.message || error));
        continue;
      }
      const remotePatientId = String(remote?.appProperties?.orthoPatientId || "");
      const insideTree = remote?.id ? await isPatientPdfInsideRootFolder(remote, String(folder.id)) : false;
      if (!remote?.id || remote.mimeType !== "application/pdf" || Number(remote.size || 0) < 8 ||
          (remotePatientId && remotePatientId !== String(ref.patientId)) ||
          !insideTree) {
        // A stale/missing or differently-owned PDF must not abort restoring
        // unrelated records, and must never be attached to the wrong patient.
        onProgress?.("Skipping missing or invalid patient PDF: " + fileName + ". Other backup data will still restore.");
        continue;
      }
      const target = (FileSystem.cacheDirectory || "") + "ortho-patient-pdf-restore-" + Date.now() + "-" + i + ".pdf";
      onProgress?.("Downloading recent patient PDF " + i + "/" + refs.size + ": " + fileName);
      try {
        if (Platform.OS === "web") {
          const res = await fetchWithTimeout(DRIVE_API + "/" + encodeURIComponent(String(remote.id)) + "?alt=media",
            { headers: { Authorization: "Bearer " + token } }, 120000);
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (!res.ok || bytes.length < 8 || bytes.length !== Number(remote.size || 0)) {
            throw new Error("download was incomplete or size verification failed");
          }
          // Bytes direct: blob+fetch was blocked by Cloudflare CSP.
          downloaded.push({ ref: { ...ref, driveFileId: String(remote.id) }, uri: "", id: String(remote.id), bytes });
        } else {
          const result = await FileSystem.downloadAsync(DRIVE_API + "/" + encodeURIComponent(String(remote.id)) + "?alt=media",
            target, { headers: { Authorization: "Bearer " + token } });
          const info = await FileSystem.getInfoAsync(result.uri);
          if (Number(result.status || 0) < 200 || Number(result.status || 0) >= 300 ||
              !info.exists || Number(info.size || 0) < 8 || Number(info.size || 0) !== Number(remote.size || 0)) {
            throw new Error("download was incomplete or size verification failed");
          }
          downloaded.push({ ref: { ...ref, driveFileId: String(remote.id) }, uri: result.uri, id: String(remote.id) });
        }
      } catch (error: any) {
        if (Platform.OS !== "web") try { await FileSystem.deleteAsync(target, { idempotent: true }); } catch {}
        onProgress?.("Skipping patient PDF " + fileName + ": " + String(error?.message || error) + ". Other backup data will still restore.");
      }
    }
    for (const item of downloaded) {
      try {
        const meta = {
          patientId: String(item.ref.patientId), patientName: String(item.ref.patientName || "Patient"),
          mrNo: String(item.ref.mrNo || ""), fileName: String(item.ref.fileName),
          sourceStamp: String(item.ref.sourceStamp || ""), archivedAt: String(item.ref.archivedAt || ""),
          imageCount: Number(item.ref.imageCount || 0), driveFileId: item.id,
        };
        if (Platform.OS === "web" && item.bytes) await installPatientImageArchivePdfBytes(meta, item.bytes);
        else await installPatientImageArchivePdf(meta, item.uri);
      } catch (error: any) {
        onProgress?.("Could not install patient PDF " + String(item.ref.fileName) + ": " + String(error?.message || error) + ". Other backup data will still restore.");
      }
    }
  } finally {
    for (const item of downloaded) {
      if (Platform.OS !== "web" && item.uri) try { await FileSystem.deleteAsync(item.uri, { idempotent: true }); } catch {}
    }
  }
}


export async function downloadPatientImageArchiveForPatient(
  patient: { id: string; name?: string; mrNo?: string },
  onProgress?: (stage: string) => void,
): Promise<{ localUri: string; sourceStamp: string; driveFileId: string; imageCount: number }> {
  const patientId = String(patient?.id || "").trim();
  if (!patientId) throw new Error("Save the patient record before downloading its archived images.");
  const folders = await findPatientImagePdfFolders();
  if (!folders.length) throw new Error("The Patient Image PDFs folder was not found in the connected Google Drive.");
  const folder = folders[0];
  const archives = await getLocalPatientImageArchives();
  const local = archives.find(item => item.patientId === patientId);
  const safeFilePart = (value: string) => String(value || "").normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "")
    .replace(/[^a-zA-Z0-9 -]/g, "").trim().replace(/\\s+/g, " ").replace(/ /g, "-").slice(0, 64) || "Patient";
  const expectedFileName = [safeFilePart(String(patient.name || local?.patientName || "Patient")),
    (patient.mrNo || local?.mrNo) ? "MR-" + safeFilePart(String(patient.mrNo || local?.mrNo || "")) : "",
    safeFilePart(patientId).slice(-10)].filter(Boolean).join(" - ") + ".pdf";
  const fileName = local?.fileName || expectedFileName;
  const token = await accessToken();
  onProgress?.("Finding this patient's archived PDF…");
  // Look the PDF up by patient ID across the whole Drive first. Uploads store
  // the PDF in a per-patient named subfolder under the Patient Image PDFs
  // root folder, so a search restricted to the root folder's direct children
  // ('<root>' in parents) can never find it — that was the "No verified
  // image PDF for this exact patient ID was found" failure, even though the
  // PDF was on Drive. The patient-ID match is exact, and the folder-tree
  // check below still confines the result to this patient's PDF folder.
  let remote = await findPatientPdfByPatientId(patientId);
  const insideAnyTree = async (file: any): Promise<boolean> => {
    for (const candidate of folders) {
      if (await isPatientPdfInsideRootFolder(file, String(candidate.id))) return true;
    }
    return false;
  };
  if (remote?.id && !(await insideAnyTree(remote))) {
    // Exact patient-ID match outside every candidate folder tree: do not
    // download it, but do not stop either — a verified copy may exist
    // inside the tree under the legacy filename.
    remote = null;
  }
  if (!remote && fileName) {
    // Older patient PDFs may predate Drive appProperties and sit in the
    // per-patient named subfolder. The generated filename includes this
    // patient's ID suffix, so accept a metadata-free legacy file only on
    // exact filename match AND inside a candidate folder tree.
    const byNameCandidates = [
      ...(await findPatientPdfsByExactName(expectedFileName)),
      ...(fileName !== expectedFileName ? await findPatientPdfsByExactName(fileName) : []),
    ];
    for (const byName of byNameCandidates) {
      if (byName?.id && byName.mimeType === "application/pdf" &&
          (!byName.appProperties?.orthoPatientId || String(byName.appProperties.orthoPatientId) === patientId.slice(0,100)) &&
          await insideAnyTree(byName)) { remote = byName; break; }
    }
    if (!remote) {
      for (const candidate of folders) {
        const byName = await findPatientPdfInFolder(fileName, String(candidate.id));
        if (byName?.id && byName.mimeType === "application/pdf" &&
            String(byName.name || "") === expectedFileName &&
            (!byName.appProperties?.orthoPatientId || String(byName.appProperties.orthoPatientId) === patientId.slice(0,100))) { remote = byName; break; }
      }
    }
  }
  const remotePatientId = String(remote?.appProperties?.orthoPatientId || "");
  const insideTree = remote?.id ? await insideAnyTree(remote) : false;
  if (!remote?.id || remote.mimeType !== "application/pdf" || Number(remote.size || 0) < 8 ||
      (remotePatientId && remotePatientId !== patientId.slice(0,100)) ||
      (!remotePatientId && String(remote.name || "") !== expectedFileName) ||
      !insideTree) {
    throw new Error("No verified image PDF for this exact patient ID was found. No other patient's images were downloaded.");
  }
  if (Platform.OS !== "web" && !FileSystem.cacheDirectory) throw new Error("Temporary phone storage is unavailable.");
  onProgress?.("Downloading archived images for " + String(patient.name || "this patient") + "…");
  const target = (FileSystem.cacheDirectory || "") + "ortho-patient-pdf-" + Date.now() + ".pdf";
  try {
    let resultUri = target;
    let webBytes: Uint8Array | null = null;
    if (Platform.OS === "web") {
      const res = await fetchWithTimeout(DRIVE_API + "/" + encodeURIComponent(String(remote.id)) + "?alt=media",
        { headers: { Authorization: "Bearer " + token } }, 120000);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!res.ok || bytes.length < 8 || bytes.length !== Number(remote.size || 0)) {
        throw new Error("The patient's PDF download was incomplete. Try again when the connection is stable.");
      }
      webBytes = bytes; // bytes direct, no blob+fetch (Cloudflare CSP)
    } else {
      const result = await FileSystem.downloadAsync(DRIVE_API + "/" + encodeURIComponent(String(remote.id)) + "?alt=media",
        target, { headers: { Authorization: "Bearer " + token } });
      const info = await FileSystem.getInfoAsync(result.uri);
      if (Number(result.status || 0) < 200 || Number(result.status || 0) >= 300 ||
          !info.exists || Number(info.size || 0) < 8 || Number(info.size || 0) !== Number(remote.size || 0)) {
        throw new Error("The patient's PDF download was incomplete. Try again when the connection is stable.");
      }
      resultUri = result.uri;
    }
    const installMeta = {
      patientId, patientName: String(patient.name || local?.patientName || "Patient"),
      mrNo: String(patient.mrNo || local?.mrNo || ""), fileName: String(remote.name),
      sourceStamp: String(remote.appProperties?.orthoSourceStamp || local?.sourceStamp || ""),
      archivedAt: String(remote.modifiedTime || local?.archivedAt || new Date().toISOString()),
      imageCount: Number(remote.appProperties?.orthoImageCount ?? (local ? local.imageCount : -1)), driveFileId: String(remote.id),
      // The downloaded PDF is confirmed current on Drive: record its stamp
      // so the uploader does not treat it as stale and re-upload it as a
      // second PDF after the download.
      driveSourceStamp: String(remote.appProperties?.orthoSourceStamp || local?.driveSourceStamp || ""),
      // Merge lineage: this phone now holds the full Drive set. Legacy
      // PDFs without a stamp use the file id as the lineage token.
      baseDriveSourceStamp: String(remote.appProperties?.orthoSourceStamp || ("file:" + String(remote.id))),
    };
    if (Platform.OS === "web" && webBytes) await installPatientImageArchivePdfBytes(installMeta, webBytes);
    else await installPatientImageArchivePdf(installMeta, resultUri);
    const installed = await getPatientImageArchive(patientId);
    if (!installed?.localUri) throw new Error("The patient PDF was downloaded, but the verified phone copy could not be found.");
    return {
      localUri: installed.localUri,
      sourceStamp: String(remote.appProperties?.orthoSourceStamp || installed.sourceStamp || ""),
      driveFileId: String(remote.id),
      imageCount: Number(installed.imageCount || 0),
    };
  } finally {
    if (Platform.OS !== "web") await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
  }
}

// ------------------------------------------------------------------
// Note-page images: separate from patient photos/PDF. Bytes live ONLY in
// this per-patient Drive file (plus Drive backup photoAssets); Supabase
// sync carries only refs (id+hash+owner). Other users download this file
// when opening the patient, so note images show for everyone, exact.
function noteImagesFileName(patientId: string): string {
  return "Note Images - " + String(patientId || "").replace(/[^a-zA-Z0-9-]/g, "").slice(-24) + ".json";
}
async function findNoteImagesFiles(patientId: string): Promise<any[]> {
  const name = noteImagesFileName(patientId);
  const fields = "&spaces=drive&pageSize=50&orderBy=modifiedTime%20desc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,mimeType,size,modifiedTime,parents,appProperties)";
  const queries = [
    "name = '" + escapeDriveQuery(name) + "' and trashed = false",
    // Name-only search missed a renamed/duplicate-healed file; the
    // appProperties tag identifies this patient's note-images file
    // exactly, whatever its current name is.
    "appProperties has { key='orthoKind' and value='note-images' } and " +
      "appProperties has { key='orthoPatientId' and value='" +
      escapeDriveQuery(String(patientId).slice(0, 100)) + "' } and trashed = false",
  ];
  const byId = new Map<string, any>();
  let lastError: any = null;
  for (const query of queries) {
    try {
      const response = await driveRequest(DRIVE_API + "?q=" + encodeURIComponent(query) + fields);
      const data = await response.json();
      for (const f of (Array.isArray(data.files) ? data.files : [])) {
        if (!f?.id) continue;
        const tagged = String(f.appProperties?.orthoKind || "") === "note-images" &&
          String(f.appProperties?.orthoPatientId || "") === String(patientId).slice(0, 100);
        if (tagged || (String(f.name || "") === name &&
          (!f.appProperties?.orthoPatientId || String(f.appProperties.orthoPatientId) === String(patientId).slice(0, 100))))
          byId.set(String(f.id), f);
      }
    } catch (e) { lastError = e; }
  }
  // Global name/tag search does not reliably return a file that lives
  // inside a folder shared with this account (other user connected
  // their own Google, clinic folder shared to them): patient PDF
  // download already searches the folder tree for exactly this reason,
  // note images did not — adder saw it, other user never did. Search
  // every Patient Image PDFs folder's children directly too.
  try {
    const backupFolderId = await findBackupFolderId().catch(() => null);
    for (const folder of [...await findPatientImagePdfFolders(), ...(backupFolderId ? [{ id: backupFolderId }] : [])]) {
      if (!folder?.id) continue;
      for (const query of [
        "'" + escapeDriveQuery(String(folder.id)) + "' in parents and name = '" +
          escapeDriveQuery(name) + "' and trashed = false",
        "'" + escapeDriveQuery(String(folder.id)) + "' in parents and " +
          "appProperties has { key='orthoKind' and value='note-images' } and trashed = false",
      ]) {
        try {
          const response = await driveRequest(DRIVE_API + "?q=" + encodeURIComponent(query) + fields);
          const data = await response.json();
          for (const f of (Array.isArray(data.files) ? data.files : [])) {
            if (!f?.id) continue;
            const tagged = String(f.appProperties?.orthoKind || "") === "note-images" &&
              String(f.appProperties?.orthoPatientId || "") === String(patientId).slice(0, 100);
            if (tagged || (String(f.name || "") === name &&
              (!f.appProperties?.orthoPatientId || String(f.appProperties.orthoPatientId) === String(patientId).slice(0, 100))))
              byId.set(String(f.id), f);
          }
        } catch (e) { lastError = e; }
      }
    }
  } catch (e) { lastError = e; }
  if (!byId.size && lastError) throw lastError;
  return [...byId.values()];
}
async function downloadNoteImagesFile(fileId: string): Promise<NoteImageDriveEntry[]> {
  // driveRequest retries once on a stale-token 401; the raw fetch did
  // not, so an expired web token silently hid note images from others.
  const response = await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(String(fileId)) + "?alt=media&supportsAllDrives=true");
  if (!response.ok) throw new Error("Note images download failed (HTTP " + response.status + ").");
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start >= 0 && end > start) { try { parsed = JSON.parse(text.slice(start, end + 1)); } catch {} }
  }
  if (!parsed) throw new Error("Note images file could not be read.");
  return mergeNoteImageDriveEntries([], Array.isArray(parsed?.entries) ? parsed.entries : []);
}
export async function downloadNoteImagesFromDrive(patientId: string): Promise<NoteImageDriveEntry[]> {
  // Duplicate note-images files exist (each phone/folder heal could
  // create one). Reading only the newest orphaned images stored in
  // the others, so other users never saw them. Merge ALL duplicates;
  // tombstones still win, exact id/hash only.
  const files = await findNoteImagesFiles(patientId);
  if (!files.length) return [];
  let merged: NoteImageDriveEntry[] = [];
  let lastError: any = null;
  let readAny = false;
  for (const file of files) {
    try { merged = mergeNoteImageDriveEntries(merged, await downloadNoteImagesFile(String(file.id))); readAny = true; }
    catch (e) { lastError = e; }
  }
  if (!readAny && lastError) throw lastError;
  return merged;
}
async function noteImageDataUri(uri: string): Promise<string> {
  const value = String(uri || "");
  if (/^data:image\//i.test(value)) return value;
  if (/^blob:/i.test(value)) {
    // Web picker image not yet converted: read its bytes now, or the
    // upload silently had nothing and other users never saw it.
    try {
      const blob = await (await fetch(value)).blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = ""; const CH = 0x8000;
      for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode(...buf.subarray(i, i + CH));
      return "data:" + (blob.type || "image/jpeg") + ";base64," + btoa(bin);
    } catch { return ""; }
  }
  if (/^(file|content):\/\//i.test(value)) {
    let base64 = "";
    try {
      base64 = await FileSystem.readAsStringAsync(value, { encoding: FileSystem.EncodingType.Base64 });
    } catch {
      // Android picker content:// URIs are not always directly readable;
      // copy into cache first, or the upload silently had no bytes and
      // other users never saw the note image.
      if (!FileSystem.cacheDirectory) throw new Error("Device cache storage is unavailable.");
      const staged = FileSystem.cacheDirectory + "ortho-note-image-" + Date.now() + ".jpg";
      await FileSystem.copyAsync({ from: value, to: staged });
      try { base64 = await FileSystem.readAsStringAsync(staged, { encoding: FileSystem.EncodingType.Base64 }); }
      finally { await FileSystem.deleteAsync(staged, { idempotent: true }).catch(() => {}); }
    }
    if (!base64) return "";
    const ext = (value.split("?")[0].split(".").pop() || "jpg").toLowerCase();
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return "data:" + mime + ";base64," + base64;
  }
  return "";
}
// Persistent note-image upload outbox (1.6.73): saving a note image
// while Google was disconnected used to retry ONLY when that exact
// patient file was reopened on the adder phone. If the adder never
// reopened it, bytes never reached Drive and other users saw a blank
// note forever (Muskan MR 1293). Every upload attempt queues the
// patient here first; only a verified Drive upload clears it. The
// background sweep (drive-auto-backup) retries on app start,
// foreground, Google token renewal and every 5 minutes, and also
// discovers already-stuck local note images once a day.
const NOTE_IMAGE_PENDING_KEY = "note_image_upload_pending_v1";
const NOTE_IMAGE_DISCOVERY_KEY = "note_image_discovery_sweep_v1";
function readNoteImagePending(): string[] {
  try {
    initializeDatabase();
    const row = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", [NOTE_IMAGE_PENDING_KEY]);
    const parsed = row?.value ? JSON.parse(String(row.value)) : [];
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch { return []; }
}
function writeNoteImagePending(ids: string[]) {
  try {
    initializeDatabase();
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
      [NOTE_IMAGE_PENDING_KEY, JSON.stringify([...new Set(ids)].slice(0, 200))]);
  } catch {}
}
export function queueNoteImageUpload(patientId: string) {
  if (!patientId) return;
  const ids = readNoteImagePending();
  if (!ids.includes(String(patientId))) writeNoteImagePending([...ids, String(patientId)]);
}
function clearNoteImageUpload(patientId: string) {
  writeNoteImagePending(readNoteImagePending().filter((id) => id !== String(patientId)));
}
let noteImageSweepInFlight: Promise<number> | null = null;
/** Retry queued + already-stuck note-image uploads. collectLocal is
 * injected by drive-auto-backup (dept-store) to avoid an import cycle.
 * Returns how many patients still pending. Uploads only images missing
 * from Drive, exact id/hash; merged into the same Drive file in place,
 * never a duplicate. No Google = stays queued, no private folder. */
export function retryPendingNoteImageUploads(
  collectLocal: (patientId: string) => any[],
  discoverPatientIds: () => string[],
): Promise<number> {
  if (noteImageSweepInFlight) return noteImageSweepInFlight;
  noteImageSweepInFlight = (async () => {
    let pending = readNoteImagePending();
    // Discovery at most once a day: find stuck images saved before the
    // outbox existed, without a Drive check for every patient each open.
    try {
      initializeDatabase();
      const row = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", [NOTE_IMAGE_DISCOVERY_KEY]);
      const last = Number(row?.value || 0);
      if (!last || Date.now() - last > 24 * 60 * 60 * 1000) {
        db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
          [NOTE_IMAGE_DISCOVERY_KEY, String(Date.now())]);
        for (const id of discoverPatientIds()) if (!pending.includes(id)) pending.push(id);
        writeNoteImagePending(pending);
      }
    } catch {}
    if (!pending.length) return 0;
    if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently().catch(() => null);
    if (!getConnectedGoogleAccount()) return pending.length;
    for (const patientId of pending.slice(0, 20)) {
      try {
        const local = collectLocal(patientId);
        if (!local.length) { clearNoteImageUpload(patientId); continue; }
        const inDrive = new Set(
          (await downloadNoteImagesFromDrive(patientId))
            .filter((e) => !e.deletedAt && e.dataUri)
            .flatMap((e) => [e.id, e.hash].filter(Boolean)));
        const missing = local.filter((e: any) =>
          !(e.id && inDrive.has(e.id)) && !(e.hash && inDrive.has(e.hash)));
        if (!missing.length) { clearNoteImageUpload(patientId); continue; }
        await uploadNoteImagesToDrive(patientId, missing); // clears queue on verified success
      } catch (error) {
        console.warn("[drive-note-images] upload still pending:", patientId, error);
      }
    }
    return readNoteImagePending().length;
  })().finally(() => { noteImageSweepInFlight = null; });
  return noteImageSweepInFlight;
}

export async function uploadNoteImagesToDrive(
  patientId: string,
  entries: (NoteImageDriveEntry & { uri?: string })[],
): Promise<NoteImageDriveEntry[]> {
  queueNoteImageUpload(patientId);
  if (!entries.length) return downloadNoteImagesFromDrive(patientId).catch(() => []);
  const prepared: NoteImageDriveEntry[] = [];
  let unreadable = 0;
  for (const entry of entries) {
    // One unreadable/missing local file must not block every other
    // note image's upload (a cleared picker cache file threw here and
    // all images stayed on this phone only). Entries with no local
    // bytes at all (synced page edited here, bytes already in Drive)
    // are skipped, not an error.
    if (!entry.deletedAt && !entry.dataUri && !entry.uri) continue;
    try {
      const dataUri = entry.deletedAt ? "" : (entry.dataUri || await noteImageDataUri(entry.uri || ""));
      if (!entry.deletedAt && !dataUri) { unreadable += 1; continue; }
      prepared.push({ ...entry, uri: undefined, dataUri } as NoteImageDriveEntry);
    } catch { unreadable += 1; }
  }
  if (!prepared.length) {
    if (unreadable) throw new Error("Note image bytes could not be read on this phone.");
    return downloadNoteImagesFromDrive(patientId).catch(() => []);
  }
  // Merge every duplicate first. If existing entries cannot be read,
  // abort instead of overwriting the file with only this phone's
  // entries (that erased other users' note images).
  const existingFiles = await findNoteImagesFiles(patientId);
  const existing = existingFiles.length ? await downloadNoteImagesFromDrive(patientId) : [];
  const merged = mergeNoteImageDriveEntries(existing, prepared);
  const text = JSON.stringify({ version: 1, patientId, entries: merged });
  const appProperties = { orthoPatientId: String(patientId).slice(0, 100), orthoKind: "note-images" };
  let lastError: any = null;
  // Write the full merged set into an existing file this account can
  // modify; a read-only shared duplicate must not block the upload.
  // Verify by reading back: an upload that "succeeded" into a file
  // other devices cannot find/read left the image on this phone only
  // with no error. Only confirmed entries count as uploaded.
  const verify = async (): Promise<boolean> => {
    try {
      const back = await downloadNoteImagesFromDrive(patientId);
      return prepared.every((entry) => entry.deletedAt
        ? back.some((b) => ((entry.id && b.id === entry.id) || (entry.hash && b.hash === entry.hash)) && b.deletedAt)
        : back.some((b) => ((entry.id && b.id === entry.id) || (entry.hash && b.hash === entry.hash)) && !b.deletedAt && !!b.dataUri));
    } catch { return false; }
  };
  // Canonical-folder guarantee: success means the merged file sits in
  // the clinic Patient Image PDFs folder (admin-owned / shared to this
  // account), not merely that THIS account can read it back. Writing a
  // legacy file in a private own folder passed self-verify forever
  // while other users never saw the note image.
  const folder = await getOrCreatePatientImagePdfFolder();
  const inCanonical = (file: any) =>
    Array.isArray(file?.parents) && file.parents.map(String).includes(String(folder.id));
  const ordered = [...existingFiles].sort((a, b) => Number(inCanonical(b)) - Number(inCanonical(a)));
  for (const file of ordered) {
    try {
      await uploadContent(text, String(file.id), undefined, noteImagesFileName(patientId), { appProperties });
      if (!inCanonical(file)) {
        // Move it into the canonical folder; if this account cannot
        // move it (not owner), fall through to creating the merged
        // file directly in the canonical folder below.
        try { await ensureDriveFileInFolder(String(file.id), String(folder.id)); }
        catch { continue; }
      }
      if (await verify()) { clearNoteImageUpload(patientId); return merged; }
      lastError = new Error("Note image upload could not be confirmed in Drive.");
    } catch (e) { lastError = e; }
  }
  try {
    await uploadContent(text, undefined, undefined, noteImagesFileName(patientId),
      { parents: [String(folder.id)], appProperties });
    if (await verify()) { clearNoteImageUpload(patientId); return merged; }
    throw new Error("Note image upload could not be confirmed in Drive.");
  } catch (e) { throw lastError || e; }
}

async function uploadContent(backupText: string, existingId?: string, onProgress?: (stage: string) => void, fileName: string = BACKUP_NAME, extraMetadata?: Record<string, any>) {
  let token = await freshAccessToken(await accessToken());
  // The native uploader receives a file URI, not the backup string. Use it for
  // every payload size so large photo backups avoid TextEncoder's extra full-size
  // allocation and can continue on a foreground service while Android is busy.
  let useNativeBackground = Platform.OS === "android" &&
    !!NativeModules.DriveBackgroundUpload?.startUpload &&
    !!NativeModules.DriveBackgroundUpload?.getStatus;
  let stagedFileUri: string | null = null;
  let totalBytes = 0;
  let bytes: Uint8Array | null = null;

  if (useNativeBackground) {
    if (!FileSystem.cacheDirectory) throw new Error("Device cache storage is unavailable for the Drive backup.");
    stagedFileUri = FileSystem.cacheDirectory + "ortho-drive-backup-" + Date.now() + ".json";
    try {
      await writeBackupTextInChunks(stagedFileUri, backupText);
      const info = await FileSystem.getInfoAsync(stagedFileUri);
      if (!info.exists || typeof info.size !== "number" || info.size <= 0) {
        throw new Error("Could not prepare the backup file for background upload.");
      }
      totalBytes = info.size;
    } catch (error: any) {
      const detail = String(error?.message || error || "");
      try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
      if (/string length exceeds limit|value too large|too large for.*string/i.test(detail)) {
        // A bridge can reject an individual staged string on some Android
        // versions. Retry with much smaller pieces; do not fall back to a giant
        // in-memory byte array for a photo-heavy backup.
        try {
          await writeBackupTextInChunks(stagedFileUri, backupText, 16 * 1024);
          const retryInfo = await FileSystem.getInfoAsync(stagedFileUri);
          if (!retryInfo.exists || typeof retryInfo.size !== "number" || retryInfo.size <= 0) {
            throw new Error("The smaller-chunk backup file is missing or empty.");
          }
          totalBytes = retryInfo.size;
        } catch (retryError: any) {
          try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
          if (backupText.length > 8 * 1024 * 1024) {
            throw new Error(
              "Could not stage this large backup safely (" + String(retryError?.message || retryError) +
              "). The app did not allocate a second full-size upload buffer. Your local records are unchanged; free some phone storage and retry."
            );
          }
          // Small backups may still use the proven JS fallback, where its memory
          // cost is bounded. Large backups must not take this path.
          stagedFileUri = null;
          useNativeBackground = false;
          bytes = new TextEncoder().encode(backupText);
          totalBytes = bytes.length;
          onProgress?.("Using resumable upload for this small backup…");
        }
      } else if (backupText.length > 8 * 1024 * 1024) {
        throw new Error(
          "Could not prepare the large Drive backup file: " + detail +
          ". The app avoided a memory-heavy fallback. Your local records are unchanged; free phone storage and retry."
        );
      } else {
        throw new Error("Could not prepare the backup for background upload: " + detail);
      }
    }
  } else {
    bytes = new TextEncoder().encode(backupText);
    totalBytes = bytes.length;
  }

  const target = existingId
    ? DRIVE_UPLOAD + "/" + encodeURIComponent(existingId) + "?uploadType=resumable&fields=id,name,modifiedTime,size"
    : DRIVE_UPLOAD + "?uploadType=resumable&fields=id,name,modifiedTime,size";
  try {
    let initResponse: Response;
    try {
      initResponse = await fetchWithTimeout(target, {
        method: existingId ? "PATCH" : "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/json",
          "X-Upload-Content-Length": String(totalBytes),
        },
        body: JSON.stringify({ name: fileName, mimeType: "application/json", ...(extraMetadata || {}) }),
      }, 30000);
    } catch (error: any) {
      throw new Error("Could not start Google Drive upload session. " + (error?.message || "Check network access and retry."));
    }
    if (initResponse.status === 401) {
      token = await freshAccessToken(token, true);
      initResponse = await fetchWithTimeout(target, {
        method: existingId ? "PATCH" : "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/json",
          "X-Upload-Content-Length": String(totalBytes),
        },
        body: JSON.stringify({ name: fileName, mimeType: "application/json", ...(extraMetadata || {}) }),
      }, 30000);
    }
    if (!initResponse.ok) {
      let message = "Google Drive could not start upload (HTTP " + initResponse.status + ").";
      try { const result = await initResponse.json(); message = result?.error?.message || message; } catch {}
      throw new Error(message);
    }
    const sessionUrl = initResponse.headers.get("Location");
    if (!sessionUrl) throw new Error("Google Drive did not provide an upload session. Reconnect your Google account and retry.");

    if (useNativeBackground && stagedFileUri) {
      // The Android foreground service owns the file transfer. It continues
      // sending 512 KiB Drive chunks while the app is backgrounded or the
      // screen is locked, and reconciles progress with Drive after interruptions.
      try {
        const nativeResult = await uploadNativeBackground(sessionUrl, token, stagedFileUri, totalBytes, onProgress, 0, fileName);
        return await verifyUploadedFile(nativeResult, fileName, totalBytes, existingId);
      } catch (nativeError: any) {
        // Self-heal (Dr Rizwan): broken/stopped background service on one
        // phone must not fail Drive backup forever. Check Drive did not
        // already commit it, then send same backup in-app, fresh session.
        try {
          const confirmed = await verifyUploadedFile({}, fileName, totalBytes, existingId);
          if (confirmed?.id) return confirmed;
        } catch {}
        onProgress?.("Background upload stopped on this phone; sending backup in-app instead…");
        const fallbackBytes = new TextEncoder().encode(backupText);
        token = await freshAccessToken(token, true).catch(() => token);
        const retryInit = await fetchWithTimeout(target, {
          method: existingId ? "PATCH" : "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": "application/json",
            "X-Upload-Content-Length": String(fallbackBytes.length),
          },
          body: JSON.stringify({ name: fileName, mimeType: "application/json", ...(extraMetadata || {}) }),
        }, 30000);
        if (!retryInit.ok) {
          let message = "Google Drive could not start upload (HTTP " + retryInit.status + ").";
          try { const result = await retryInit.json(); message = result?.error?.message || message; } catch {}
          throw new Error(message + " Connected Google: " + (getConnectedGoogleAccount() || "unknown") + ".");
        }
        const retrySession = retryInit.headers.get("Location");
        if (!retrySession) throw nativeError;
        const uploaded = await uploadResumable(retrySession, token, fallbackBytes, onProgress);
        return await verifyUploadedFile(uploaded, fileName, fallbackBytes.length, existingId);
      }
    }

    try {
      const uploaded = await uploadResumable(sessionUrl, token, bytes as Uint8Array, onProgress);
      return await verifyUploadedFile(uploaded, fileName, totalBytes, existingId);
    } catch (error: any) {
      const originalMessage = String(error?.message || "Google Drive resumable upload failed.");
      if (originalMessage.includes("stopped after 5 minutes")) throw error;
      if ((bytes as Uint8Array).length > 8 * 1024 * 1024) {
        throw new Error(
          "Google Drive resumable upload failed: " + originalMessage +
          " The backup is too large for the safe fallback, so no second full-file copy was attempted. Your data is still on this phone. Check Drive permission/network and retry."
        );
      }
      const boundary = "ortho_logbook_drive_" + Date.now().toString(36);
      const metadata = JSON.stringify({ name: fileName, mimeType: "application/json", ...(extraMetadata || {}) });
      const body = "--" + boundary + "\r\n" +
        "Content-Type: application/json; charset=UTF-8\r\n" +
        "\r\n" + metadata + "\r\n" +
        "--" + boundary + "\r\n" +
        "Content-Type: application/json; charset=UTF-8\r\n" +
        "\r\n" + backupText + "\r\n" +
        "--" + boundary + "--\r\n";
      const retryTarget = existingId
        ? DRIVE_UPLOAD + "/" + encodeURIComponent(existingId) + "?uploadType=multipart&fields=id,name,modifiedTime,size"
        : DRIVE_UPLOAD + "?uploadType=multipart&fields=id,name,modifiedTime,size";
      try {
        const retry = await fetchWithTimeout(retryTarget, {
          method: existingId ? "PATCH" : "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary },
          body,
        }, 45000);
        if (retry.ok) return await verifyUploadedFile(await retry.json(), fileName, totalBytes, existingId);
        let message = "Google Drive multipart fallback failed (HTTP " + retry.status + ").";
        try { const data = await retry.json(); message = data?.error?.message || message; } catch {}
        throw new Error(message);
      } catch (retryError: any) {
        const retryMessage = String(retryError?.message || "Network request failed");
        throw new Error("Resumable upload failed: " + originalMessage + " Alternate multipart upload failed: " + retryMessage + ". Local records are unchanged; retry when Google Drive connectivity is available.");
      }
    }
  } finally {
    if (stagedFileUri) {
      // The service has finished (successfully or with an error) before this
      // promise settles; remove only its temporary export, never the database.
      try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
    }
  }
}

async function backupContentHash(backupText: string, onProgress?: (stage: string) => void) {
  // Hash the existing string in place rather than creating a second 50+ MiB
  // string with replace(). Ignore only the generated createdAt value so a
  // backup with unchanged records can still be recognized on later runs.
  const timestampMatch = /("createdAt"\s*:\s*")[^"]*(")/.exec(backupText);
  const ignoreStart = timestampMatch ? timestampMatch.index + timestampMatch[1].length : -1;
  const ignoreEnd = timestampMatch ? timestampMatch.index + timestampMatch[0].length - timestampMatch[2].length : -1;
  const ignoredTimestamp = "IGNORED_TIMESTAMP";
  let hash = 2166136261;
  const yieldEvery = 256 * 1024;
  for (let i = 0; i < backupText.length; i++) {
    if (i === ignoreStart) {
      for (let j = 0; j < ignoredTimestamp.length; j++) {
        hash ^= ignoredTimestamp.charCodeAt(j);
        hash = Math.imul(hash, 16777619);
      }
      i = ignoreEnd - 1;
      continue;
    }
    hash ^= backupText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    if (i > 0 && i % yieldEvery === 0) {
      onProgress?.("Checking backup contents… " + Math.min(99, Math.round((i / backupText.length) * 100)) + "%");
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  return `fnv1a-${(hash >>> 0).toString(16)}-${backupText.length}`;
}


function mergeFullBackupSnapshots(legacy: any, local: any): any {
  // Preserve every old master row when establishing the first six-month master,
  // while preferring newer records from this phone.
  const merged: any = { ...legacy, ...local };
  const tables = [
    "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
    "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
    "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements",
    "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords", "trash",
  ];
  for (const table of tables) {
    const oldRows = Array.isArray(legacy?.[table]) ? legacy[table] : [];
    const newRows = Array.isArray(local?.[table]) ? local[table] : [];
    if (table === "users") {
      // Account records are keyed by email as well as ID: a restored admin must
      // not be duplicated just because an older installation used another ID.
      // Keep legacy-only accounts, but let the current phone's credential hash,
      // role and permissions win for a matching email.
      const users = new Map<string, any>();
      const keyForUser = (row: any) => String(row?.email || row?.id || "").trim().toLowerCase();
      for (const row of oldRows) if (keyForUser(row)) users.set(keyForUser(row), row);
      for (const row of newRows) {
        const key = keyForUser(row);
        if (key) users.set(key, { ...users.get(key), ...row });
      }
      merged[table] = Array.from(users.values());
    } else {
      merged[table] = mergeRowsByRecency(oldRows, newRows, table);
    }
  }
  merged.photoAssets = { ...(legacy?.photoAssets || {}), ...(local?.photoAssets || {}) };
  const archives = new Map<string, any>();
  for (const item of [...(Array.isArray(legacy?.patientImageArchives) ? legacy.patientImageArchives : []),
    ...(Array.isArray(local?.patientImageArchives) ? local.patientImageArchives : [])]) {
    if (item?.patientId != null) archives.set(String(item.patientId), { ...archives.get(String(item.patientId)), ...item });
  }
  merged.patientImageArchives = Array.from(archives.values());
  merged.branding = { ...(legacy?.branding || {}), ...(local?.branding || {}) };
  merged.appSettings = { ...(legacy?.appSettings || {}), ...(local?.appSettings || {}) };
  merged.app = "Ortho Logbook";
  merged.version = Math.max(Number(legacy?.version || 0), Number(local?.version || 0), 8);
  merged.createdAt = new Date().toISOString();
  merged.filter = { type: "all" };
  delete merged.incremental; delete merged.changedTables; delete merged._rowDelta;
  delete merged.deletedIds; delete merged.fullTables; delete merged._baselineKey; delete merged._updateCount;
  // A legacy master (pre-PR #23) can carry patient photo bytes in Trash,
  // history snapshots and patient rows. Merge must never copy those bytes
  // into a new master: strip them first, then prune the photo-asset map so
  // assets referenced only by stripped fields are dropped. Bill images and
  // the branding logo are untouched by the stripper and survive the prune.
  stripPatientPhotosDeep(merged);
  pruneBackupPhotoAssets(merged);
  return merged;
}

function mergeRowPreservingStockAttachments(table: string, previous: any, incoming: any): any {
  if (table !== "stockReceipts" || !previous || !incoming) return incoming;
  const merged = { ...previous, ...incoming };
  if (!Object.prototype.hasOwnProperty.call(incoming, "bill_image")) merged.bill_image = previous.bill_image;
  if (!Object.prototype.hasOwnProperty.call(incoming, "attachments_json")) merged.attachments_json = previous.attachments_json;
  return merged;
}

function syncRowIdentity(table: string, row: any): string {
  if (table === "yearlyRequirements") return String(row?.year ?? "") + "|" + String(row?.inventory_id ?? "");
  if (table === "intelligenceSettings") return String(row?.module_id ?? "");
  if (row?.id != null) return String(row.id);
  return JSON.stringify(row);
}
function syncRowKey(table: string, row: any): string {
  if (table === "yearlyRequirements") return "yearly:" + syncRowIdentity(table, row);
  if (table === "intelligenceSettings") return "module:" + syncRowIdentity(table, row);

  // SQLite primary keys are the stable identity for persisted rows. Inventory
  // receipt fields (bill image/date/category/size) can be edited; using those
  // mutable fields as the key caused one edited item to remain as an old row
  // while a second row was appended during shared-sync composition.
  if (row?.id != null) return "id:" + String(row.id);

  if (table !== "inventory") return "row:" + JSON.stringify(row);
  const bill = String(row?.bill_image || "").trim();
  const date = String(row?.added_date || "").trim();
  if (bill && date) return "inventory-receipt:" + [
    row?.name, row?.category, row?.size, date, bill,
  ].map((v) => String(v || "").trim().toLowerCase()).join("|");
  return "inventory-row:" + [
    row?.name, row?.category, row?.size, row?.added_date, row?.batch_id,
  ].map((v) => String(v || "").trim().toLowerCase()).join("|");
}
function syncDeletedRowKey(table: string, id: unknown): string {
  if (table === "yearlyRequirements") return "yearly:" + String(id);
  if (table === "intelligenceSettings") return "module:" + String(id);
  return "id:" + String(id);
}

function mergeRowsByRecency(currentRows: any[], incomingRows: any[], table: string): any[] {
  const rows = new Map<string, any>();
  const keyFor = (row: any) => syncRowKey(table, row);
  for (const row of currentRows || []) rows.set(keyFor(row), row);
  for (const row of incomingRows || []) {
    const key = keyFor(row);
    const current = rows.get(key);
    if (!current) {
      rows.set(key, row);
      continue;
    }
    const currentTime = Date.parse(String(current.updated_at || current.created_at || current.deleted_at || current.date || ""));
    const incomingTime = Date.parse(String(row.updated_at || row.created_at || row.deleted_at || row.date || ""));
    const currentHasTime = Number.isFinite(currentTime);
    const incomingHasTime = Number.isFinite(incomingTime);

    // A full-table snapshot must still be able to update rows whose schema has
    // no updated_at field (notably inventory), or whose created_at is unchanged
    // by an edit (received-stock rows). Previously equal/absent timestamps made
    // the old value win forever, hiding approved quantity and receipt changes.
    // Preserve a demonstrably newer current row; otherwise accept the incoming
    // approved snapshot, including equal timestamps where content may have changed.
    if (
      (currentHasTime && incomingHasTime && incomingTime >= currentTime) ||
      (incomingHasTime && !currentHasTime) ||
      (!incomingHasTime && !currentHasTime)
    ) {
      rows.set(key, row);
    }
  }
  return Array.from(rows.values());
}

function applyIncrementalToMaster(local: any, incoming: any, preserveCurrent = false) {
  if (incoming?.photoAssets && typeof incoming.photoAssets === "object") {
    local.photoAssets = { ...(local.photoAssets || {}), ...(incoming.photoAssets || {}) };
  }
  if (Array.isArray(incoming?.patientImageArchives)) {
    const archives = new Map<string, any>((Array.isArray(local.patientImageArchives) ? local.patientImageArchives : [])
      .filter((x:any) => x?.patientId).map((x:any) => [String(x.patientId), x]));
    for (const item of incoming.patientImageArchives) if (item?.patientId) {
      archives.set(String(item.patientId), { ...archives.get(String(item.patientId)), ...item });
    }
    local.patientImageArchives = Array.from(archives.values());
  }
  const tables = [
    "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
    "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
    "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements",
    "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords", "trash",
  ];
  const changed = new Set<string>(Array.isArray(incoming.changedTables) ? incoming.changedTables : []);
  const full = new Set<string>(Array.isArray(incoming.fullTables) ? incoming.fullTables : []);
  for (const table of tables) {
    if (!changed.has(table) || !Array.isArray(incoming[table])) continue;
    if (incoming._rowDelta !== true || full.has(table)) {
      // When a journal began with a full-table baseline, merge by recency to
      // protect newer records from other devices, then apply explicit tombstones
      // accumulated by later edits. Re-added rows have their tombstones removed
      // by mergeIncrementalPayloads, so this cannot erase a later recreation.
      let mergedRows = mergeRowsByRecency(local[table] || [], incoming[table], table);
      const deletedIds = new Set<string>(Array.isArray(incoming.deletedIds?.[table]) ? incoming.deletedIds[table].map(String) : []);
      if (deletedIds.size) mergedRows = mergedRows.filter((row: any) => !deletedIds.has(syncRowIdentity(table, row)));
      local[table] = mergedRows;
      continue;
    }
    const rows = new Map<string, any>();
    const keyForRow = (row: any) => syncRowKey(table, row);
    for (const row of Array.isArray(local[table]) ? local[table] : []) rows.set(keyForRow(row), row);
    if (!preserveCurrent) {
      for (const id of Array.isArray(incoming.deletedIds?.[table]) ? incoming.deletedIds[table] : []) {
        if (table === "inventory") {
          for (const [key, row] of rows.entries()) if (String(row?.id ?? "") === String(id)) rows.delete(key);
        } else rows.delete(syncDeletedRowKey(table, id));
      }
    }
    for (const row of incoming[table]) {
      const key = keyForRow(row);
      const old = rows.get(key);
      if (preserveCurrent && old) {
        const oldTime = Date.parse(String(old.updated_at || old.created_at || old.deleted_at || old.date || ""));
        const newTime = Date.parse(String(row.updated_at || row.created_at || row.deleted_at || row.date || ""));
        if (Number.isFinite(newTime) && (!Number.isFinite(oldTime) || newTime > oldTime)) {
          if (table === "patients" &&
              !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
              !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
            rows.set(key, { ...old, ...row });
          } else if (table === "stockReceipts" &&
              (!Object.prototype.hasOwnProperty.call(row, "bill_image") ||
               !Object.prototype.hasOwnProperty.call(row, "attachments_json"))) {
            rows.set(key, mergeRowPreservingStockAttachments(table, old, row));
          } else {
            rows.set(key, row);
          }
        }
        continue;
      }
      if (table === "patients" && old &&
          !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
          !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
        rows.set(key, { ...old, ...row });
      } else if (table === "stockReceipts" && old &&
          (!Object.prototype.hasOwnProperty.call(row, "bill_image") ||
           !Object.prototype.hasOwnProperty.call(row, "attachments_json"))) {
        rows.set(key, mergeRowPreservingStockAttachments(table, old, row));
      } else {
        rows.set(key, row);
      }
    }
    local[table] = Array.from(rows.values());
  }
  if (Object.prototype.hasOwnProperty.call(incoming, "branding")) local.branding = incoming.branding;
  if (Object.prototype.hasOwnProperty.call(incoming, "appSettings")) local.appSettings = incoming.appSettings;

  if (Array.isArray(incoming?.patients) && Array.isArray(local.patientImageArchives)) {
    const changedPatients = new Map<string, any>(incoming.patients
      .filter((patient: any) => patient?.id != null)
      .map((patient: any) => [String(patient.id), patient]));
    local.patientImageArchives = local.patientImageArchives.filter((archive: any) => {
      const patient = changedPatients.get(String(archive?.patientId || ""));
      if (!patient) return true;
      const archiveRevision = String(archive?.patientUpdatedAt || "");
      const patientRevision = String(patient?.updated_at || "");
      return !archiveRevision || !patientRevision || archiveRevision === patientRevision;
    });
  }
  // A patient deletion tombstone must remove its separate-PDF manifest entry
  // as well as its patient row. Otherwise a stale PDF reference can survive
  // journal composition and make restore report an invalid/missing PDF.
  if (Array.isArray(local.patientImageArchives)) {
    const activePatientIds = new Set<string>(
      (Array.isArray(local.patients) ? local.patients : [])
        .filter((patient: any) => patient?.id != null)
        .map((patient: any) => String(patient.id)),
    );
    local.patientImageArchives = local.patientImageArchives.filter(
      (archive: any) => archive?.patientId != null && activePatientIds.has(String(archive.patientId)),
    );
  }
  // Patient pictures live only in the per-patient PDFs, never in a backup
  // file. A master or journal from the pictures-in-backup builds can still
  // carry photo bytes; drop them from the composed snapshot here so they
  // can never ride into a new journal or master. The PDF archive metadata
  // (photo_archive_*) is kept, and bill images and the branding logo are
  // untouched by the stripper.
  stripPatientPhotosDeep(local);
  pruneBackupPhotoAssets(local);
}

async function cleanupLegacyNonMonthlyBackups(_keepFileId: string): Promise<string[]> {
  // Keep legacy backups and journals as recovery sources. The rolling master replaces
  // ongoing monthly duplication, but migration never deletes older patient records.
  return [];
}
type DriveBackupOptions = { skipIfUnchanged?: boolean; onProgress?: (stage: string) => void; preferDriveOnMigration?: boolean; backupTextOverride?: string; backupDataOverride?: any; localChanges?: any };

const REQUIRED_MASTER_TABLES = [
  "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
  "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
  "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements",
    "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords", "trash",
] as const;

function hasCompleteMasterSnapshot(value: any): boolean {
  return !!value &&
    value.app === "Ortho Logbook" &&
    REQUIRED_MASTER_TABLES.every((table) => Array.isArray(value[table])) &&
    Array.isArray(value.patientImageArchives) &&
    !!value.photoAssets && typeof value.photoAssets === "object" &&
    !!value.appSettings && typeof value.appSettings === "object" &&
    Object.prototype.hasOwnProperty.call(value, "branding");
}

async function mergeLegacyIntoFirstMaster(localSnapshot: any, onProgress?: (stage: string) => void): Promise<any> {
  const targetName = driveBackupName({ type: "all" });
  let legacyFile = await findBackupByName("Ortho Logbook Backup - All Time.orbackup");
  if (!legacyFile) legacyFile = await findBackupByName(BACKUP_NAME);
  if (!legacyFile) {
    const candidates = await findLatestBackupCandidates();
    legacyFile = candidates
      .filter((item: any) => isSixMonthMasterName(String(item.name || "")) &&
        String(item.name || "") !== targetName)
      .sort((a: any, b: any) => Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || "")))[0] || null;
  }
  if (!legacyFile) {
    const candidates = await findLatestBackupCandidates();
    legacyFile = candidates
      .filter((item: any) => /^Ortho Logbook Backup - Month \d{4}-\d{2}\.orbackup$/.test(String(item.name || "")))
      .sort((a: any, b: any) => Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || "")))[0] || null;
  }
  if (!legacyFile?.id || String(legacyFile.name || "") === targetName) return localSnapshot;
  try {
    const legacy = await downloadDriveJsonValidated(String(legacyFile.id), onProgress);
    if (legacy?.app === "Ortho Logbook" && Array.isArray(legacy.patients) && Array.isArray(legacy.inventory)) {
      onProgress?.("Merging older Drive records and user accounts into the new master; keeping the old backup.");
      return mergeFullBackupSnapshots(legacy, localSnapshot);
    }
    onProgress?.("The older Drive file was not a compatible full snapshot; keeping it unchanged.");
  } catch (error: any) {
    onProgress?.("Could not read the older Drive backup for migration: " + String(error?.message || error) + ". The old file was kept.");
  }
  return localSnapshot;
}

async function backupToGoogleDriveUnlocked(
  _password?: string,
  filter: BackupFilter = { type: "all" },
  options: DriveBackupOptions = {},
) {
  options.onProgress?.("Preparing backup data…");
  const isMasterBackup = filter.type === "all";
  if (isMasterBackup) {
    await archiveEligiblePatientImages(options.onProgress);
    // Verify/upload only new or changed patient PDFs. A full remote audit of
    // every existing patient PDF on each master save was blocking the UI (e.g. 9/117).
    // Existing verified Drive copies are retained; incremental sync checks changed IDs.
    await uploadPatientImageArchivesToDrive(options.onProgress);
  }
  const migrationMarker = String((await storage.secureGet(MASTER_MIGRATION_KEY, "")) || "");
  const canStream = isMasterBackup && Platform.OS === "android" &&
    !!NativeModules.DriveBackgroundUpload?.writeTextChunk &&
    !!NativeModules.DriveBackgroundUpload?.startUpload &&
    !!NativeModules.DriveBackgroundUpload?.getStatus &&
    !options.backupTextOverride;

  let backupText: string | null = null;
  let stagedFileUri: string | null = null;
  let stagedFileSize = 0;
  let stagedContentHash = "";
  let migrationComplete = true;
  let cleanupSafe = true;
  let migrationAttempted = false;
  let seededCacheForLocalSnapshot = false;

  if (canStream) {
    options.onProgress?.("Preparing large backup in small pieces…");
    let backupData: any = options.backupDataOverride || await exportUnencryptedBackupData(filter, options.onProgress);
    if (!options.backupDataOverride) {
      // Cache only metadata/media signatures; do not stringify the full photo payload.
      await prepareIncrementalSnapshotCacheFromBackupData("", backupData);
      seededCacheForLocalSnapshot = true;
    }
    if (migrationMarker !== "1") {
      migrationAttempted = true;
      migrationComplete = true;
      cleanupSafe = true;
      if (!hasCompleteMasterSnapshot(backupData)) {
        throw new Error("The first full backup is missing one or more required tables, settings, or patient PDF references; no Drive master was changed.");
      }
      backupData = await mergeLegacyIntoFirstMaster(backupData, options.onProgress);
      backupData.version = Math.max(Number(backupData.version || 0), 8);
      backupData.createdAt = new Date().toISOString();
      backupData.filter = { type: "all" };
      delete backupData.incremental;
      delete backupData.changedTables;
      delete backupData._rowDelta;
      delete backupData.deletedIds;
      delete backupData.fullTables;
      pruneBackupPhotoAssets(backupData);
    }
    pruneBackupPhotoAssets(backupData);
    if (!FileSystem.cacheDirectory) throw new Error("Device cache storage is unavailable for the Drive backup.");
    stagedFileUri = FileSystem.cacheDirectory + "ortho-drive-stream-" + Date.now() + ".json";
    try {
      stagedContentHash = await writeBackupObjectToFile(stagedFileUri, backupData, options.onProgress);
      const info = await FileSystem.getInfoAsync(stagedFileUri);
      if (!info.exists || typeof info.size !== "number" || info.size <= 0) {
        throw new Error("The streamed backup file is missing or empty. Local data remains unchanged.");
      }
      stagedFileSize = info.size;
    } catch (error: any) {
      try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
      stagedFileUri = null;
      throw new Error("Could not prepare the large backup in safe chunks: " + String(error?.message || error) + ". Local data remains on this phone; retry after installing the latest APK.");
    }
  } else {
    backupText = options.backupTextOverride || (options.backupDataOverride
      ? JSON.stringify(options.backupDataOverride)
      : await exportUnencryptedBackup(filter, options.onProgress));
    if (isMasterBackup && migrationMarker !== "1") {
      // The first master must contain local data and legacy Drive data, including
      // account records. Keep all older backup files as recovery copies.
      migrationAttempted = true;
      migrationComplete = true;
      cleanupSafe = true;
      let initialMaster = parseDownloadedBackup(backupText);
      if (!hasCompleteMasterSnapshot(initialMaster)) {
        throw new Error("The first full local backup is incomplete (one or more required tables, settings, or patient PDF references are missing); existing Drive files were not changed.");
      }
      initialMaster = await mergeLegacyIntoFirstMaster(initialMaster, options.onProgress);
      initialMaster.version = Math.max(Number(initialMaster.version || 0), 8);
      initialMaster.createdAt = new Date().toISOString();
      initialMaster.filter = { type: "all" };
      delete initialMaster.incremental;
      delete initialMaster.changedTables;
      delete initialMaster._rowDelta;
      delete initialMaster.deletedIds;
      delete initialMaster.fullTables;
      pruneBackupPhotoAssets(initialMaster);
      backupText = JSON.stringify(initialMaster);
    }
  }

  options.onProgress?.("Checking whether backup changed…");
  const contentHash = stagedFileUri
    ? stagedContentHash
    : await backupContentHash(backupText as string, options.onProgress);
  const fileName = driveBackupName(filter);
  options.onProgress?.("Finding the master Drive backup…");
  let existing = await findBackupByName(fileName);
  // Do not overwrite the legacy all-time master when a new six-month period
  // begins; each half-year must retain its own master snapshot.
  const previousHash = await storage.getItem(LAST_DRIVE_CONTENT_HASH_KEY + ":" + fileName, "");
  const previousSuccess = await getLastDriveBackupStatus();
  if (existing?.id && previousSuccess && options.skipIfUnchanged && previousHash === contentHash &&
      (!isMasterBackup || (!migrationAttempted && migrationMarker === "1"))) {
    if (stagedFileUri) {
      try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
    }
    return { skipped: true, completedAt: previousSuccess, accountEmail: getConnectedGoogleAccount(), name: fileName };
  }

  options.onProgress?.("Uploading backup to Google Drive…");
  let result: any;
  try {
    result = stagedFileUri
      ? await uploadStagedJsonFile(stagedFileUri, stagedFileSize, existing?.id, options.onProgress, fileName)
      : await uploadContent(backupText as string, existing?.id, options.onProgress, fileName);
  } finally {
    if (stagedFileUri) {
      try { await FileSystem.deleteAsync(stagedFileUri, { idempotent: true }); } catch {}
    }
  }
  if (!result?.id) {
    throw new Error("Google Drive did not return a file ID. The backup is not marked successful; local records remain unchanged.");
  }
  const cleanupFailures: string[] = [];
  const backupFolder = await getOrCreateBackupFolder();
  await ensureDriveFileInFolder(String(result.id), String(backupFolder.id));
  if (isMasterBackup) {
    if (stagedFileUri) {
      await verifyStreamedDriveFile(String(result.id), fileName, stagedFileSize);
    } else {
      const verifiedMaster = await downloadDriveJsonValidated(String(result.id));
      if (!hasCompleteMasterSnapshot(verifiedMaster)) {
        throw new Error("The master backup did not contain all required tables and settings after upload. Older Drive backups were kept; retry backup.");
      }
    }
    await storage.secureSet(MASTER_MIGRATION_KEY, "1");
    await storage.secureSet(MASTER_LOCAL_SNAPSHOT_VERSION_KEY, "1");
  }
  // Record success only after Drive has confirmed the uploaded file and, for a
  // master backup, its required content/metadata. A failed verification must
  // remain retryable and must never advance the last-successful timestamp/hash.
  const completedAt = new Date().toISOString();
  await markBackupTaken();
  await storage.secureSet(LAST_DRIVE_BACKUP_KEY, completedAt);
  await storage.setItem(LAST_DRIVE_CONTENT_HASH_KEY + ":" + fileName, contentHash);
  // Legacy backup files are retained as recovery copies; no history-wide cleanup.
  if (isMasterBackup && seededCacheForLocalSnapshot && result?.id) {
    await commitIncrementalSnapshotCache(String(result.id) + ":" + String(result.modifiedTime || ""));
  }
  if (isMasterBackup) {
    // Monthly restore selection is a filter over the six-month master. Do not
    // create independent monthly Drive backup files.
    await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, monthKeyFromDate(new Date()));
  }
  // A verified full monthly snapshot supersedes that month's journal. Removing
  // the old journal prevents deletions/edits from being applied twice on restore.
  if (isMasterBackup && result?.id && (!migrationAttempted || (migrationComplete && cleanupSafe))) {
    const monthJournal = await findBackupByName("Ortho Logbook Backup Changes.orbackup");
    if (monthJournal?.id) {
      try { await driveRequest(DRIVE_API + "/" + encodeURIComponent(String(monthJournal.id)) + "?supportsAllDrives=true", { method: "DELETE" }); }
      catch (error) { console.warn("[drive-backup] monthly journal cleanup deferred", error); }
    }
  }
  // Do not launch a second large upload after a full snapshot; it previously
  // restarted the progress bar near 100% while archiving another huge file.
  return {
    ...result, skipped: false, completedAt, name: fileName, accountEmail: getConnectedGoogleAccount(),
    cleanupFailures, migrationPending: isMasterBackup && (!migrationComplete || !cleanupSafe || cleanupFailures.length > 0),
  };
}

export function backupToGoogleDrive(
  password?: string,
  filter: BackupFilter = { type: "all" },
  options: DriveBackupOptions = {},
): Promise<any> {
  // Drive stores one rolling all-time master; period filters are for restore/export, not separate Drive snapshots.
  return queueDriveOperation(() => backupToGoogleDriveUnlocked(password, { type: "all" }, options), options.onProgress);
}

async function listIncrementalFiles() {
  const q = encodeURIComponent("name contains 'Ortho Logbook' and trashed = false");
  const files: any[] = [];
  let pageToken = "";
  do {
    const tokenParam = pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "";
    const response = await driveRequest(`${DRIVE_API}?q=${q}&spaces=drive&pageSize=100&orderBy=modifiedTime%20asc&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=files(id,name,modifiedTime,size,mimeType),nextPageToken${tokenParam}`);
    const data = await response.json();
    if (Array.isArray(data.files)) files.push(...data.files);
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken);
  return files.filter((file: any) =>
    /Ortho Logbook Incremental/i.test(String(file.name || "")) ||
    /^Ortho Logbook Backup Changes\.orbackup$/i.test(String(file.name || "")) ||
    /^Ortho Logbook Backup - Month \d{4}-\d{2} Changes\.orbackup$/i.test(String(file.name || ""))
  );
}


async function downloadDriveJson(fileId: string, onProgress?: (message: string) => void): Promise<string> {
  const url = DRIVE_API + "/" + encodeURIComponent(fileId) + "?alt=media";
  const token = await accessToken();
  const background = NativeModules.DriveBackgroundUpload;
  if (Platform.OS === "android" && typeof background?.startDownload === "function" && typeof background?.getStatus === "function" && FileSystem.cacheDirectory) {
    // The cache file name is keyed by the Drive file's exact revision
    // (size + modifiedTime), NOT by the current time alone. The native
    // service resumes from whatever bytes are already in the target file,
    // and a fresh name on every attempt meant a 13 MB master download on
    // slow mobile data restarted from byte zero after every failure or
    // 12-minute cap — and could never finish ("always uploading").
    // With a revision-keyed name, a retry of the SAME file resumes from
    // the partial bytes already received. A replaced file has a new
    // modifiedTime, so it still gets a fresh file — the PR #21 stale-content
    // bug (new tail appended to old content) cannot come back. If the
    // metadata read fails, fall back to the fresh name.
    let cacheRevision = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    try {
      const metaResponse = await driveRequest(DRIVE_API + "/" + encodeURIComponent(fileId) + "?fields=size,modifiedTime");
      const meta = await metaResponse.json();
      if (meta?.size && meta?.modifiedTime) {
        cacheRevision = String(meta.size) + "-" + String(meta.modifiedTime).replace(/[^a-zA-Z0-9]/g, "");
      }
    } catch {}
    const targetUri = FileSystem.cacheDirectory + "ortho-drive-restore-" + fileId.replace(/[^a-zA-Z0-9_-]/g, "_") + "-" + cacheRevision + ".json";
    // Keep any partial file from a previous interrupted attempt. The native
    // service validates the server's Content-Range before appending, and starts
    // from byte zero if Drive does not support range resume.
    const taskId = await background.startDownload(url, token, targetUri);
    let lastPercent = -1;
    let lastLoaded = -1;
    let lastTotal = -1;
    let lastStatus = "";
    let lastRetryCount = -1;
    let lastError = "";
    let lastProgressAt = Date.now();
    const downloadStartedAt = Date.now();
    while (true) {
      const status = await background.getStatus(taskId);
      const loaded = Math.max(0, Number(status?.downloadedBytes ?? status?.bytesDownloaded ?? status?.bytesWritten ?? status?.receivedBytes ?? status?.bytesReceived ?? status?.uploadedBytes ?? 0));
      const retryCount = Number(status?.retryCount ?? 0);
      const retryError = String(status?.lastError || "");
      const total = Math.max(0, Number(status?.totalBytes ?? status?.contentLength ?? status?.total ?? 0));
      const rawPercent = Number(status?.progress);
      const percent = Math.max(0, Math.min(100, Number.isFinite(rawPercent) && rawPercent > 0
        ? rawPercent : total > 0 ? Math.floor((loaded / total) * 100) : 0));
      const currentStatus = String(status?.status || "");
      // Native download progress often advances bytes while integer percent
      // remains 0 (or is not supplied). Update the app whenever bytes/status
      // change, not only when the percent changes.
      if (percent !== lastPercent || loaded !== lastLoaded || total !== lastTotal ||
          currentStatus !== lastStatus || retryCount !== lastRetryCount || retryError !== lastError) {
        lastPercent = percent;
        lastLoaded = loaded;
        lastTotal = total;
        lastStatus = currentStatus;
        lastRetryCount = retryCount;
        lastError = retryError;
        if (loaded > 0 || currentStatus === "completed" || currentStatus === "retrying") lastProgressAt = Date.now();
        const retryLabel = currentStatus === "retrying"
          ? " · retry " + retryCount + "/6" + (retryError ? ": " + retryError : "")
          : (currentStatus ? " · " + currentStatus : "");
        onProgress?.(total > 0
          ? "Downloading master backup: " + percent + "% (" + (loaded / 1048576).toFixed(1) + " / " + (total / 1048576).toFixed(1) + " MB)" + retryLabel
          : "Downloading master backup: " + (loaded / 1048576).toFixed(1) + " MB received" + retryLabel);
      } else if (Date.now() - lastProgressAt > 10 * 60 * 1000) {
        // Do NOT reset lastProgressAt here. The old code did, which made the
        // "download made no progress for 10 minutes" error below unreachable:
        // the reset ran in the same iteration, just before the check, so the
        // loop could stall forever and only the 12-minute wall-clock cap
        // ever fired — after which runBackup re-queued and restarted the
        // same 13 MB download from zero, forever ("always uploading").
        // With the reset removed, this branch only reports the stall; the
        // check below throws in the same iteration. A download that is
        // genuinely progressing in the native service updates `loaded` on
        // the next poll, takes the change branch above, and never reaches
        // this throw — including after the app was backgrounded, because
        // the first poll after foreground return sees the new byte count.
        onProgress?.("Background download is still running; waiting for the native service to resume the connection…");
      }
      if (status?.status === "completed") {
        onProgress?.("Backup file downloaded. Validating contents…");
        const info = await FileSystem.getInfoAsync(targetUri);
        if (!info.exists || Number(info.size || 0) <= 0) throw new Error("Background download completed without a readable backup file.");
        // Read through a native buffered reader in bounded chunks. This avoids
        // Expo allocating a second full-size Java String for large backups.
        // JSON parsing still occurs after the downloaded text has been collected.
        if (typeof background.openTextReader === "function" && typeof background.readTextChunk === "function") {
          const readerId = await background.openTextReader(targetUri);
          const chunks: string[] = [];
          try {
            while (true) {
              // Smaller bridge chunks reduce peak native/JS allocations on
              // Android while reading large master backups.
              const chunk = await background.readTextChunk(readerId, 65536);
              if (chunk?.text) {
                chunks.push(String(chunk.text));
                if (chunks.length % 32 === 0) {
                  onProgress?.("Reading downloaded backup safely… " + chunks.length + " chunks processed");
                  await new Promise<void>((resolve) => setTimeout(resolve, 0));
                }
              }
              if (chunk?.done) break;
            }
            const text = chunks.join("");
            try { await FileSystem.deleteAsync(targetUri, { idempotent: true }); } catch {}
            return text;
          } finally {
            try { await background.closeTextReader?.(readerId); } catch {}
          }
        }
        const text = await FileSystem.readAsStringAsync(targetUri);
        try { await FileSystem.deleteAsync(targetUri, { idempotent: true }); } catch {}
        return text;
      }
      if (status?.status === "error") {
        throw new Error(String(status?.error || status?.lastError || "Background Google Drive download failed."));
      }
      // The native service can be killed/recreated by Android without updating
      // its task record. Never leave restore polling an "unknown/running" task
      // forever: fail visibly and let the shared-sync poll retry from cached bytes.
      const now = Date.now();
      if (currentStatus === "unknown" && now - downloadStartedAt > 30000) {
        throw new Error("Android did not start the Google Drive download service. Reopen the app and retry; your local records were not changed.");
      }
      if (now - lastProgressAt > 600000) {
        throw new Error("Google Drive download made no progress for 10 minutes" +
          (retryError ? ": " + retryError : ". Check the connection and retry.") +
          " Any partial download is retained; your local records were not changed.");
      }
      if (now - downloadStartedAt > 12 * 60 * 1000) {
        throw new Error("Google Drive master download exceeded 12 minutes. Retry on a stable connection; your local records were not changed.");
      }
      await new Promise<void>(resolve => setTimeout(resolve, 700));
    }
  }
  return await new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.timeout = 10 * 60 * 1000;
    xhr.onprogress = (event) => {
      const loaded = Number(event.loaded || 0);
      const total = Number(event.total || 0);
      if (total > 0) {
        const percent = Math.min(99, Math.floor((loaded / total) * 100));
        onProgress?.("Downloading backup file: " + percent + "% (" + (loaded / 1048576).toFixed(1) + " / " + (total / 1048576).toFixed(1) + " MB)");
      } else onProgress?.("Downloading backup file: " + (loaded / 1048576).toFixed(1) + " MB received");
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.("Backup file downloaded. Validating contents…");
        resolve(xhr.responseText || "");
        return;
      }
      let message = "Google Drive backup download failed (HTTP " + xhr.status + ").";
      try { const data = JSON.parse(xhr.responseText || "{}"); message = data?.error?.message || message; } catch {}
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error("Google Drive backup download failed. Check your internet connection and Google Drive access."));
    xhr.ontimeout = () => reject(new Error("Google Drive backup download timed out. You can retry without changing local records."));
    xhr.onabort = () => reject(new Error("Google Drive backup download was cancelled."));
    xhr.send();
  });
}

// Drive media can contain a BOM/XSSI prefix or a JSON string wrapping the
// actual document (some older upload paths produced this). Normalize those
// harmless wrappers before deciding that a backup is unreadable.
function parseDownloadedBackup(raw: string): any {
  let text = String(raw || "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("Google Drive returned an empty backup file.");
  text = text.replace(/^\)\]}'[,]?\s*/, "");
  // Accept legacy Markdown-fenced exports and base64 data-URI wrappers.
  text = text.replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}\s*$/, "").trim();
  const dataUri = /^data:application\/(?:json|octet-stream);base64,([\s\S]+)$/i.exec(text);
  if (dataUri) text = decodeBackupBase64(dataUri[1]);
  let parsed: any;
  try { parsed = JSON.parse(text); } catch (firstError: any) {
    // Some Drive uploads contain a valid backup object wrapped in malformed
    // outer quotes or extra text. Recover only a complete, balanced JSON object;
    // string contents and escaped quotes are respected so braces in patient data
    // cannot terminate the candidate early. The normal backup-shape validator
    // below still rejects Drive error payloads and unrelated JSON objects.
    if (parsed === undefined) {
      const start = text.indexOf("{");
      if (start >= 0) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < text.length; i++) {
          const ch = text[i];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            continue;
          }
          if (ch === '"') inString = true;
          else if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              try {
                const candidate = JSON.parse(text.slice(start, i + 1));
                if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsed = candidate;
              } catch {}
              break;
            }
          }
        }
      }
    }
    // A legacy upload path occasionally wrote a JSON object surrounded by
    // literal quotes without escaping the inner quotes (for example: "{\"app\":...}").
    // It is invalid as-is but safe to recover when removing exactly one outer
    // quote pair produces a complete valid JSON object/array.
    if (text.length > 2 && text.startsWith('"') && text.endsWith('"') &&
        (text[1] === "{" || text[1] === "[" ) &&
        (text[text.length - 2] === "}" || text[text.length - 2] === "]")) {
      try {
        const unwrapped = text.slice(1, -1);
        const recovered = JSON.parse(unwrapped);
        if (recovered && typeof recovered === "object" && !Array.isArray(recovered)) parsed = recovered;
      } catch {}
    }
    if (parsed === undefined && /^[A-Za-z0-9+/=\r\n]+$/.test(text) && text.length > 16) {
      try { parsed = JSON.parse(decodeBackupBase64(text)); } catch {
        throw new Error("Google Drive file is not valid backup JSON (plain and base64 formats both failed).");
      }
    } else if (parsed === undefined) {
      throw new Error("Google Drive file is not valid backup JSON: " + String(firstError?.message || firstError));
    }
  }
  // Some older upload paths accidentally JSON-stringified the whole backup
  // more than once. Unwrap bounded layers until we reach the actual object;
  // a single unwrap caused valid double-wrapped backups to fail at validation.
  for (let wrapperDepth = 0; typeof parsed === "string" && wrapperDepth < 4; wrapperDepth++) {
    const inner = parsed.replace(/^\uFEFF/, "").trim();
    if (!inner) throw new Error("Google Drive backup contains an empty wrapped document.");
    try {
      parsed = JSON.parse(inner);
    } catch (error: any) {
      throw new Error("Google Drive backup contains a wrapped document that is not valid JSON: " + String(error?.message || error));
    }
  }
  if (typeof parsed === "string") {
    throw new Error("Google Drive backup has too many nested JSON string wrappers to validate safely.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Google Drive file does not contain a valid Ortho Logbook backup object.");
  }
  return parsed;
}
function decodeBackupBase64(value: string): string {
  try {
    const decoded = globalThis.atob(value.replace(/\s/g, ""));
    return decodeURIComponent(Array.from(decoded, ch => "%" + ch.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
  } catch { throw new Error("Google Drive backup base64 content could not be decoded."); }
}

async function downloadDriveJsonValidated(fileId: string, onProgress?: (message: string) => void): Promise<any> {
  // Do not restart a multi-hundred-MB download just because parsing/validation
  // failed after the bytes were already received. The old retry loop wrapped
  // both download and JSON parsing, so an invalid/too-large JSON parse at 99%
  // restarted the entire transfer up to three times and looked like progress
  // was resetting. Download once, then validate that same downloaded payload.
  const raw = await downloadDriveJson(fileId, onProgress);
  onProgress?.("Master backup downloaded. Checking file contents…");
  try {
    return parseDownloadedBackup(raw);
  } catch (error: any) {
    const detail = String(error?.message || error || "Unknown validation error");
    throw new Error("The master backup finished downloading, but validation failed: " + detail + " The downloaded file was kept on the phone; retrying will not silently restart the same download.");
  }
}

// If an incremental JSON document was truncated, recover complete table
// values that still parse. Full baselines are never reconstructed this way.
function extractCompleteJsonProperty(text: string, key: string): any {
  const quoted = '"' + key + '"';
  const keyIndex = text.indexOf(quoted);
  if (keyIndex < 0) return undefined;
  let start = keyIndex + quoted.length;
  while (/\s/.test(text[start] || "")) start++;
  if (text[start] !== ":") return undefined;
  start++;
  while (/\s/.test(text[start] || "")) start++;
  const first = text[start];
  if (first === "[" || first === "{") {
    const close = first === "[" ? "]" : "}";
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === first) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; }
        }
      }
    }
    // For a truncated array, keep only complete top-level elements before
    // the cut-off. This can recover earlier patient/stock rows without
    // fabricating the incomplete final row.
    if (first === "[") {
      const values: any[] = [];
      let itemStart = start + 1;
      const stack: string[] = [];
      let inString = false, escaped = false;
      for (let i = start + 1; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === "{" || ch === "[") stack.push(ch);
        else if (ch === "}" || ch === "]") {
          if (stack.length) stack.pop();
          else if (ch === "]") {
            const tail = text.slice(itemStart, i).trim();
            if (tail) { try { values.push(JSON.parse(tail)); } catch {} }
            return values.length ? values : undefined;
          }
        } else if (ch === "," && stack.length === 0) {
          const item = text.slice(itemStart, i).trim();
          if (item) { try { values.push(JSON.parse(item)); } catch { break; } }
          itemStart = i + 1;
        }
      }
      return values.length ? values : undefined;
    }
    return undefined;
  }
  let end = start, inString = false, escaped = false;
  for (; end < text.length; end++) {
    const ch = text[end];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "," || ch === "}" || ch === "]") break;
  }
  try { return JSON.parse(text.slice(start, end).trim()); } catch { return undefined; }
}

async function downloadIncrementalWithRecovery(fileId: string, fileName: string): Promise<{ data: any; warning?: string }> {
  try {
    const data = await downloadDriveJsonValidated(fileId);
    return { data };
  } catch {
    // A second pass tries to salvage complete table arrays from a truncated
    // JSON payload. Never invent missing rows or overwrite a table with [].
    let raw = "";
    try { raw = (await downloadDriveJson(fileId)).replace(/^\uFEFF/, "").trim(); } catch {}
    const app = extractCompleteJsonProperty(raw, "app");
    const changedTables = extractCompleteJsonProperty(raw, "changedTables");
    const rowDelta = extractCompleteJsonProperty(raw, "_rowDelta") === true;
    const deletedIds = extractCompleteJsonProperty(raw, "deletedIds");
    const fullTables = extractCompleteJsonProperty(raw, "fullTables");
    if (app !== "Ortho Logbook") {
      throw new Error("Incremental backup " + fileName + " could not be recovered. Its contents are unavailable or corrupted.");
    }
    const knownTables = ["patients","procedures","inventoryCategories","inventory","patientImplants","patientCustomFields","implantRecords","expenses","users","patientHistory","inventoryMovements","inventoryPurchaseReceipts","stockReceipts","yearlyRequirements","intelligenceRecords","intelligenceRevisions","knowledgeArticles","intelligenceSettings","deptRecords","trash"];
    const recovered: any = { app, incremental: true, _recoveredFromDamage: true, changedTables: Array.isArray(changedTables) ? changedTables : [], _rowDelta: rowDelta, deletedIds: deletedIds && typeof deletedIds === "object" ? deletedIds : {}, fullTables: Array.isArray(fullTables) ? fullTables : [] };
    for (const table of knownTables) {
      const value = extractCompleteJsonProperty(raw, table);
      if (Array.isArray(value)) recovered[table] = value;
    }
    const branding = extractCompleteJsonProperty(raw, "branding");
    if (branding !== undefined) recovered.branding = branding;
    const appSettings = extractCompleteJsonProperty(raw, "appSettings");
    if (appSettings !== undefined && appSettings && typeof appSettings === "object") recovered.appSettings = appSettings;
    if (!recovered.changedTables.length) recovered.changedTables = [
      ...knownTables.filter(table => Array.isArray(recovered[table])),
      ...(Object.prototype.hasOwnProperty.call(recovered, "branding") ? ["branding"] : []),
      ...(Object.prototype.hasOwnProperty.call(recovered, "appSettings") ? ["appSettings"] : []),
    ];
    if (!recovered.changedTables.some((table: string) => Array.isArray(recovered[table]) || (table === "branding" && Object.prototype.hasOwnProperty.call(recovered, "branding")) || (table === "appSettings" && Object.prototype.hasOwnProperty.call(recovered, "appSettings")))) {
      throw new Error("Incremental backup " + fileName + " is damaged and contains no recoverable complete table. The full backup and other readable updates can still be restored.");
    }
    return { data: recovered, warning: fileName + " was damaged; only complete table data could be recovered." };
  }
}

function mergeIncrementalPayloads(previous: any, incoming: any): any {
  if (!previous) return incoming;
  const tableNames = [
    "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
    "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
    "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements",
    "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords", "trash",
  ];
  const changedTables = Array.from(new Set([
    ...(Array.isArray(previous.changedTables) ? previous.changedTables : []),
    ...(Array.isArray(incoming.changedTables) ? incoming.changedTables : []),
  ]));
  const previousFull = new Set<string>(Array.isArray(previous.fullTables) ? previous.fullTables : []);
  const incomingFull = new Set<string>(Array.isArray(incoming.fullTables) ? incoming.fullTables : []);
  const fullTables = new Set<string>(previousFull);
  const deletedIds: Record<string, string[]> = {
    ...(previous.deletedIds && typeof previous.deletedIds === "object" ? previous.deletedIds : {}),
  };
  const merged: any = { ...previous, ...incoming, changedTables, fullTables: [] };
  merged.photoAssets = { ...(previous.photoAssets || {}), ...(incoming.photoAssets || {}) };
  const archiveMap = new Map<string, any>((Array.isArray(previous.patientImageArchives) ? previous.patientImageArchives : [])
    .filter((x:any) => x?.patientId).map((x:any) => [String(x.patientId), x]));
  for (const item of Array.isArray(incoming.patientImageArchives) ? incoming.patientImageArchives : []) {
    if (item?.patientId) archiveMap.set(String(item.patientId), { ...archiveMap.get(String(item.patientId)), ...item });
  }
  merged.patientImageArchives = Array.from(archiveMap.values());

  for (const table of tableNames) {
    const wasChanged = Array.isArray(previous.changedTables) && previous.changedTables.includes(table);
    const isChanged = Array.isArray(incoming.changedTables) && incoming.changedTables.includes(table);
    if (!isChanged) continue;
    const newRows = Array.isArray(incoming[table]) ? incoming[table] : [];
    const oldRows = Array.isArray(previous[table]) ? previous[table] : [];
    const incomingIsFull = incoming._rowDelta !== true || incomingFull.has(table);

    if (incomingIsFull) {
      merged[table] = newRows;
      fullTables.add(table);
      deletedIds[table] = Array.isArray(incoming.deletedIds?.[table]) ? incoming.deletedIds[table] : [];
      continue;
    }

    const rows = new Map<string, any>();
    if (wasChanged) {
      for (const row of oldRows) {
        const key = syncRowKey(table, row);
        rows.set(key, row);
      }
    }
    const tombstones = new Set<string>([
      ...(Array.isArray(deletedIds[table]) ? deletedIds[table].map(String) : []),
      ...(Array.isArray(incoming.deletedIds?.[table]) ? incoming.deletedIds[table].map(String) : []),
    ]);
    for (const id of incoming.deletedIds?.[table] || []) rows.delete(syncDeletedRowKey(table, id));
    for (const row of newRows) {
      const key = syncRowKey(table, row);
      const old = rows.get(key);
      if (table === "patients" && old &&
          !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
          !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
        rows.set(key, { ...old, ...row });
      } else if (table === "stockReceipts" && old &&
          (!Object.prototype.hasOwnProperty.call(row, "bill_image") ||
           !Object.prototype.hasOwnProperty.call(row, "attachments_json"))) {
        rows.set(key, mergeRowPreservingStockAttachments(table, old, row));
      } else {
        rows.set(key, row);
      }
      tombstones.delete(syncRowIdentity(table, row));
    }
    merged[table] = Array.from(rows.values());
    deletedIds[table] = Array.from(tombstones);
  }

  for (const table of ["branding", "appSettings"]) {
    if (!Object.prototype.hasOwnProperty.call(incoming, table) &&
        Object.prototype.hasOwnProperty.call(previous, table)) merged[table] = previous[table];
  }
  // Keep the rolling journal's PDF manifest aligned with the merged active
  // patient table. Deleted-patient PDF entries must not be reintroduced by an
  // older manifest during restore.
  if (Array.isArray(merged.patientImageArchives)) {
    const activePatientIds = new Set<string>(
      (Array.isArray(merged.patients) ? merged.patients : [])
        .filter((patient: any) => patient?.id != null)
        .map((patient: any) => String(patient.id)),
    );
    merged.patientImageArchives = merged.patientImageArchives.filter(
      (archive: any) => archive?.patientId != null && activePatientIds.has(String(archive.patientId)),
    );
  }
  merged._rowDelta = true;
  merged.deletedIds = deletedIds;
  merged.fullTables = Array.from(fullTables);
  merged.incremental = true;
  merged.filter = { type: "all" };
  return merged;
}

async function ensureGoogleDriveBaselineUnlocked(onProgress?: (stage: string) => void) {
  const currentMonthName = driveBackupName({ type: "all" });
  const existing = await findBackupByName(currentMonthName);
  const legacyMaster = existing?.id ? null : await findBackupByName(BACKUP_NAME);
  const adopted = existing?.id ? existing : legacyMaster;
  const localSnapshotVersion = String((await storage.secureGet(MASTER_LOCAL_SNAPSHOT_VERSION_KEY, "")) || "");
  // CRITICAL: If the current half-year Master already exists on Drive, NEVER
  // rebuild/re-upload it on every open. That loop processed 1300+ history
  // rows and re-uploaded forever on LTE.
  //
  // Adopt ONLY a master that already has the current half-year name. An
  // adopted legacy-named master ("Ortho Logbook Backup.orbackup") used to
  // return {skipped:true} here, and runBackup() treats "skipped" as a
  // confirmed upload: the queue was cleared, the status read "up to date",
  // and no current master — and therefore no journal — was ever created, so
  // every later edit was silently dropped the same way, forever. A
  // legacy-only install must fall through to the full upload below, which
  // creates the current-half master once (merging the legacy file's rows via
  // mergeLegacyIntoFirstMaster when the one-time migration has not run yet;
  // the legacy file itself is always kept as a recovery copy).
  if (adopted?.id && String(adopted.name || "") === currentMonthName && Number(adopted.size || 0) > 512) {
    if (localSnapshotVersion !== "1") {
      try {
        await commitIncrementalSnapshotCache(String(adopted.id) + ":" + String(adopted.modifiedTime || ""));
        await storage.secureSet(MASTER_LOCAL_SNAPSHOT_VERSION_KEY, "1");
      } catch {}
    }
    const cursor = String((await storage.secureGet(MONTH_ARCHIVE_CURSOR_KEY, "")) || "");
    if (!/^\d{4}-\d{2}$/.test(cursor)) await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, monthKeyFromDate(new Date()));
    return { skipped: true, name: String(adopted.name || currentMonthName), baselineCreated: false };
  }
  if (typeof masterBaselineInFlight !== "undefined" && masterBaselineInFlight) {
    // Never report "skipped" while another master upload is in flight: the
    // caller treats it as a confirmed upload and clears the pending queue,
    // losing the queued change. Fail loudly so the change stays queued and
    // retries after the in-flight upload finishes.
    throw new Error("A full Drive backup is already in progress. Your changes are still queued on this phone and will upload when it finishes.");
  }
  masterBaselineInFlight = true;
  try {
    onProgress?.("Creating the first complete phone backup…");
    const result = await backupToGoogleDriveUnlocked(undefined, { type: "all" }, { onProgress });
    const confirmed = await findBackupByName(currentMonthName) || await findBackupByName(BACKUP_NAME);
    if (!confirmed?.id) throw new Error("The rolling Drive master could not be confirmed. Local data remains on this phone.");
    await commitIncrementalSnapshotCache(String(confirmed.id) + ":" + String(confirmed.modifiedTime || ""));
    await storage.secureSet(MASTER_LOCAL_SNAPSHOT_VERSION_KEY, "1");
    const cursor = String((await storage.secureGet(MONTH_ARCHIVE_CURSOR_KEY, "")) || "");
    if (!/^\d{4}-\d{2}$/.test(cursor)) await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, monthKeyFromDate(new Date()));
    return { ...result, baselineCreated: true, snapshotFailures: [] };
  } finally {
    masterBaselineInFlight = false;
  }
}

export function ensureGoogleDriveBaseline(onProgress?: (stage: string) => void): Promise<any> {
  return queueDriveOperation(() => ensureGoogleDriveBaselineUnlocked(onProgress), onProgress);
}

function monthKeyFromDate(date: Date): string {
  return String(date.getFullYear()) + "-" + String(date.getMonth() + 1).padStart(2, "0");
}

function nextMonthKey(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return monthKeyFromDate(new Date());
  const date = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  date.setMonth(date.getMonth() + 1);
  return monthKeyFromDate(date);
}

async function archiveMonthSnapshot(month: string, onProgress?: (stage: string) => void) {
  const name = "Ortho Logbook Backup - Month " + month + ".orbackup";
  const existing = await findBackupByName(name);
  onProgress?.("Preparing monthly backup " + month + "…");
  let uploaded: any;
  const canStreamMonth = Platform.OS === "android" &&
    !!NativeModules.DriveBackgroundUpload?.writeTextChunk &&
    !!NativeModules.DriveBackgroundUpload?.startUpload &&
    !!NativeModules.DriveBackgroundUpload?.getStatus &&
    !!FileSystem.cacheDirectory;
  if (canStreamMonth) {
    const monthData = await exportUnencryptedBackupData({ type: "month", value: month }, onProgress);
    const hasMonthActivity = ["patients", "patientImplants", "implantRecords", "expenses", "patientHistory", "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "trash"]
      .some((table) => Array.isArray((monthData as any)[table]) && (monthData as any)[table].length > 0);
    if (!hasMonthActivity) {
      onProgress?.("No dated activity for " + month + "; keeping any existing monthly backup unchanged.");
      return;
    }
    pruneBackupPhotoAssets(monthData);
    const stageUri = FileSystem.cacheDirectory + "ortho-drive-month-" + month + "-" + Date.now() + ".json";
    try {
      await writeBackupObjectToFile(stageUri, monthData, onProgress);
      const info = await FileSystem.getInfoAsync(stageUri);
      if (!info.exists || typeof info.size !== "number" || info.size <= 0) {
        throw new Error("The monthly backup file is missing or empty.");
      }
      onProgress?.("Uploading monthly backup " + month + "…");
      uploaded = await uploadStagedJsonFile(stageUri, info.size, existing?.id, onProgress, name);
    } finally {
      try { await FileSystem.deleteAsync(stageUri, { idempotent: true }); } catch {}
    }
  } else {
    const monthData = await exportUnencryptedBackupData({ type: "month", value: month }, onProgress);
    const hasMonthActivity = ["patients", "patientImplants", "implantRecords", "expenses", "patientHistory", "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "trash"]
      .some((table) => Array.isArray((monthData as any)[table]) && (monthData as any)[table].length > 0);
    if (!hasMonthActivity) {
      onProgress?.("No dated activity for " + month + "; keeping any existing monthly backup unchanged.");
      return;
    }
    pruneBackupPhotoAssets(monthData);
    const text = JSON.stringify(monthData);
    onProgress?.("Uploading monthly backup " + month + "…");
    uploaded = await uploadContent(text, existing?.id, onProgress, name);
  }
  if (!uploaded?.id) throw new Error("Google Drive did not confirm the monthly archive for " + month + ". Local data remains safe.");
  const verified = await downloadDriveJsonValidated(String(uploaded.id));
  if (!verified || verified.app !== "Ortho Logbook" || !Array.isArray(verified.patients) || !Array.isArray(verified.inventory) ||
      verified.filter?.type !== "month" || String(verified.filter?.value || "") !== month) {
    throw new Error("The monthly archive for " + month + " could not be verified. Local data remains safe; monthly archiving will retry.");
  }
}

async function archiveCompletedMonths(onProgress?: (stage: string) => void) {
  // Monthly files are intentionally disabled. Each six-month master contains
  // the complete snapshot and the restore screen filters a month on demand.
  onProgress?.("Monthly files are disabled; month selection is inside the six-month master.");
  return;
  const currentMonth = monthKeyFromDate(new Date());
  let cursor = String((await storage.secureGet(MONTH_ARCHIVE_CURSOR_KEY, "")) || "");
  // A monthly archive is finalized only after that month has ended. This avoids
  // uploading the same enormous month snapshot on every small edit and avoids
  // keeping both an all-time file and a duplicate current-month copy in sync.
  if (!/^\d{4}-\d{2}$/.test(cursor)) {
    // Start tracking this month after the full baseline is made. Avoid a second
    // enormous archive upload immediately after reaching 100%.
    await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, currentMonth);
    return;
  } else if (cursor > currentMonth) {
    // Older builds advanced the cursor past the open month after archiving it.
    // Reset to the open month so it is archived exactly once when it closes.
    cursor = currentMonth;
    await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, cursor);
  }
  let guard = 0;
  while (cursor < currentMonth && guard++ < 120) {
    await archiveMonthSnapshot(cursor, onProgress);
    cursor = nextMonthKey(cursor);
    await storage.secureSet(MONTH_ARCHIVE_CURSOR_KEY, cursor);
  }
}

async function backupIncrementalToGoogleDriveUnlocked(changedTables: string[], onProgress?: (stage: string) => void, verifyPatientPdfs = false) {
  onProgress?.("Checking whether saved records changed…");
  // Export the row-level delta first. This identifies the exact patient IDs
  // changed since the last confirmed snapshot, so routine edits do not scan
  // every patient's photos or verify every PDF in Drive.
  const effectiveChangedTables = changedTables;
  const currentMonthName = driveBackupName({ type: "all" });
  const base = await findBackupByName(currentMonthName);
  if (!base?.id) return ensureGoogleDriveBaselineUnlocked(onProgress);
  // Finalize the previous month as its own dated snapshot once that month has
  // ended. This call was missing from the active sync path, so the archive
  // helper existed but normal backups did not reliably create monthly files.
  // Keep one rolling master backup. Do not create per-month Drive snapshot files.
  const baselineKey = String(base.id) + ":" + String(base.modifiedTime || "");
  const canStreamIncremental = Platform.OS === "android" &&
    !!NativeModules.DriveBackgroundUpload?.writeTextChunk &&
    !!NativeModules.DriveBackgroundUpload?.startUpload &&
    !!NativeModules.DriveBackgroundUpload?.getStatus;
  let delta: any;
  if (canStreamIncremental) {
    // Avoid JSON.stringify on the entire changed-table payload before upload.
    delta = await exportIncrementalBackupData(effectiveChangedTables, onProgress, baselineKey);
  } else {
    const backupText = await exportIncrementalBackup(effectiveChangedTables, onProgress, baselineKey);
    delta = JSON.parse(backupText);
  }

  // Process only patient rows present in this actual delta. A full-table
  // snapshot (first baseline/legacy migration) is handled by the full-backup
  // path, while normal edits pass a bounded list of IDs.
  const patientTableChanged = effectiveChangedTables.includes("patients");
  const fullPatientTable = Array.isArray(delta.fullTables) && delta.fullTables.includes("patients");
  const changedPatientIds: string[] = Array.isArray(delta.patients)
    ? Array.from(new Set<string>(delta.patients.map((row: any) => String(row?.id || "")).filter((id: string) => Boolean(id))))
    : [];
  if (patientTableChanged) {
    const deletedPatientIds: string[] = Array.isArray(delta.deletedIds?.patients)
      ? delta.deletedIds.patients.map((id: any) => String(id)).filter((id: string) => Boolean(id))
      : [];
    for (const deletedId of deletedPatientIds) await queuePatientPdfDeletion(deletedId);
    if (fullPatientTable || verifyPatientPdfs) {
      // A full table archive is required only when the delta explicitly marks
      // the patient table as full, or when an explicit PDF audit is requested.
      // A non-row-delta serialization fallback is not itself a reason to walk
      // every patient's PDF on each ordinary update.
      await archiveEligiblePatientImages(onProgress);
      await uploadPatientImageArchivesToDrive(onProgress, undefined, verifyPatientPdfs);
    } else {
      // Use the patient IDs actually present in the changed-row delta, even if
      // this platform serializes the delta without the _rowDelta optimization.
      // Also include patients whose PDF was created but never confirmed on
      // Drive (local archive exists, no Drive file yet or the source stamp
      // changed). A staff-added patient whose row was already journaled is
      // not in changedPatientIds, so the delta-only set never revisited its
      // PDF: the backup finished while the PDF stayed pending, and the
      // 5-minute retry is the only other trigger — it stops when the app is
      // backgrounded. Every backup now drains pending PDFs as well.
      let pendingPdfPatientIds: string[] = [];
      try {
        const archives = await getLocalPatientImageArchives();
        pendingPdfPatientIds = archives
          .filter((archive: any) => Number(archive.imageCount || 0) > 0 &&
            (!archive.driveFileId || String(archive.driveSourceStamp || "") !== String(archive.sourceStamp || "")))
          .map((archive: any) => String(archive.patientId || "")).filter((id: string) => Boolean(id));
      } catch {}
      const pdfPatientIds = Array.from(new Set([...changedPatientIds, ...pendingPdfPatientIds]));
      if (pdfPatientIds.length) {
        await archiveEligiblePatientImages(onProgress, pdfPatientIds);
        await uploadPatientImageArchivesToDrive(onProgress, pdfPatientIds);
      }
      // Process queued deletes even when other patients changed in the same
      // transaction; previously this path could leave deleted PDFs in Drive.
      if (deletedPatientIds.length) await processPendingPatientPdfDeletes(onProgress);
    }
  }

  // Patient PDFs are archived/uploaded after the first delta was inspected
  // for changed patient IDs. Re-export this table now so its manifest reflects
  // the confirmed upload result, or embeds local photo bytes when the PDF is
  // still unverified. The local baseline has not been committed yet.
  if (patientTableChanged) {
    onProgress?.("Refreshing patient backup data after PDF verification…");
    if (canStreamIncremental) {
      delta = await exportIncrementalBackupData(effectiveChangedTables, onProgress, baselineKey);
    } else {
      const refreshedText = await exportIncrementalBackup(effectiveChangedTables, onProgress, baselineKey);
      delta = JSON.parse(refreshedText);
    }
  }

  // This is a potential-change check for the one-time migration path.
  // Routine sync compares settings to the confirmed master below, because
  // appSettings may be queued again without any setting actually changing.
  const hasPotentialChanges = (Array.isArray(delta.changedTables) ? delta.changedTables : []).some((table: string) => {
    if (table === "branding" || table === "appSettings") return Object.prototype.hasOwnProperty.call(delta, table);
    if (Array.isArray(delta.fullTables) && delta.fullTables.includes(table)) return true;
    const rows = Array.isArray(delta[table]) ? delta[table].length : 0;
    const deleted = Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table].length : 0;
    return rows > 0 || deleted > 0;
  });

  const migrationNeeded = String((await storage.secureGet(MASTER_MIGRATION_KEY, "")) || "") !== "1";
  // The one-time legacy migration is the only normal sync path that needs a
  // full snapshot immediately. Thereafter, keep the full master stable and
  // update one compact rolling delta journal instead of re-uploading all photos
  // and every patient row after each small edit.
  if (migrationNeeded) {
    onProgress?.("Completing one-time safe merge of older Drive backups…");
    const migrated = await backupToGoogleDriveUnlocked(undefined, { type: "all" }, {
      onProgress,
      preferDriveOnMigration: true,
      localChanges: hasPotentialChanges ? delta : undefined,
    });
    const migratedBase = await findLatestBackup();
    if (!migratedBase?.id) throw new Error("The complete backup was uploaded but could not be confirmed. Local data remains safe.");
    if (canStreamIncremental) {
      // The complete baseline is named "Month YYYY-MM", not "All Time".
      // This stale expected name made verification fail after the huge upload and
      // retried the same full backup instead of finishing sync.
      await verifyStreamedDriveFile(String(migratedBase.id), currentMonthName,
        migrated?.size != null ? Number(migrated.size) : undefined);
    } else {
      const verified = await downloadDriveJsonValidated(String(migratedBase.id));
      if (!verified || verified.app !== "Ortho Logbook" || !Array.isArray(verified.patients) || !Array.isArray(verified.inventory)) {
        throw new Error("The complete backup could not be verified. The local change has not been marked as backed up.");
      }
    }
    await commitIncrementalSnapshotCache(String(migratedBase.id) + ":" + String(migratedBase.modifiedTime || ""));
    // backupToGoogleDrive already created and verified the current month archive.
    // Do not reset its cursor here: doing so made the next automatic sync upload
    // the same large monthly file again immediately after reaching 100%.
    return { ...migrated, skipped: false, baselineCreated: true, completedAt: new Date().toISOString(), name: currentMonthName, accountEmail: getConnectedGoogleAccount(), snapshotFailures: [] };
  }

  // CRITICAL: If the local delta has no row/settings changes, do NOT download
  // the full master and do NOT walk every SQLite ID. That loop caused endless
  // Downloading master 0.0 MB + Processing patient history on LTE.
  if (!hasPotentialChanges) {
    await commitIncrementalSnapshotCache(baselineKey);
    onProgress?.("No local record changes to upload");
    return {
      skipped: true,
      completedAt: new Date().toISOString(),
      name: "No changes",
      accountEmail: getConnectedGoogleAccount(),
    };
  }

    // FAST PATH: local delta cache is healthy (_rowDelta). Do NOT download the
  // multi-MB Master on every edit. Only upload the compact Changes journal.
  // Downloading Master on LTE was the main "0.0 MB received" endless loop.
  // H1 = Jan-Jun, H2 = Jul-Dec. Master name comes from sixMonthMasterName().
  const LAST_JOURNAL_FINGERPRINT_KEY = "ortho_drive_last_journal_fp_v1";
  const fingerprintDelta = (payload: any): string => {
    // Fingerprint every changed row and settings payload. The old code only
    // inspected the first 50 rows and omitted branding/appSettings values;
    // after 50 rows (or any settings edit) real changes could be reported as
    // "no changes" and never reach Google Drive.
    const tables = Array.isArray(payload?.changedTables) ? payload.changedTables.slice().sort() : [];
    const parts: string[] = [
      String(payload?._baselineKey || ""),
      tables.join(","),
      JSON.stringify(Array.isArray(payload?.fullTables) ? payload.fullTables.slice().sort() : []),
    ];
    for (const table of tables) {
      if (table === "branding" || table === "appSettings") {
        parts.push(table + ":" + stableFingerprintJson(payload?.[table] ?? null));
        continue;
      }
      const rows = Array.isArray(payload?.[table]) ? payload[table] : [];
      parts.push(table + ":" + rows.length);
      for (const row of rows) parts.push(stableFingerprintJson(row));
      const deleted = Array.isArray(payload?.deletedIds?.[table]) ? payload.deletedIds[table].map(String).sort() : [];
      parts.push("deleted:" + deleted.join(","));
    }
    // Hash the complete deterministic content rather than storing a huge
    // fingerprint in AsyncStorage. FNV-1a is used only for duplicate detection;
    // the Drive upload is still verified independently after transfer.
    const source = parts.join("|");
    let hash = 2166136261;
    for (let i = 0; i < source.length; i++) {
      hash ^= source.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return "fnv1a-" + (hash >>> 0).toString(16) + "-" + source.length;
  };
  const stableFingerprintJson = (value: any): string => {
    if (Array.isArray(value)) return "[" + value.map(stableFingerprintJson).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ":" + stableFingerprintJson(value[key])).join(",") + "}";
    }
    return JSON.stringify(value);
  };

  if (delta && delta._rowDelta === true) {
    const JOURNAL_NAME = "Ortho Logbook Backup Changes.orbackup";
    const fp = fingerprintDelta(delta);
    const prevFp = String((await storage.getItem(LAST_JOURNAL_FINGERPRINT_KEY, "")) || "");
    if (prevFp && prevFp === fp) {
      // A matching fingerprint only proves this delta was uploaded once. If
      // the journal has since been deleted (another phone's full-master
      // upload deletes it), skipping here strands the edits on this phone.
      const journalStillThere = await findBackupByName(JOURNAL_NAME);
      if (journalStillThere?.id) {
        await commitIncrementalSnapshotCache(baselineKey);
        onProgress?.("No new record changes since last upload");
        return {
          skipped: true,
          completedAt: new Date().toISOString(),
          name: "No changes",
          accountEmail: getConnectedGoogleAccount(),
        };
      }
      try { await storage.setItem(LAST_JOURNAL_FINGERPRINT_KEY, ""); } catch {}
      // Fall through and upload the journal again below.
    }

    const journalFile = await findBackupByName(JOURNAL_NAME);
    let previousJournal: any = null;
    if (journalFile?.id) {
      // Preserve every earlier change. Replacing this single Drive file with
      // only the newest delta silently dropped all prior edits from restore.
      const candidate = await downloadDriveJsonValidated(String(journalFile.id), onProgress);
      if (!candidate || candidate.app !== "Ortho Logbook" || candidate.incremental !== true ||
          !String(candidate._baselineKey || "").startsWith(String(base.id) + ":")) {
        // The journal belongs to a replaced master. Try to rebase it: apply it
        // to an in-memory copy of the current master and keep it only if the
        // result is still a complete snapshot. Never silently drop its rows.
        const rebaseMaster = await downloadDriveJsonValidated(String(base.id), onProgress);
        let rebased: any = null;
        if (rebaseMaster?.app === "Ortho Logbook" && candidate?.incremental === true &&
            Array.isArray(candidate.changedTables)) {
          try {
            applyIncrementalToMaster(rebaseMaster, candidate, candidate._rowDelta !== true);
            if (hasCompleteMasterSnapshot(rebaseMaster)) rebased = candidate;
          } catch {}
        }
        if (rebased) {
          previousJournal = rebased;
        } else {
          // Cannot prove the old journal still applies: rebuild the master
          // from local data plus the journal instead of stranding the queue.
          return compactDriveMasterUnlocked(onProgress);
        }
      } else {
        previousJournal = candidate;
      }
    }
    const allChanges: any = previousJournal ? mergeIncrementalPayloads(previousJournal, delta) : { ...delta };
    allChanges._baselineKey = baselineKey;
    allChanges.incremental = true;
    allChanges.app = "Ortho Logbook";
    allChanges.createdAt = new Date().toISOString();
    allChanges.filter = { type: "all" };
    // A pre-PR #23 journal can carry patient photo bytes in photoAssets
    // that no current row references. Strip any legacy photo fields, then
    // prune unreferenced assets, so the journal shrinks instead of carrying
    // dead photo bytes forever.
    stripPatientPhotosDeep(allChanges);
    pruneBackupPhotoAssets(allChanges);
    const journalText = JSON.stringify(allChanges);
    if (!journalText || journalText.length < 2) {
      throw new Error("The combined Drive changes file is empty. Local changes remain queued for retry.");
    }
    onProgress?.(previousJournal
      ? "Combining earlier confirmed changes with the new edits…"
      : "Uploading the first change journal for this master…");
    const journalResult = await uploadContent(
      journalText,
      journalFile?.id ? String(journalFile.id) : undefined,
      onProgress,
      JOURNAL_NAME,
    );
    if (!journalResult?.id) {
      throw new Error("Google Drive did not confirm the change journal upload. Local changes remain queued for retry.");
    }
    // Advance the local delta cursor only after the exact uploaded Drive file
    // has been downloaded and checked for all changed table groups. Retry
    // once after a short pause: a verification read issued immediately after
    // a PATCH upload can briefly see the previous revision on Drive, and
    // that transient staleness must not strand the queue forever. A
    // genuinely corrupt upload still fails both attempts and is not marked
    // as backed up.
    const expectedTables = Array.isArray(allChanges.changedTables) ? allChanges.changedTables : [];
    let verifiedJournal: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const candidate = await downloadDriveJsonValidated(String(journalResult.id), onProgress);
      const ok = candidate && candidate.app === "Ortho Logbook" &&
        candidate.incremental === true &&
        String(candidate._baselineKey || "").startsWith(String(base.id) + ":") &&
        Array.isArray(candidate.changedTables) &&
        expectedTables.every((table: string) => candidate.changedTables.includes(table));
      if (ok) { verifiedJournal = candidate; break; }
      if (attempt === 0) await new Promise<void>((resolve) => setTimeout(resolve, 2000));
    }
    if (!verifiedJournal) {
      throw new Error("The uploaded Drive changes file failed verification. Local changes remain queued for retry.");
    }
    await commitIncrementalSnapshotCache(baselineKey);
    try { await storage.setItem(LAST_JOURNAL_FINGERPRINT_KEY, fp); } catch {}
    await markBackupTaken();
    const completedAt = new Date().toISOString();
    try { await storage.secureSet(LAST_DRIVE_BACKUP_KEY, completedAt); } catch {}
    try {
      await storage.setItem(
        LAST_DRIVE_CONTENT_HASH_KEY + ":" + String(base.name || currentMonthName),
        "journal-updated-" + String(journalResult.modifiedTime || Date.now())
      );
    } catch {}
    try {
      const shared = await getSharedWorkspaceStatus();
      if (shared?.connected && shared.folderId && journalResult?.id) {
        await ensureDriveFileInFolder(String(journalResult.id), String(shared.folderId));
      } else if (journalResult?.id) {
        // Uploads create files in Drive root. Place the journal in the
        // "Ortho Logbook Backups" folder so the user finds it where the
        // master lives. Best-effort: a failed move never fails the backup.
        await moveBackupFileIntoBackupFolder(String(journalResult.id), CHANGES_BACKUP_NAME);
      }
    } catch {}
    // Compact the master when the journal has grown large or the master is
    // old. Routine edits must never rewrite the master on every sync, but a
    // master that is never rebuilt goes stale forever (Dec 7 master, Dec 9
    // journal) and keeps any pre-PR #23 photo bytes it was created with.
    const masterAgeMs = Date.parse(String(base.modifiedTime || "")) > 0
      ? Date.now() - Date.parse(String(base.modifiedTime || ""))
      : Number.POSITIVE_INFINITY;
    const journalBytes = journalText.length;
    if (masterAgeMs > 30 * 24 * 60 * 60 * 1000 || journalBytes > 1024 * 1024) {
      try {
        return await compactDriveMasterUnlocked(onProgress);
      } catch (compactError) {
        // Compaction is maintenance: a failed rebuild must never lose the
        // journal upload that just succeeded. Report it and keep the journal.
        console.warn("[drive-backup] master compaction deferred; journal upload stands", compactError);
        onProgress?.("Changes uploaded. The complete master rebuild will retry on the next backup.");
      }
    }
    onProgress?.("All earlier and new changes uploaded and verified");
    return {
      ...journalResult,
      skipped: false,
      completedAt,
      name: JOURNAL_NAME,
      accountEmail: getConnectedGoogleAccount(),
      journalOnly: true,
      baselineName: String(base.name || currentMonthName),
    };
  }

  // SLOW PATH: no healthy local row cache - need Master for merge/repair.
  onProgress?.("Updating the existing six-month master with changed records...");
  const master = await downloadDriveJsonValidated(String(base.id), onProgress);
  if (!master || master.app !== "Ortho Logbook") {
    throw new Error("The current six-month master is unreadable. No change was marked as backed up.");
  }

  // Compare settings semantically with sorted object keys. Settings are stored
  // in AsyncStorage, so their key enumeration order can differ between runs;
  // that must not trigger a redundant Drive upload.
  const stableSettingsJson = (value: any): string => {
    if (Array.isArray(value)) return "[" + value.map(stableSettingsJson).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ":" + stableSettingsJson(value[key])).join(",") + "}";
    }
    return JSON.stringify(value);
  };
  const hasActualChanges = (Array.isArray(delta.changedTables) ? delta.changedTables : []).some((table: string) => {
    if (table === "branding" || table === "appSettings") {
      return Object.prototype.hasOwnProperty.call(delta, table) &&
        stableSettingsJson(delta[table]) !== stableSettingsJson(master[table]);
    }
    if (Array.isArray(delta.fullTables) && delta.fullTables.includes(table)) return true;
    const rows = Array.isArray(delta[table]) ? delta[table].length : 0;
    const deleted = Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table].length : 0;
    return rows > 0 || deleted > 0;
  });

  // Lightweight completeness check only (no full ID walk every sync).
  // Full per-row ID audit was downloading/rebuilding the master on every open on LTE.
  initializeDatabase({ skipInventoryReset: true });
  const missingLocalRows: string[] = REQUIRED_MASTER_TABLES.filter((table) => !Array.isArray(master[table]));
  if (!Array.isArray(master.patientImageArchives) || !master.photoAssets || typeof master.photoAssets !== "object") {
    missingLocalRows.push("patientImageArchives/photoAssets");
  }
  // Run expensive per-row repair at most once per day.
  const lastFullAudit = String((await storage.secureGet("ortho_master_full_audit_at", "")) || "");
  const auditAgeMs = lastFullAudit ? (Date.now() - Date.parse(lastFullAudit)) : Number.POSITIVE_INFINITY;
  if (!(Number.isFinite(auditAgeMs) && auditAgeMs < 24 * 60 * 60 * 1000)) {
    const localTableNames: [string, string][] = [
      ["patients", "patients"], ["procedures", "procedures"],
      ["inventoryCategories", "inventory_categories"], ["inventory", "inventory"],
      ["patientImplants", "patient_implants"], ["patientCustomFields", "patient_custom_fields"],
      ["implantRecords", "implant_records"], ["expenses", "expenses"], ["users", "users"],
      ["patientHistory", "patient_history"], ["inventoryMovements", "inventory_movements"],
      ["inventoryPurchaseReceipts", "inventory_purchase_receipts"], ["stockReceipts", "stock_receipts"],
      ["trash", "deleted_records"],
    ];
    for (const [backupTable, sqlTable] of localTableNames) {
      const localIds = db.getAllSync<any>("SELECT id FROM " + sqlTable).map((row: any) => String(row.id ?? "")).filter(Boolean);
      const masterIds = new Set<string>((Array.isArray(master[backupTable]) ? master[backupTable] : [])
        .map((row: any) => String(row?.id ?? "")).filter(Boolean));
      if (localIds.some((id: string) => !masterIds.has(id))) missingLocalRows.push(backupTable);
    }
    try { await storage.secureSet("ortho_master_full_audit_at", new Date().toISOString()); } catch {}
  }
  const missingSettings = !master.appSettings || typeof master.appSettings !== "object" ||
    !Object.prototype.hasOwnProperty.call(master, "branding");
  if (missingLocalRows.length || missingSettings) {
    onProgress?.("Repairing incomplete master: checking all local records, accounts, inventory and settings…");
    const completeLocal = await exportUnencryptedBackupData({ type: "all" }, onProgress);
    if (!hasCompleteMasterSnapshot(completeLocal)) {
      throw new Error("The full local backup failed its all-table completeness check. The existing Drive master was not changed.");
    }
    const repairedMaster = mergeFullBackupSnapshots(master, completeLocal);
    if (!hasCompleteMasterSnapshot(repairedMaster)) {
      throw new Error("The repaired master still lacks required tables or settings. The existing Drive backup was not changed.");
    }
    repairedMaster.version = Math.max(Number(repairedMaster.version || 0), 11);
    repairedMaster.createdAt = new Date().toISOString();
    repairedMaster.filter = { type: "all" };
    pruneBackupPhotoAssets(repairedMaster);
    await backupToGoogleDriveUnlocked(undefined, { type: "all" }, {
      onProgress,
      backupDataOverride: repairedMaster,
    });
    const confirmedMaster = await findBackupByName(currentMonthName);
    if (!confirmedMaster?.id) throw new Error("The repaired master upload could not be confirmed. Keep all existing backups and retry.");
    // The cache must represent this phone's real full local snapshot, not the
    // merged Drive-only historical rows, or later delta comparisons can omit data.
    await prepareIncrementalSnapshotCacheFromBackupData("", completeLocal);
    await commitIncrementalSnapshotCache(String(confirmedMaster.id) + ":" + String(confirmedMaster.modifiedTime || ""));
    onProgress?.("Incomplete master repaired and verified; all local table IDs are now represented.");
    return { baselineCreated: true, repaired: true, completedAt: new Date().toISOString(),
      name: currentMonthName, accountEmail: getConnectedGoogleAccount() };
  }
  // Only report "up to date" after the master has passed the completeness audit.
  // This repairs older partial uploads even when the local delta cache says no
  // rows changed, while healthy no-op checks still avoid an upload.
  if (!hasActualChanges && !migrationNeeded) {
    await commitIncrementalSnapshotCache(baselineKey);
    return { skipped: true, completedAt: new Date().toISOString(), name: "No changes", accountEmail: getConnectedGoogleAccount() };
  }
  const JOURNAL_NAME = "Ortho Logbook Backup Changes.orbackup";
  const journalFile = await findBackupByName(JOURNAL_NAME);
  let legacyJournal: any = null;
  if (journalFile?.id) {
    try {
      const candidate = await downloadDriveJsonValidated(String(journalFile.id), onProgress);
      if (candidate?.incremental === true &&
          String(candidate._baselineKey || "").startsWith(String(base.id) + ":")) legacyJournal = candidate;
    } catch (error) {
      console.warn("[drive-backup] legacy journal could not be read; retaining it", error);
    }
  }
  const allChanges = legacyJournal ? mergeIncrementalPayloads(legacyJournal, delta) : delta;
  // Keep the large, verified master immutable during routine sync. Validate the
  // journal by applying it to an in-memory copy, then upload only the compact
  // incremental payload. The restore path already replays this journal after
  // the matching master baseline.
  allChanges._baselineKey = baselineKey;
  allChanges.incremental = true;
  allChanges.app = "Ortho Logbook";
  allChanges.createdAt = new Date().toISOString();
  allChanges.filter = { type: "all" };
  const validationMaster = JSON.parse(JSON.stringify(master));
  applyIncrementalToMaster(validationMaster, allChanges, allChanges._rowDelta !== true);
  if (!hasCompleteMasterSnapshot(validationMaster)) {
    throw new Error("The incremental update did not produce a complete backup when merged with the master. No Drive file was changed.");
  }
  // A pre-PR #23 journal can carry patient photo bytes in photoAssets
  // that no current row references. Strip any legacy photo fields, then
  // prune unreferenced assets, so the journal shrinks instead of carrying
  // dead photo bytes forever.
  stripPatientPhotosDeep(allChanges);
  pruneBackupPhotoAssets(allChanges);
  const journalText = JSON.stringify(allChanges);
  if (!journalText || journalText.length < 2) {
    throw new Error("The incremental change journal is empty. The existing master and journal were not changed.");
  }
  onProgress?.("Uploading only the new changes (not the full master backup)…");
  const journalResult = await uploadContent(
    journalText,
    journalFile?.id ? String(journalFile.id) : undefined,
    onProgress,
    JOURNAL_NAME,
  );
    if (!journalResult?.id) {
    throw new Error("Google Drive did not confirm the change journal upload. Local changes remain queued for retry.");
  }
  // Verify the uploaded journal before marking anything backed up, exactly
  // like the fast path: the slow path runs when the cache is unhealthy, so
  // this is when verification matters most. A mismatch throws and the
  // queue is kept for retry instead of reporting success.
  const expectedTables = Array.isArray(allChanges.changedTables) ? allChanges.changedTables : [];
  let verifiedJournal: any = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const candidate = await downloadDriveJsonValidated(String(journalResult.id), onProgress);
    const ok = candidate && candidate.app === "Ortho Logbook" &&
      candidate.incremental === true &&
      String(candidate._baselineKey || "").startsWith(String(base.id) + ":") &&
      Array.isArray(candidate.changedTables) &&
      expectedTables.every((table: string) => candidate.changedTables.includes(table));
    if (ok) { verifiedJournal = candidate; break; }
    if (attempt === 0) await new Promise<void>((resolve) => setTimeout(resolve, 2000));
  }
  if (!verifiedJournal) {
    throw new Error("The uploaded Drive changes file failed verification. Local changes remain queued for retry.");
  }
  await commitIncrementalSnapshotCache(baselineKey);
  await markBackupTaken();
  const completedAt = new Date().toISOString();
  await storage.secureSet(LAST_DRIVE_BACKUP_KEY, completedAt);
  // This is a non-secret sync cursor, not a credential. Keep it in
  // AsyncStorage so Android Keystore/EncryptedSharedPreferences is not used
  // for routine backup metadata writes.
  const journalHashSaved = await storage.setItem(
    LAST_DRIVE_CONTENT_HASH_KEY + ":" + String(base.name || currentMonthName),
    "journal-updated-" + String(journalResult.modifiedTime || Date.now())
  );
  if (!journalHashSaved) {
    console.warn("[drive-sync] journal cursor could not be saved; the next sync will safely re-check Drive");
  }
  // Place the journal in the backup folder (see the fast path above). The
  // slow path previously never moved it, so it stayed in Drive root.
  try {
    const shared = await getSharedWorkspaceStatus();
    if (shared?.connected && shared.folderId && journalResult?.id) {
      await ensureDriveFileInFolder(String(journalResult.id), String(shared.folderId));
    } else if (journalResult?.id) {
      await moveBackupFileIntoBackupFolder(String(journalResult.id), CHANGES_BACKUP_NAME);
    }
  } catch {}
  return {
    ...journalResult, skipped: false, completedAt, name: JOURNAL_NAME,
    accountEmail: getConnectedGoogleAccount(), journalOnly: true, baselineName: String(base.name || currentMonthName),
    snapshotFailures: [],
  };
}

// Rebuild the six-month master from Drive + local data and fold the journal
// into it. This must NEVER be a local-only export: local data can be missing
// rows that exist only on Drive (another phone's edits not yet on this
// phone). Safe rebuild: download current master -> apply the journal in
// memory -> merge the fresh local full export -> strip patient photos ->
// upload as the same master file. backupToGoogleDriveUnlocked deletes the
// now-folded journal after a verified full-master upload.
async function compactDriveMasterUnlocked(onProgress?: (stage: string) => void): Promise<any> {
  const currentMonthName = driveBackupName({ type: "all" });
  const base = await findBackupByName(currentMonthName);
  if (!base?.id) return ensureGoogleDriveBaselineUnlocked(onProgress);
  onProgress?.("Rebuilding the complete master backup from the saved changes…");
  const master = await downloadDriveJsonValidated(String(base.id), onProgress);
  if (!master || master.app !== "Ortho Logbook") {
    throw new Error("The current six-month master is unreadable. No change was marked as backed up.");
  }
  const journalFile = await findBackupByName("Ortho Logbook Backup Changes.orbackup");
  if (journalFile?.id) {
    const journal = await downloadDriveJsonValidated(String(journalFile.id), onProgress);
    if (journal?.incremental === true &&
        String(journal._baselineKey || "").startsWith(String(base.id) + ":")) {
      applyIncrementalToMaster(master, journal, journal._rowDelta !== true);
    }
  }
  const completeLocal = await exportUnencryptedBackupData({ type: "all" }, onProgress);
  if (!hasCompleteMasterSnapshot(completeLocal)) {
    throw new Error("The full local backup failed its all-table completeness check. The existing Drive master was not changed.");
  }
  const rebuilt = mergeFullBackupSnapshots(master, completeLocal);
  if (!hasCompleteMasterSnapshot(rebuilt)) {
    throw new Error("The rebuilt master still lacks required tables or settings. The existing Drive backup was not changed.");
  }
  rebuilt.version = Math.max(Number(rebuilt.version || 0), 11);
  rebuilt.createdAt = new Date().toISOString();
  rebuilt.filter = { type: "all" };
  pruneBackupPhotoAssets(rebuilt);
  const result = await backupToGoogleDriveUnlocked(undefined, { type: "all" }, {
    onProgress,
    backupDataOverride: rebuilt,
  });
  // The delta cache must describe the full local snapshot that was merged
  // into the rebuilt master (same as the slow-path repair), not whatever
  // pending cache text an earlier delta export happened to leave behind.
  await prepareIncrementalSnapshotCacheFromBackupData("", completeLocal);
  await commitIncrementalSnapshotCache(
    String(result.id) + ":" + String(result.modifiedTime || ""),
  );
  try { await storage.setItem("ortho_drive_last_journal_fp_v1", ""); } catch {}
  return { ...result, baselineCreated: true, compacted: true, completedAt: new Date().toISOString(), name: currentMonthName, accountEmail: getConnectedGoogleAccount() };
}

export function compactDriveMaster(onProgress?: (stage: string) => void): Promise<any> {
  return queueDriveOperation(() => compactDriveMasterUnlocked(onProgress), onProgress);
}

export function backupIncrementalToGoogleDrive(
  changedTables: string[],
  onProgress?: (stage: string) => void,
  options: { verifyPatientPdfs?: boolean } = {},
): Promise<any> {
  return queueDriveOperation(async () => {
    const result = await backupIncrementalToGoogleDriveUnlocked(changedTables, onProgress, options.verifyPatientPdfs === true);
    // The completed half-year archive is best-effort maintenance. Do not run
    // a full multi-MB archive export inside the sync queue on every backup:
    // retry at most once a day, and never let it delay the next journal.
    const lastArchiveAttempt = String((await storage.secureGet("ortho_halfyear_archive_attempt_at", "")) || "");
    const attemptAgeMs = lastArchiveAttempt ? Date.now() - Date.parse(lastArchiveAttempt) : Number.POSITIVE_INFINITY;
    if (!(Number.isFinite(attemptAgeMs) && attemptAgeMs < 24 * 60 * 60 * 1000)) {
      try { await storage.secureSet("ortho_halfyear_archive_attempt_at", new Date().toISOString()); } catch {}
      const archive = await ensurePreviousHalfYearArchive(onProgress);
      if (archive && !archive.skipped) result.halfYearArchiveName = archive.name;
    }
    return result;
  }, onProgress);
}

export async function restoreLatestFromGoogleDrive(onProgress?: (stage: string) => void) {
  // In an approval workspace, the latest restorable backup is the verified
  // owner baseline plus every valid approved change event, not the baseline
  // file by itself.
  const sharedStatus = await getSharedWorkspaceStatus();
  if (sharedStatus && !sharedStatus.connected) {
    throw new Error(sharedStatus.error || "The shared workspace is unavailable. Restore was stopped rather than loading an incomplete baseline.");
  }
  if (sharedStatus?.connected) {
    const activeLocalUserId = String(await storage.secureGet("ortho_current_user", "") || "");
    const shared = await getApprovedSharedWorkspaceBackup(activeLocalUserId, onProgress);
    return {
      backupText: shared.backupText,
      name: shared.name,
      modifiedTime: shared.modifiedTime,
      appliedIncrementals: 0,
      appliedSharedChanges: shared.approvedEvents,
      recoveryWarnings: shared.warnings,
    };
  }
  // Restore the rolling master and its change journal only; do not merge every
  // historical monthly snapshot during routine restore (it can take hours).
  onProgress?.("Finding the rolling master backup…");
  const candidates = (await findLatestBackupCandidates()).filter((item: any) =>
    isMasterBackupName(String(item.name || "")) ||
    String(item.name || "") === "Ortho Logbook Backup - All Time.orbackup"
  );
  // The Drive modified time is the source of truth for which full master
  // contains the newest uploaded update. Do not prefer a filename/period over
  // a genuinely newer backup from the same Google account.
  candidates.sort((a: any, b: any) =>
    Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || ""))
  );
  if (!candidates.length) throw new Error("No rolling Ortho Logbook backup was found in Google Drive. Your phone data was not changed.");
  let file: any = null;
  let composed: any = null;
  let effectiveModifiedTime = "";
  const rejectedFiles: string[] = [];
  // Validate only the newest full master. Never restore a stale fallback
  // automatically when the newest backup is damaged or unavailable.
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    const candidate = candidates[candidateIndex];
    onProgress?.("Checking master backup " + (candidateIndex + 1) + " of " + candidates.length + "…");
    let parsed: any;
    try {
      onProgress?.("Downloading " + String(candidate.name || "backup") + " from Google Drive…");
      parsed = await downloadDriveJsonValidated(candidate.id, onProgress);
    } catch (error: any) {
      // Never silently fall back to an older file: that could make a successful
      // restore appear to lose the newest clinic updates. Keep local data intact
      // and report the newest file's actual validation/download error.
      const reason = String(error?.message || "unknown download/JSON error").slice(0, 180);
      rejectedFiles.push(String(candidate.name || "Unnamed backup") + " (unreadable: " + reason + ")");
      break;
    }
    if (!parsed || parsed.app !== "Ortho Logbook" || !Array.isArray(parsed.patients) || !Array.isArray(parsed.inventory)) {
      rejectedFiles.push(String(candidate.name || "Unnamed backup") + " (incomplete format)");
      break;
    }
    file = candidate;
    composed = parsed;
    effectiveModifiedTime = String(candidate.modifiedTime || "");
    break;
  }
  if (!file || !composed) {
    throw new Error("No readable full Ortho Logbook backup was found. Checked " + candidates.length + " matching file(s); " +
      rejectedFiles.slice(0, 3).join(", ") + (rejectedFiles.length > 3 ? ", and more" : "") +
      ". Your phone data was not changed. Check that the backup file itself—not only a folder—is present in Google Drive.");
  }

  // Only apply incremental snapshots created after the full baseline. A manual
  // full backup therefore becomes the new baseline without needing risky file deletion.
  const baseTime = Date.parse(String(file.modifiedTime || ""));
  // Inspect keyed journals even when their Drive timestamp is older than the
  // master. The master may have been updated in place after the journal was
  // written; the baseline file ID determines whether the journal still applies.
  const deltas = (await listIncrementalFiles())
    .filter((item: any) => item?.id && (
        String(item.name || "") === "Ortho Logbook Backup Changes.orbackup" ||
        (isMasterBackupName(String(file.name || "")) && String(file.name || "") !== sixMonthMasterName() &&
          /^Ortho Logbook Backup - Month \d{4}-\d{2} Changes\.orbackup$/i.test(String(item.name || "")))
      ))
    .sort((a: any, b: any) => Date.parse(String(a.modifiedTime || "")) - Date.parse(String(b.modifiedTime || "")));
  const recoveryWarnings: string[] = [];
  let appliedIncrementals = 0;
  for (let deltaIndex = 0; deltaIndex < deltas.length; deltaIndex++) {
    const deltaFile = deltas[deltaIndex];
    onProgress?.("Applying saved changes " + (deltaIndex + 1) + " of " + deltas.length + "…");
    let delta: any;
    try {
      const recovered = await downloadIncrementalWithRecovery(deltaFile.id, String(deltaFile.name || "An incremental backup"));
      delta = recovered.data;
      if (recovered.warning) recoveryWarnings.push(recovered.warning);
    } catch (error: any) {
      // Preserve the full baseline and every other recoverable update. A
      // damaged delta is reported instead of blocking all older patient data.
      recoveryWarnings.push(String(error?.message || (String(deltaFile.name || "An incremental backup") + " could not be recovered.")));
      continue;
    }
    if (!delta || delta.app !== "Ortho Logbook" || delta.incremental !== true || !Array.isArray(delta.changedTables)) {
      recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " has an invalid format and was skipped.");
      continue;
    }
    const deltaBaseline = String(delta._baselineKey || "");
    const belongsToCurrentBaseline = deltaBaseline
      ? deltaBaseline.startsWith(String(file.id) + ":")
      : Number.isFinite(baseTime) && Date.parse(String(deltaFile.modifiedTime || "")) > baseTime;
    if (!belongsToCurrentBaseline) continue;
    let appliedAnyTable = false;
    for (const table of delta.changedTables) {
      if (table === "branding" || table === "appSettings") {
        if (Object.prototype.hasOwnProperty.call(delta, table)) {
          (composed as any)[table] = (delta as any)[table];
          appliedAnyTable = true;
        } else {
          recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " is missing its " + table + " data.");
        }
      } else if (["patients","procedures","inventoryCategories","inventory","patientImplants","patientCustomFields","implantRecords","expenses","users","patientHistory","inventoryMovements","inventoryPurchaseReceipts","stockReceipts","yearlyRequirements","intelligenceRecords","intelligenceRevisions","knowledgeArticles","intelligenceSettings","deptRecords","trash"].includes(table)) {
        if (Array.isArray(delta[table])) {
          if (delta._recoveredFromDamage !== true && delta._rowDelta === true && !(Array.isArray(delta.fullTables) && delta.fullTables.includes(table))) {
            // Apply only changed records and explicit deletion tombstones.
            // This keeps old records intact while allowing true row-level sync.
            const merged = new Map<string, any>();
            for (const row of Array.isArray(composed[table]) ? composed[table] : []) {
              const key = syncRowKey(table, row);
              merged.set(key, row);
            }
            const deleted = delta.deletedIds && Array.isArray(delta.deletedIds[table]) ? delta.deletedIds[table] : [];
            for (const id of deleted) merged.delete("id:" + String(id));
            for (const row of delta[table]) {
              const key = syncRowKey(table, row);
              const existing = merged.get(key);
              if (table === "patients" && existing &&
                  !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
                  !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
                merged.set(key, { ...existing, ...row });
              } else if (table === "stockReceipts" && existing &&
                  (!Object.prototype.hasOwnProperty.call(row, "bill_image") ||
                   !Object.prototype.hasOwnProperty.call(row, "attachments_json"))) {
                merged.set(key, mergeRowPreservingStockAttachments(table, existing, row));
              } else {
                merged.set(key, row);
              }
            }
            composed[table] = Array.from(merged.values());
          } else if (delta._recoveredFromDamage === true && Array.isArray(composed[table])) {
            // Salvaged legacy/table snapshots are merged conservatively because
            // a damaged file may omit valid rows.
            const merged = new Map<string, any>();
            for (const row of composed[table]) {
              const key = syncRowKey(table, row);
              merged.set(key, row);
            }
            for (const row of delta[table]) {
              const key = syncRowKey(table, row);
              const existing = merged.get(key);
              if (table === "patients" && existing &&
                  !Object.prototype.hasOwnProperty.call(row, "photo_uri") &&
                  !Object.prototype.hasOwnProperty.call(row, "photos_json")) {
                merged.set(key, { ...existing, ...row });
              } else if (table === "stockReceipts" && existing &&
                  (!Object.prototype.hasOwnProperty.call(row, "bill_image") ||
                   !Object.prototype.hasOwnProperty.call(row, "attachments_json"))) {
                merged.set(key, mergeRowPreservingStockAttachments(table, existing, row));
              } else {
                merged.set(key, row);
              }
            }
            // Apply explicit tombstones recovered as a complete JSON property.
            // A missing row in a damaged/truncated array is not itself a tombstone.
            for (const deletedId of (Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table] : [])) {
              merged.delete("id:" + String(deletedId));
            }
            composed[table] = Array.from(merged.values());
          } else {
            // Do not replace the current master with a possibly older full-table
            // journal snapshot: keep newer master records and apply tombstones.
            let mergedRows = mergeRowsByRecency(composed[table] || [], delta[table], table);
            const deletedIds = new Set<string>(Array.isArray(delta.deletedIds?.[table]) ? delta.deletedIds[table].map(String) : []);
            if (deletedIds.size) mergedRows = mergedRows.filter((row: any) => !deletedIds.has(syncRowIdentity(table, row)));
            composed[table] = mergedRows;
          }
          appliedAnyTable = true;
        } else {
          recoveryWarnings.push(String(deltaFile.name || "An incremental backup") + " is missing table data for " + table + ".");
        }
      }
    }
    if (appliedAnyTable) {
      appliedIncrementals += 1;
      composed.createdAt = delta.createdAt || composed.createdAt;
      const deltaModifiedTime = String(deltaFile.modifiedTime || "");
      if (deltaModifiedTime && (!effectiveModifiedTime || Date.parse(deltaModifiedTime) > Date.parse(effectiveModifiedTime))) {
        effectiveModifiedTime = deltaModifiedTime;
      }
    }
  }
  const lastSuccessfulBackup = Date.parse(String(await getLastDriveBackupStatus() || ""));
  const selectedContentTime = Date.parse(String(effectiveModifiedTime || file.modifiedTime || ""));
  if (Number.isFinite(lastSuccessfulBackup) && Number.isFinite(selectedContentTime) &&
      lastSuccessfulBackup - selectedContentTime > 5 * 60 * 1000) {
    throw new Error("The selected Drive master is older than the last successful Drive backup recorded on this phone. To prevent restoring stale data, restore was stopped and your local data was not changed. Return to Backup, complete a fresh Google Drive backup, then reload the latest backup.");
  }

  // If a newer-looking file was unreadable, never hide that fact behind a fallback.
  if (rejectedFiles.length && String(file.id) !== String(candidates[0]?.id || "")) {
    recoveryWarnings.push("The newest matching backup could not be validated; automatic restore selected the fallback \"" +
      String(file.name || "backup") + "\". Check the backup warnings before replacing current data: " +
      rejectedFiles.slice(0, 2).join("; "));
  }

  // On this same phone, warn if the selected master misses local rows; this is
  // a strong sign that the cloud master may be incomplete. New phones have no
  // local rows yet and are unaffected. This audit never changes local data.
  try {
    initializeDatabase({ skipInventoryReset: true });
    const localTableNames: [string, string][] = [
      ["patients", "patients"], ["procedures", "procedures"],
      ["inventoryCategories", "inventory_categories"], ["inventory", "inventory"],
      ["patientImplants", "patient_implants"], ["patientCustomFields", "patient_custom_fields"],
      ["implantRecords", "implant_records"], ["expenses", "expenses"], ["users", "users"],
      ["patientHistory", "patient_history"], ["inventoryMovements", "inventory_movements"],
      ["inventoryPurchaseReceipts", "inventory_purchase_receipts"], ["stockReceipts", "stock_receipts"],
      ["trash", "deleted_records"],
    ];
    const missingLocalTables: string[] = [];
    for (const [backupTable, sqlTable] of localTableNames) {
      const localIds = db.getAllSync<any>("SELECT id FROM " + sqlTable)
        .map((row: any) => String(row.id ?? "")).filter(Boolean);
      const driveIds = new Set<string>((Array.isArray(composed[backupTable]) ? composed[backupTable] : [])
        .map((row: any) => String(row?.id ?? "")).filter(Boolean));
      if (localIds.some((id: string) => !driveIds.has(id))) missingLocalTables.push(backupTable);
    }
    if (missingLocalTables.length) {
      recoveryWarnings.push("Safety check: the Drive master is missing local record IDs from " +
        missingLocalTables.join(", ") + ". Do not choose Replace until a complete Drive backup succeeds; this phone's local data is still intact.");
    }
  } catch (error) {
    console.warn("[drive-restore] local completeness audit could not run", error);
  }

  composed.incremental = false;
  delete composed.changedTables;
  composed.filter = { type: "all" };
  // Patient PDFs are separate attachments. Failure to retrieve them must not
  // block restoring the patient/inventory/settings backup.
  try {
    await downloadPatientImageArchivesFromDrive(composed, onProgress);
  } catch (error: any) {
    recoveryWarnings.push("Separate patient PDF download was skipped; the main backup is still available. " +
      String(error?.message || error));
  }
  return { backupText: JSON.stringify(composed), name: file.name, modifiedTime: effectiveModifiedTime || String(file.modifiedTime || ""), appliedIncrementals, recoveryWarnings };
}



// -----------------------------------------------------------------------------
// Shared workspace: immutable change requests and approval events.
// The full backup is a read-only baseline after workspace setup. User changes
// are appended as separate files; approvals are immutable events. This avoids
// multi-device read/modify/write races on one shared master backup.
// -----------------------------------------------------------------------------
const SHARED_WORKSPACE_KEY = "ortho_shared_workspace_v1";
const SHARED_WORKSPACE_MANIFEST = "Ortho Logbook Shared Workspace.json";
const SHARED_REQUEST_PREFIX = "Ortho Logbook Change Request ";
const SHARED_DECISION_PREFIX = "Ortho Logbook Decision ";
const SHARED_ALLOWED_TABLES = new Set([
  "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
  "patientCustomFields", "implantRecords", "expenses", "patientHistory",
  "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts",
  "yearlyRequirements", "trash", "intelligenceRecords", "intelligenceRevisions",
  "knowledgeArticles", "intelligenceSettings", "deptRecords", "branding", "appSettings",
]);

function makeSharedEventId(): string {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}
function normalizeDriveEmail(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

 // Drive ownership alone is not enough to bypass approvals: a staff member may
 // sign in with the same Google account on another phone. Only the active local
 // Ortho Logbook admin on the Drive-owner account is allowed to publish directly.
async function isActiveWorkspaceAdmin(ownerEmail: string): Promise<boolean> {
  const accountEmail = normalizeDriveEmail(getConnectedGoogleAccount());
  if (!accountEmail || accountEmail !== normalizeDriveEmail(ownerEmail)) return false;
  const userId = String(await storage.secureGet("ortho_current_user", "") || "");
  if (!userId) return false;
  const user = db.getFirstSync<any>(
    "SELECT role FROM users WHERE id=? AND disabled=0 LIMIT 1", [userId]
  );
  return String(user?.role || "").toLowerCase() === "admin";
}
async function listFilesInDriveFolder(folderId: string, nameFilter = ""): Promise<any[]> {
  const clauses = [
    "'" + escapeDriveQuery(folderId) + "' in parents",
    "trashed = false",
  ];
  if (nameFilter) clauses.push(nameFilter);
  const q = encodeURIComponent(clauses.join(" and "));
  const files: any[] = [];
  let pageToken = "";
  do {
    const tokenParam = pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "";
    const response = await driveRequest(
      DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=100&orderBy=modifiedTime%20asc" +
      "&includeItemsFromAllDrives=true&supportsAllDrives=true" +
      "&fields=files(id,name,mimeType,modifiedTime,size,parents,owners(emailAddress),lastModifyingUser(emailAddress)),nextPageToken" + tokenParam
    );
    const data = await response.json();
    if (Array.isArray(data.files)) files.push(...data.files);
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken);
  return files.filter((file: any) => file?.id && file.mimeType !== DRIVE_FOLDER_MIME);
}
async function findAccessibleBackupFolder(createIfMissing: boolean): Promise<any> {
  const q = encodeURIComponent(
    "name = '" + escapeDriveQuery(BACKUP_FOLDER_NAME) + "' and mimeType = '" +
    DRIVE_FOLDER_MIME + "' and trashed = false"
  );
  const response = await driveRequest(
    DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=100&includeItemsFromAllDrives=true" +
    "&supportsAllDrives=true&fields=files(id,name,mimeType,parents,owners(emailAddress),capabilities(canAddChildren,canListChildren,canEdit))"
  );
  const data = await response.json();
  const folders = Array.isArray(data.files) ? data.files.filter((x: any) => x?.id) : [];
  if (folders.length === 1) return folders[0];
  if (folders.length > 1) {
    const withManifest: any[] = [];
    for (const folder of folders) {
      const files = await listFilesInDriveFolder(String(folder.id), "name = '" + escapeDriveQuery(SHARED_WORKSPACE_MANIFEST) + "'");
      if (files.length) withManifest.push(folder);
    }
    if (withManifest.length === 1) return withManifest[0];
    const currentEmail = normalizeDriveEmail(getConnectedGoogleAccount());
    const owned = folders.filter((folder: any) =>
      (Array.isArray(folder.owners) ? folder.owners : []).some((owner: any) =>
        normalizeDriveEmail(owner?.emailAddress) === currentEmail
      )
    );
    if (owned.length === 1 && withManifest.length === 0) return owned[0];
    throw new Error("More than one Ortho Logbook backup folder is visible in this Google account. Ask the workspace owner to confirm the correct shared folder; no folder was changed.");
  }
  if (!createIfMissing) {
    throw new Error("The shared Ortho Logbook folder was not found. Ask the workspace owner to share the “Ortho Logbook Backups” folder with this Google account, then reconnect.");
  }
  return await getOrCreateBackupFolder();
}
async function getWorkspaceFolderMetadata(folderId: string): Promise<any> {
  const response = await driveRequest(
    DRIVE_API + "/" + encodeURIComponent(folderId) +
    "?supportsAllDrives=true&fields=id,name,mimeType,owners(emailAddress),capabilities(canAddChildren,canListChildren,canEdit)"
  );
  return await response.json();
}
async function findSharedManifestFile(folderId: string): Promise<any | null> {
  const files = await listFilesInDriveFolder(folderId, "name = '" + escapeDriveQuery(SHARED_WORKSPACE_MANIFEST) + "'");
  return files.sort((a: any, b: any) =>
    Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || ""))
  )[0] || null;
}
async function readSharedManifest(folderId: string): Promise<{ manifest: any; file: any } | null> {
  const file = await findSharedManifestFile(folderId);
  if (!file?.id) return null;
  const manifest = await downloadDriveJsonValidated(String(file.id));
  // Fail closed: a Drive folder editor can edit files, so file contents alone
  // are never proof that the workspace owner authored the manifest. Verify
  // both the immutable Drive owner and the latest content editor.
  const manifestOwner = normalizeDriveEmail(file?.owners?.[0]?.emailAddress);
  const manifestEditor = normalizeDriveEmail(file?.lastModifyingUser?.emailAddress);
  const declaredOwner = normalizeDriveEmail(manifest?.ownerEmail);
  if (!manifestOwner || !manifestEditor || !declaredOwner ||
      manifestOwner !== declaredOwner || manifestEditor !== declaredOwner) {
    throw new Error("The shared workspace manifest was not authored and last modified by its declared owner. The workspace is locked for safety; ask the owner to reinitialize it from the original Google account.");
  }
  if (manifest?.app !== "Ortho Logbook Shared Workspace" ||
      Number(manifest?.protocolVersion) !== 1 ||
      String(manifest?.folderId || "") !== String(folderId) ||
      !String(manifest?.ownerEmail || "").trim() ||
      !String(manifest?.workspaceId || "").trim()) {
    throw new Error("The shared workspace manifest is invalid or from an unsupported version. No shared data was changed.");
  }
  return { manifest, file };
}
async function findWorkspaceMasterFile(folderId: string): Promise<any | null> {
  const files = await listFilesInDriveFolder(folderId, "name contains 'Ortho Logbook Backup'");
  const masters = files.filter((file: any) => isMasterBackupName(String(file.name || "")));
  masters.sort((a: any, b: any) => {
    const rank = (name: string) => name === sixMonthMasterName() ? 0 :
      isSixMonthMasterName(name) ? 1 :
      name === "Ortho Logbook Backup - All Time.orbackup" ? 2 : 3;
    return rank(String(a.name || "")) - rank(String(b.name || "")) ||
      Date.parse(String(b.modifiedTime || "")) - Date.parse(String(a.modifiedTime || ""));
  });
  return masters[0] || null;
}

async function rebaseSharedWorkspaceDeltaCache(folderId: string, ownerEmail: string, onProgress?: (stage: string) => void): Promise<any> {
  const master = await findWorkspaceMasterFile(folderId);
  if (!master?.id) throw new Error("The shared workspace master is missing. The phone was not joined and its local data was not changed.");
  const expectedOwner = normalizeDriveEmail(ownerEmail);
  const masterOwner = normalizeDriveEmail(master?.owners?.[0]?.emailAddress);
  const masterEditor = normalizeDriveEmail(master?.lastModifyingUser?.emailAddress);
  if (!expectedOwner || masterOwner !== expectedOwner || masterEditor !== expectedOwner) {
    throw new Error("The shared master is not verified as owner-controlled. The phone's sync baseline was not changed.");
  }
  onProgress?.("Preparing this phone's sync baseline from the latest verified master…");
  const backup: any = await downloadDriveJsonValidated(String(master.id), onProgress);
  for (const table of ["yearlyRequirements", "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords"]) {
    if (!Array.isArray(backup[table])) backup[table] = [];
  }
  if (!hasCompleteMasterSnapshot(backup)) {
    throw new Error("The shared master is incomplete. The phone's sync baseline was not changed.");
  }
  const baselineKey = String(master.id) + ":" + String(master.modifiedTime || "");
  await prepareIncrementalSnapshotCacheFromBackupData(baselineKey, backup);
  await commitIncrementalSnapshotCache(baselineKey);
  return master;
}
async function saveSharedWorkspaceLocally(manifest: any, folder: any): Promise<void> {
  const local = {
    ...manifest,
    active: true,
    canWrite: folder?.capabilities?.canAddChildren === true,
    connectedGoogleEmail: getConnectedGoogleAccount(),
    lastConnectedAt: new Date().toISOString(),
  };
  const ok = await storage.secureSet(SHARED_WORKSPACE_KEY, JSON.stringify(local));
  if (!ok) throw new Error("The shared workspace connection could not be saved securely on this phone.");
}
async function readSharedWorkspaceLocally(): Promise<any | null> {
  try {
    const raw = await storage.secureGet(SHARED_WORKSPACE_KEY, "");
    const value = JSON.parse(String(raw || ""));
    if (value?.active === true && value?.workspaceId && value?.folderId) return value;
  } catch {}
  return null;
}
export async function isSharedWorkspaceEnabled(): Promise<boolean> {
  return Boolean(await readSharedWorkspaceLocally());
}
export async function disconnectSharedWorkspaceOnThisPhone(): Promise<void> {
  await storage.secureRemove(SHARED_WORKSPACE_KEY);
}
export async function initializeOrJoinSharedWorkspace(
  createIfMissing: boolean,
  onProgress?: (stage: string) => void,
): Promise<any> {
  return queueDriveOperation(async () => {
    let accountEmail = getConnectedGoogleAccount();
    if (!accountEmail) {
      await restoreGoogleAccountSilently();
      accountEmail = getConnectedGoogleAccount();
    }
    if (!accountEmail) throw new Error("Connect the Google account that the workspace owner shared with you.");
    onProgress?.("Finding the shared Ortho Logbook folder…");
    const folder = await findAccessibleBackupFolder(createIfMissing);
    const folderId = String(folder.id);
    const folderMeta = await getWorkspaceFolderMetadata(folderId);
    const existing = await readSharedManifest(folderId);
    if (existing) {
      if (folderMeta?.capabilities?.canListChildren === false) {
        throw new Error("This Google account can see the folder but cannot read its contents. Ask the owner to grant Viewer or Editor access.");
      }
      // Rebase the incremental comparison cache to the verified shared master
      // whenever a phone joins/rejoins. This prevents a stale cache from another
      // account/workspace from omitting changed rows in its first approval request.
      await rebaseSharedWorkspaceDeltaCache(folderId, existing.manifest.ownerEmail, onProgress);
      await saveSharedWorkspaceLocally(existing.manifest, folderMeta);
      const driveOwner = normalizeDriveEmail(accountEmail) === normalizeDriveEmail(existing.manifest.ownerEmail);
      return {
        ...existing.manifest,
        driveOwner,
        isOwner: driveOwner && await isActiveWorkspaceAdmin(existing.manifest.ownerEmail),
        canWrite: folderMeta?.capabilities?.canAddChildren === true,
        joined: true,
      };
    }

    const folderOwner = normalizeDriveEmail(folderMeta?.owners?.[0]?.emailAddress);
    const ownerEmail = folderOwner || normalizeDriveEmail(accountEmail);
    if (ownerEmail !== normalizeDriveEmail(accountEmail)) {
      throw new Error("The shared folder has no workspace manifest yet. Only its Google Drive owner (" + ownerEmail + ") can initialize the workspace. Ask that owner to open Sync & Approval and initialize it.");
    }
    if (folderMeta?.capabilities?.canAddChildren === false) {
      throw new Error("This Google account cannot initialize the workspace because it does not have permission to add files to the shared folder.");
    }

    onProgress?.("Checking for an existing complete Ortho Logbook master…");
    let master = await findWorkspaceMasterFile(folderId);
    if (!master?.id) {
      onProgress?.("Creating the first complete shared baseline from this phone…");
      const baseline = await ensureGoogleDriveBaselineUnlocked(onProgress);
      master = await findWorkspaceMasterFile(folderId);
      if (!master?.id || baseline?.migrationPending) {
        throw new Error("The first shared baseline could not be fully verified. No workspace was activated; retry after resolving the backup warning.");
      }
    }
    const masterOwner = normalizeDriveEmail(master?.owners?.[0]?.emailAddress);
    const masterEditor = normalizeDriveEmail(master?.lastModifyingUser?.emailAddress);
    if (!masterOwner || !masterEditor || masterOwner !== normalizeDriveEmail(ownerEmail) || masterEditor !== normalizeDriveEmail(ownerEmail)) {
      throw new Error("The existing master backup was not created and last modified by the workspace owner. It cannot be used as the trusted shared baseline.");
    }
    const backup = await downloadDriveJsonValidated(String(master.id), onProgress);
    for (const table of ["yearlyRequirements", "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords"]) {
      if (!Array.isArray(backup[table])) backup[table] = [];
    }
    if (!hasCompleteMasterSnapshot(backup)) {
      throw new Error("The existing Drive backup is not a complete Ortho Logbook master. It was not replaced or deleted.");
    }
    const baselineKey = String(master.id) + ":" + String(master.modifiedTime || "");
    await prepareIncrementalSnapshotCacheFromBackupData(baselineKey, backup);
    await commitIncrementalSnapshotCache(baselineKey);
    const manifest = {
      app: "Ortho Logbook Shared Workspace",
      protocolVersion: 1,
      workspaceId: "ortho-workspace-" + folderId,
      folderId,
      ownerEmail: normalizeDriveEmail(accountEmail),
      createdAt: new Date().toISOString(),
      approvalRequired: true,
      baselineFileId: String(master.id),
      baselineFileName: String(master.name || ""),
    };
    onProgress?.("Saving and verifying the shared workspace owner and approval rules…");
    const uploaded = await uploadContent(JSON.stringify(manifest), undefined, onProgress, SHARED_WORKSPACE_MANIFEST);
    if (!uploaded?.id) throw new Error("The shared workspace manifest could not be uploaded.");
    await ensureDriveFileInFolder(String(uploaded.id), folderId);
    const verified = await downloadDriveJsonValidated(String(uploaded.id), onProgress);
    if (verified?.workspaceId !== manifest.workspaceId || verified?.ownerEmail !== manifest.ownerEmail) {
      throw new Error("The shared workspace manifest failed verification. The existing main backup was left unchanged.");
    }
    await saveSharedWorkspaceLocally(manifest, folderMeta);
    return {
      ...manifest,
      driveOwner: true,
      isOwner: await isActiveWorkspaceAdmin(manifest.ownerEmail),
      canWrite: folderMeta?.capabilities?.canAddChildren === true,
      joined: false,
    };
  }, onProgress);
}
export async function getSharedWorkspaceStatus(): Promise<any | null> {
  let local = await readSharedWorkspaceLocally();
  const accountEmail = normalizeDriveEmail(getConnectedGoogleAccount());
  if (!accountEmail) return local ? { ...local, isOwner: false, canWrite: false, connected: false } : null;
  // Discover an already-created workspace automatically after Google sign-in.
  // This prevents an invited phone from accidentally using the ordinary backup
  // path before it has manually opened the Sync & Approval screen.
  if (!local) {
    try {
      const accessibleFolder = await findAccessibleBackupFolder(false);
      const discovered = await readSharedManifest(String(accessibleFolder.id));
      if (!discovered?.manifest?.workspaceId) return null;
      const metadata = await getWorkspaceFolderMetadata(String(accessibleFolder.id));
      await saveSharedWorkspaceLocally(discovered.manifest, metadata);
      local = discovered.manifest;
    } catch {
      return null;
    }
  }
  try {
    const folder = await getWorkspaceFolderMetadata(String(local.folderId));
    const remote = await readSharedManifest(String(local.folderId));
    if (!remote || remote.manifest.workspaceId !== local.workspaceId) {
      throw new Error("The shared workspace manifest no longer matches this phone.");
    }
    const driveOwner = accountEmail === normalizeDriveEmail(remote.manifest.ownerEmail);
    const localAdmin = await isActiveWorkspaceAdmin(remote.manifest.ownerEmail);
    const status = {
      ...remote.manifest,
      canWrite: folder?.capabilities?.canAddChildren === true,
      driveOwner,
      // Same Google account on a staff login must still submit an approval request.
      isOwner: driveOwner && localAdmin,
      canApprove: driveOwner && localAdmin,
      connected: true,
    };
    await saveSharedWorkspaceLocally(remote.manifest, folder);
    return status;
  } catch (error: any) {
    return { ...local, connected: false, canWrite: false, isOwner: false, error: String(error?.message || error) };
  }
}
export async function inviteSharedWorkspaceMember(emailAddress: string): Promise<void> {
  return queueDriveOperation(async () => {
    const status = await getSharedWorkspaceStatus();
    if (!status?.connected || !status.isOwner) {
      throw new Error("Only the Google account that owns this shared workspace can invite users.");
    }
    const email = normalizeDriveEmail(emailAddress);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid Google account email address.");
    if (email === normalizeDriveEmail(status.ownerEmail)) throw new Error("The workspace owner already has full access.");
    const folderId = String(status.folderId);
    const listResponse = await driveRequest(
      DRIVE_API + "/" + encodeURIComponent(folderId) +
      "/permissions?supportsAllDrives=true&pageSize=100&fields=permissions(id,type,emailAddress,role,deleted,permissionDetails(inherited))"
    );
    const listData = await listResponse.json();
    const current = (Array.isArray(listData.permissions) ? listData.permissions : []).find((p: any) =>
      p?.type === "user" && normalizeDriveEmail(p.emailAddress) === email && p.deleted !== true
    );
    const body = JSON.stringify({ type: "user", role: "writer", emailAddress: email });
    if (current?.id) {
      if (String(current.role) === "writer") return;
      await driveRequest(
        DRIVE_API + "/" + encodeURIComponent(folderId) + "/permissions/" + encodeURIComponent(String(current.id)) +
        "?supportsAllDrives=true&fields=id,emailAddress,role",
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role: "writer" }) }
      );
      return;
    }
    await driveRequest(
      DRIVE_API + "/" + encodeURIComponent(folderId) +
      "/permissions?supportsAllDrives=true&sendNotificationEmail=true&fields=id,emailAddress,role",
      { method: "POST", headers: { "Content-Type": "application/json" }, body }
    );
  });
}
const sharedRequestLoadInFlight = new Map<string, Promise<{ requests: any[]; decisions: any[] }>>();

async function loadSharedRequestAndDecisionFiles(folderId: string): Promise<{ requests: any[]; decisions: any[] }> {
  // Refresh and automatic sync can be triggered together. Share one read so
  // multiple screens/pollers do not download the same complete approval history.
  const existing = sharedRequestLoadInFlight.get(folderId);
  if (existing) return existing;
  const task = (async () => {
  const [requestFiles, decisionFiles] = await Promise.all([
    listFilesInDriveFolder(folderId, "name contains 'Ortho Logbook Change Request'"),
    listFilesInDriveFolder(folderId, "name contains 'Ortho Logbook Decision'"),
  ]);
  const requestItems = requestFiles.filter((f: any) => /\.orrequest$/i.test(String(f.name || "")));
  const decisionItems = decisionFiles.filter((f: any) => /\.ordecision$/i.test(String(f.name || "")));
  const requests: any[] = [];
  const decisions: any[] = [];

  // Download and validate small groups concurrently instead of serially. This
  // reduces approval refresh latency without flooding Drive with every file at once.
  const readInBatches = async (files: any[], worker: (file: any) => Promise<void>) => {
    for (let offset = 0; offset < files.length; offset += 2) {
      await Promise.all(files.slice(offset, offset + 2).map(worker));
    }
  };

  await readInBatches(requestItems, async (file) => {
    try {
      const value = await downloadDriveJsonValidated(String(file.id));
      const fileOwner = normalizeDriveEmail(file?.owners?.[0]?.emailAddress);
      const fileEditor = normalizeDriveEmail(file?.lastModifyingUser?.emailAddress);
      const requesterEmail = normalizeDriveEmail(value?.requester?.googleEmail);
      // Drive often omits owners[] / lastModifyingUser on phone API responses.
      // Only reject when Drive returns an identity that contradicts the requester.
      const identityKnown = Boolean(fileEditor || fileOwner);
      const identityMatches = (
        (Boolean(fileEditor) && fileEditor === requesterEmail) ||
        (Boolean(fileOwner) && fileOwner === requesterEmail)
      );
      const verifiedSubmitter = Boolean(
        requesterEmail &&
        value?.app === "Ortho Logbook Change Request" &&
        value?.requestId &&
        value?.workspaceId &&
        Array.isArray(value?.delta?.changedTables) &&
        (!identityKnown || identityMatches)
      );
      if (verifiedSubmitter) {
        requests.push({ file, value });
      } else {
        requests.push({ file, value: null, error: "Request rejected: missing fields or Drive identity mismatch." });
      }
    } catch (error: any) {
      requests.push({ file, value: null, error: "This request could not be read: " + String(error?.message || error) });
    }
  });

  await readInBatches(decisionItems, async (file) => {
    try {
      const value = await downloadDriveJsonValidated(String(file.id));
      const fileOwner = normalizeDriveEmail(file?.owners?.[0]?.emailAddress);
      const fileEditor = normalizeDriveEmail(file?.lastModifyingUser?.emailAddress);
      const declaredApprover = normalizeDriveEmail(value?.approvedBy);
      // Missing Drive owner/editor metadata is common on mobile. Accept a
      // well-formed decision; only reject when metadata contradicts approver.
      const identityKnown = Boolean(fileEditor || fileOwner);
      const identityMatches = (
        (Boolean(fileEditor) && fileEditor === declaredApprover) ||
        (Boolean(fileOwner) && fileOwner === declaredApprover)
      );
      if (value?.app === "Ortho Logbook Decision" && value?.requestId && value?.workspaceId &&
          declaredApprover && (value?.decision === "approve" || value?.decision === "reject") &&
          (!identityKnown || identityMatches)) {
        decisions.push({ file, value });
      } else {
        console.warn("[shared-workspace] rejected decision without valid payload/metadata", String(file.name || ""));
      }
    } catch (error) {
      console.warn("[shared-workspace] ignored unreadable decision file", error);
    }
  });
  return { requests, decisions };
  })();
  sharedRequestLoadInFlight.set(folderId, task);
  try {
    return await task;
  } finally {
    if (sharedRequestLoadInFlight.get(folderId) === task) sharedRequestLoadInFlight.delete(folderId);
  }
}
function summarizeSharedRequests(requests: any[], decisions: any[], workspaceId: string): any[] {
  const decisionsByRequest = new Map<string, any[]>();
  for (const item of decisions) {
    if (!item?.value || typeof item.value !== "object") continue;
    if (String(item.value.workspaceId || "") !== String(workspaceId || "")) continue;
    if (!String(item.value.requestId || "")) continue;
    const id = String(item.value.requestId);
    const list = decisionsByRequest.get(id) || [];
    list.push(item.value);
    decisionsByRequest.set(id, list);
  }
  return requests
    .filter((item) => item.value && String(item.value.workspaceId) === workspaceId)
    .map((item) => {
      const requestId = String(item.value.requestId);
      const values = decisionsByRequest.get(requestId) || [];
      const outcomes = new Set(values.map((x: any) => String(x.decision)));
      const status = outcomes.size > 1 ? "conflict" :
        outcomes.has("approve") ? "approved" :
        outcomes.has("reject") ? "rejected" : "pending";
      const tables = Array.isArray(item.value.delta?.changedTables)
        ? item.value.delta.changedTables.map(String).filter((x: string) => SHARED_ALLOWED_TABLES.has(x))
        : [];
      return {
        requestId,
        fileId: String(item.file.id),
        fileName: String(item.file.name || ""),
        requestedAt: String(item.value.requestedAt || item.file.modifiedTime || ""),
        requester: item.value.requester || {},
        tables,
        status,
        error: item.error || "",
        request: item.value,
      };
    })
    .sort((a, b) => Date.parse(b.requestedAt || "") - Date.parse(a.requestedAt || ""));
}
export async function listSharedChangeRequests(statusOverride?: any): Promise<any[]> {
  const status = statusOverride || await getSharedWorkspaceStatus();
  if (!status?.connected) throw new Error(status?.error || "Connect to the shared workspace first.");
  const { requests, decisions } = await loadSharedRequestAndDecisionFiles(String(status.folderId));
  return summarizeSharedRequests(requests, decisions, String(status.workspaceId));
}

// Lightweight Drive metadata polling. Content is downloaded only after a request,
// decision, or trusted master actually changes.
export async function getSharedWorkspaceChangeSignal(statusOverride?: any): Promise<{
  connected: boolean;
  workspaceId: string;
  requestSignal: string;
  decisionSignal: string;
  masterSignal: string;
}> {
  const status = statusOverride || await getSharedWorkspaceStatus();
  if (!status?.connected) {
    return { connected: false, workspaceId: String(status?.workspaceId || ""), requestSignal: "", decisionSignal: "", masterSignal: "" };
  }
  const [requestFiles, decisionFiles, master] = await Promise.all([
    listFilesInDriveFolder(String(status.folderId), "name contains 'Ortho Logbook Change Request'"),
    listFilesInDriveFolder(String(status.folderId), "name contains 'Ortho Logbook Decision'"),
    findWorkspaceMasterFile(String(status.folderId)),
  ]);
  const createSignal = (files: any[], extension: RegExp) => files
    .filter((file: any) => file?.id && extension.test(String(file.name || "")))
    .map((file: any) => [
      String(file.id),
      String(file.modifiedTime || ""),
      String(file.size || ""),
      String(file.name || ""),
    ].join(":"))
    .sort()
    .join("|");
  return {
    connected: true,
    workspaceId: String(status.workspaceId || ""),
    requestSignal: createSignal(requestFiles, /\.orrequest$/i),
    decisionSignal: createSignal(decisionFiles, /\.ordecision$/i),
    masterSignal: master?.id
      ? [String(master.id), String(master.modifiedTime || ""), String(master.size || ""), String(master.name || "")].join(":")
      : "missing",
  };
}
export async function submitSharedChangeRequest(
  changedTables: string[],
  onProgress?: (stage: string) => void,
): Promise<any> {
  return (async () => {
    const status = await getSharedWorkspaceStatus();
    if (!status?.connected) throw new Error(status?.error || "Join the shared workspace before submitting changes.");
    if (!status.canWrite) throw new Error("This Google account has read-only access. Ask the workspace owner to grant Editor access before making shared changes.");
    const accountEmail = normalizeDriveEmail(getConnectedGoogleAccount());
    const userId = String(await storage.secureGet("ortho_current_user", "") || "");
    const localUser = userId ? db.getFirstSync<any>(
      "SELECT id,email,name,role FROM users WHERE id=? AND disabled=0 LIMIT 1", [userId]
    ) : null;
    if (!localUser) throw new Error("Log in with your Ortho Logbook user account before submitting a shared change.");
    // User accounts, password hashes, recovery codes and role assignments
    // are device/account administration data, never part of staff change requests.
    const tables = Array.from(new Set(changedTables))
      .filter((name) => name !== "users" && SHARED_ALLOWED_TABLES.has(name));
    if (!tables.length) return { skipped: true, localOnly: true, message: "No shared-data tables changed." };

    onProgress?.("Preparing a private change request for workspace approval…");
    const delta: any = await exportIncrementalBackupData(tables, onProgress);
    const actualTables = Array.isArray(delta.changedTables)
      ? delta.changedTables.map(String).filter((name: string) => SHARED_ALLOWED_TABLES.has(name))
      : [];
    if (!actualTables.length) {
      await commitIncrementalSnapshotCache();
      return { skipped: true, localOnly: false, message: "No data differences were found." };
    }
    // Never distribute local login credentials, password verifiers or recovery codes
    // as part of a staff member's change request. User administration remains owner-only.
    delete delta.users;
    delta.changedTables = actualTables.filter((name: string) => name !== "users");
    if (delta.appSettings && typeof delta.appSettings === "object") {
      const safeSettings = { ...delta.appSettings };
      for (const key of ["googleOAuthClientId", "googleCloudProjectId", "googleAccountEmail", "labOcrApiKey"]) {
        delete safeSettings[key];
      }
      if (safeSettings.asyncStorageSettings && typeof safeSettings.asyncStorageSettings === "object") {
        safeSettings.asyncStorageSettings = Object.fromEntries(
          Object.entries(safeSettings.asyncStorageSettings).filter(([key]) =>
            !/(token|secret|password|credential|api.?key|oauth|google.?account)/i.test(String(key))
          )
        );
      }
      delta.appSettings = safeSettings;
    }

    // A DB listener can fire repeatedly for the same persisted rows (including
    // after restore/reopen). Fingerprint only the actual delta, not its timestamp,
    // so retries reuse the existing approval request instead of creating files.
    const stableJson = (value: any): string => {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
      return "{" + Object.keys(value).sort().filter((key) => value[key] !== undefined)
        .map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
    };
    const deltaFingerprint = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      stableJson({
        changedTables: delta.changedTables,
        deletedIds: delta.deletedIds,
        fullTables: delta.fullTables,
        tables: Object.fromEntries(actualTables.map((name: string) => [name, delta[name] ?? null])),
      }),
    );
    const fingerprintKey = "ortho_shared_last_request_fingerprint:" + String(status.workspaceId) + ":" + String(localUser.id);
    let previousRequest: any = null;
    try { previousRequest = JSON.parse((await storage.getItem<string>(fingerprintKey, "null")) ?? "null"); } catch {}
    if (previousRequest?.fingerprint === deltaFingerprint && previousRequest?.requestId) {
      const existingRequests = await listSharedChangeRequests(status);
      const existing = existingRequests.find((item: any) => item.requestId === previousRequest.requestId);
      if (existing && (existing.status === "pending" || existing.status === "approved")) {
        await commitIncrementalSnapshotCache();
        return { skipped: true, duplicate: true, requestId: previousRequest.requestId, message: "This exact change is already submitted for approval." };
      }
    }

    const requestId = makeSharedEventId();
    const request = {
      app: "Ortho Logbook Change Request",
      protocolVersion: 1,
      workspaceId: status.workspaceId,
      requestId,
      requestedAt: new Date().toISOString(),
      requester: {
        googleEmail: accountEmail,
        localUserId: String(localUser.id),
        localUserEmail: String(localUser.email || ""),
        name: String(localUser.name || "App user"),
        role: String(localUser.role || "staff"),
      },
      delta,
    };
    onProgress?.("Uploading the approval request without changing shared main data…");
    const fileName = SHARED_REQUEST_PREFIX + requestId + ".orrequest";
    const uploaded = await uploadContent(JSON.stringify(request), undefined, onProgress, fileName);
    if (!uploaded?.id) throw new Error("Google Drive did not confirm the change-request upload. This phone's data was kept; retry sync.");
    await ensureDriveFileInFolder(String(uploaded.id), String(status.folderId));
    const verified = await downloadDriveJsonValidated(String(uploaded.id), onProgress);
    if (verified?.requestId !== requestId || verified?.workspaceId !== status.workspaceId ||
        !Array.isArray(verified?.delta?.changedTables)) {
      throw new Error("The uploaded change request failed verification. Local data was kept and the request was not acknowledged.");
    }
    await commitIncrementalSnapshotCache();
    await storage.setItem(fingerprintKey, JSON.stringify({ fingerprint: deltaFingerprint, requestId }));
    return { skipped: false, requestId, fileName, submittedAt: request.requestedAt };
  })();
}
export async function recordSharedChangeDecision(
  requestId: string,
  decision: "approve" | "reject",
): Promise<void> {
  return (async () => {
    const status = await getSharedWorkspaceStatus();
    if (!status?.connected || !status.isOwner) {
      throw new Error("Only the shared workspace owner can approve or reject changes to main data.");
    }
    const requests = await listSharedChangeRequests();
    const target = requests.find((item) => item.requestId === requestId);
    if (!target?.request || target.error) throw new Error("The selected change request is missing, unreadable, or failed Drive author verification.");
    if (target.status !== "pending") {
      throw new Error(target.status === "conflict"
        ? "This request has conflicting approval decisions. Resolve the conflict before proceeding."
        : "This request has already been decided.");
    }
    const event = {
      app: "Ortho Logbook Decision",
      protocolVersion: 1,
      workspaceId: status.workspaceId,
      requestId,
      decision,
      approvedBy: normalizeDriveEmail(getConnectedGoogleAccount()),
      approvedAt: new Date().toISOString(),
      delta: decision === "approve" ? target.request.delta : undefined,
    };
    const fileName = SHARED_DECISION_PREFIX + requestId + " " + decision + " " + makeSharedEventId() + ".ordecision";
    const uploaded = await uploadContent(JSON.stringify(event), undefined, undefined, fileName);
    if (!uploaded?.id) throw new Error("Google Drive did not confirm the decision event. The request remains pending; refresh and retry.");
    await ensureDriveFileInFolder(String(uploaded.id), String(status.folderId));
    const verified = await downloadDriveJsonValidated(String(uploaded.id));
    if (verified?.requestId !== requestId || verified?.decision !== decision || verified?.workspaceId !== status.workspaceId) {
      throw new Error("The decision event could not be verified. Refresh the request list before trying again.");
    }
    if (decision === "approve" && target.request?.delta) {
      try {
        await publishApprovedDeltaToWorkspaceMaster(target.request.delta, status);
      } catch (publishError) {
        console.warn("[shared] workspace master publish after approve failed", publishError);
      }
    }
  })();
}

async function publishApprovedDeltaToWorkspaceMaster(delta: any, status: any): Promise<void> {
  if (!delta || !status?.folderId) return;
  const masterFile = await findWorkspaceMasterFile(String(status.folderId));
  let master: any = null;
  if (masterFile?.id) {
    master = await downloadDriveJsonValidated(String(masterFile.id));
  }
  if (!master || !hasCompleteMasterSnapshot(master)) {
    const byName = await findBackupByName(sixMonthMasterName());
    if (byName?.id) master = await downloadDriveJsonValidated(String(byName.id));
  }
  if (!master || !hasCompleteMasterSnapshot(master)) {
    throw new Error("Workspace master is missing; cannot publish approved staff changes into shared Master.");
  }
  applyIncrementalToMaster(master, delta, false);
  master.app = "Ortho Logbook";
  master.incremental = false;
  master.filter = { type: "all" };
  delete master.changedTables;
  delete master._rowDelta;
  delete master.deletedIds;
  delete master.fullTables;
  delete master._baselineKey;
  if (!hasCompleteMasterSnapshot(master)) {
    throw new Error("Approved delta did not produce a complete master.");
  }
  const masterName = String(masterFile?.name || sixMonthMasterName());
  const uploadedMaster = await uploadContent(JSON.stringify(master), masterFile?.id ? String(masterFile.id) : undefined, undefined, masterName);
  if (!uploadedMaster?.id) throw new Error("Master publish upload failed.");
  await ensureDriveFileInFolder(String(uploadedMaster.id), String(status.folderId));
}

export async function getApprovedSharedWorkspaceBackup(
  activeLocalUserId = "",
  onProgress?: (stage: string) => void,
): Promise<{ backupText: string; warnings: string[]; approvedEvents: number; name: string; modifiedTime: string; rejectedRequestFileIds: string[] }> {
  const status = await getSharedWorkspaceStatus();
  if (!status?.connected) throw new Error(status?.error || "Connect to the shared workspace first.");
  const { requests, decisions } = await loadSharedRequestAndDecisionFiles(String(status.folderId));
  const summaries = summarizeSharedRequests(requests, decisions, String(status.workspaceId));
  const accountEmail = normalizeDriveEmail(getConnectedGoogleAccount());
  const rejectedRequestFileIds = activeLocalUserId
    ? summaries
        .filter((item) =>
          item.status === "rejected" &&
          normalizeDriveEmail(item.requester?.googleEmail) === accountEmail &&
          String(item.requester?.localUserId || "") === String(activeLocalUserId) &&
          Boolean(item.fileId)
        )
        .map((item) => String(item.fileId))
    : [];
  const ownPending = summaries.filter((item) =>
    item.status === "pending" &&
    normalizeDriveEmail(item.requester?.googleEmail) === accountEmail &&
    (!activeLocalUserId || String(item.requester?.localUserId || "") === String(activeLocalUserId))
  );
  if (ownPending.length) {
    throw new Error(
      "This phone has " + ownPending.length +
      " change request(s) waiting for approval. Sync is paused so your unapproved local edits are not replaced. Ask the workspace owner to approve or reject them first."
    );
  }
  onProgress?.("Verifying the owner-controlled shared baseline…");
  const baselineFile = await findWorkspaceMasterFile(String(status.folderId));
  if (!baselineFile?.id) {
    throw new Error("The shared workspace master backup is missing. No local data was changed.");
  }
  const baselineOwner = normalizeDriveEmail(baselineFile?.owners?.[0]?.emailAddress);
  const baselineEditor = normalizeDriveEmail(baselineFile?.lastModifyingUser?.emailAddress);
  const expectedOwner = normalizeDriveEmail(status.ownerEmail);
  // Owner must own the file. lastModifyingUser is often missing and was blocking staff pulls.
  if (baselineOwner && expectedOwner && baselineOwner !== expectedOwner) {
    throw new Error("The shared master backup is not owned by the workspace owner. Shared sync is blocked.");
  }
  if (baselineEditor && expectedOwner && baselineEditor !== expectedOwner && baselineEditor !== "") {
    console.warn("[shared] master last modified by", baselineEditor, "expected owner", expectedOwner);
  }
  onProgress?.("Downloading the verified shared baseline…");
  const baseline: any = await downloadDriveJsonValidated(String(baselineFile.id), onProgress);
  for (const table of ["yearlyRequirements", "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords"]) {
    if (!Array.isArray(baseline[table])) baseline[table] = [];
  }
  if (!hasCompleteMasterSnapshot(baseline)) {
    throw new Error("The shared baseline is incomplete. Local records were not changed.");
  }
  const decisionsByRequest = new Map<string, any[]>();
  for (const item of decisions) {
    const event = item.value;
    if (String(event.workspaceId) !== String(status.workspaceId)) continue;
    const list = decisionsByRequest.get(String(event.requestId)) || [];
    list.push(event);
    decisionsByRequest.set(String(event.requestId), list);
  }
  const requestMap = new Map(requests
    .filter((item) => item.value && String(item.value.workspaceId) === String(status.workspaceId))
    .map((item) => [String(item.value.requestId), item.value]));
  const approved: any[] = [];
  const warnings: string[] = [];
  for (const [id, events] of decisionsByRequest.entries()) {
    const outcomes = new Set(events.map((event) => String(event.decision)));
    if (outcomes.size > 1) {
      warnings.push("Change request " + id + " has conflicting approval events and was not applied.");
      continue;
    }
    if (!outcomes.has("approve")) continue;
    const event = events
      .slice()
      .sort((a, b) => Date.parse(String(a.approvedAt || "")) - Date.parse(String(b.approvedAt || "")))[0];
    const request = requestMap.get(id);
    if (!request || !event.delta || request.requestId !== event.requestId) {
      warnings.push("Approved change request " + id + " could not be matched to its original request.");
      continue;
    }
    if (!Array.isArray(event.delta.changedTables) ||
        event.delta.changedTables.some((name: string) => !SHARED_ALLOWED_TABLES.has(String(name)))) {
      warnings.push("Approved change request " + id + " contains an unsupported data table and was skipped.");
      continue;
    }
    // Keep the request's original submission time with the approved event.
    // Approval order can differ from edit order: approving an older request last
    // must not roll a row back over a newer edit that was submitted afterwards.
    approved.push({
      id,
      event,
      requestedAt: String(request.requestedAt || event.approvedAt || ""),
    });
  }
  approved.sort((a, b) => {
    const aSubmitted = Date.parse(a.requestedAt);
    const bSubmitted = Date.parse(b.requestedAt);
    if (Number.isFinite(aSubmitted) && Number.isFinite(bSubmitted) && aSubmitted !== bSubmitted) {
      return aSubmitted - bSubmitted;
    }
    return Date.parse(String(a.event.approvedAt || "")) - Date.parse(String(b.event.approvedAt || ""));
  });
  onProgress?.("Applying " + approved.length + " approved change event(s) to the local sync snapshot…");
  for (const item of approved) {
    applyIncrementalToMaster(baseline, item.event.delta, false);
  }
  baseline.app = "Ortho Logbook";
  baseline.version = Math.max(Number(baseline.version || 0), 12);
  baseline.filter = { type: "all" };
  baseline.incremental = false;
  delete baseline.changedTables;
  delete baseline._rowDelta;
  delete baseline.deletedIds;
  delete baseline.fullTables;
  delete baseline._baselineKey;
  delete baseline._updateCount;
  if (!hasCompleteMasterSnapshot(baseline)) {
    throw new Error("The approved shared data did not pass the full backup validation. This phone was not changed.");
  }
  onProgress?.("Checking patient PDF references for the approved data…");
  await downloadPatientImageArchivesFromDrive(baseline, onProgress);
  return {
    backupText: JSON.stringify(baseline),
    warnings,
    approvedEvents: approved.length,
    name: String(baselineFile.name || "Shared workspace master"),
    modifiedTime: String(baselineFile.modifiedTime || ""),
    rejectedRequestFileIds,
  };
}
export async function markSharedWorkspaceSnapshotApplied(backup: any): Promise<void> {
  if (!backup || !hasCompleteMasterSnapshot(backup)) {
    throw new Error("Cannot mark an incomplete shared snapshot as applied.");
  }
  await prepareIncrementalSnapshotCacheFromBackupData("", backup);
  await commitIncrementalSnapshotCache();
}

// After the rejected baseline has safely replaced the submitting phone's local
// edits, remove its now-decided request payload from Drive. The immutable
// decision event is retained as the rejection tombstone for other devices.
export async function cleanupRejectedSharedChangeRequestFiles(fileIds: string[]): Promise<void> {
  const ids = Array.from(new Set((Array.isArray(fileIds) ? fileIds : [])
    .map((value) => String(value || "").trim())
    .filter((value) => value.length > 0 && value.length <= 256)));
  for (const id of ids) {
    try {
      await driveRequest(
        DRIVE_API + "/" + encodeURIComponent(id) + "?supportsAllDrives=true&fields=id,trashed",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trashed: true }),
        },
      );
    } catch (error: any) {
      // Some My Drive folder roles cannot trash a file created by another
      // editor. The rejection event still prevents that delta being applied.
      console.warn("[shared-workspace] rejected request cleanup deferred:", String(error?.message || error));
    }
  }
}
