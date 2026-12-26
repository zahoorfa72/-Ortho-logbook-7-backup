import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import {
  mobileBarSlotDue, nextPktHourInstant, renderMobileBarCaption,
  type PendingNoteSettings,
} from "@/src/department/dept-logic";

// Mobile notification bar for undone operation notes (1.6.84).
// - New APK includes expo-notifications: alerts are SCHEDULED locally
//   for 1pm + 8pm Pakistan time and fire in the phone notification
//   bar even when the app is closed (after one open + permission).
// - Old APK (OTA only) has no native module: require fails safely,
//   in-app popup/bar still work; no crash, no false claim.
// - Web: system notification fires at the slot while a tab/shortcut
//   is open and permission is granted; closed browser = nothing
//   (no Web Push server), stated honestly in setup.
// - Admin manual send: synced dept_record; recipient device shows it
//   in the bar on background sync / next open, exactly once per id.
const KEY = "ortho.opnote-bar-day";
const SLOT_KEY = "ortho.mobile-bar-slot-shown";
const MANUAL_KEY = "ortho.mobile-bar-manual-shown";
export const MOBILE_BAR_CHANNEL = "operation-notes";

export async function operationNoteBarDueToday(now = new Date()): Promise<boolean> {
  try {
    const day = now.toISOString().slice(0, 10);
    return (await AsyncStorage.getItem(KEY)) !== day;
  } catch { return true; }
}

export async function markOperationNoteBarShown(now = new Date()): Promise<void> {
  try { await AsyncStorage.setItem(KEY, now.toISOString().slice(0, 10)); } catch {}
}

/** Native module only exists in the new APK; old OTA builds get null. */
let nativeCache: any | undefined;
function nativeNotifications(): any | null {
  if (Platform.OS === "web") return null;
  if (nativeCache !== undefined) return nativeCache;
  try {
    // CRASH FIX 1.6.85: on the old APK (OTA only) the native module is
    // absent. Evaluating the expo-notifications JS graph there calls
    // requireNativeModule at module top level for ~13 modules and the
    // app closed immediately on open (user report 2026-12-26, 1.6.84).
    // Probe with requireOptionalNativeModule FIRST: it returns null
    // without evaluating the package, so old phones never load it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require("expo-modules-core");
    const probe = core?.requireOptionalNativeModule?.("ExpoNotificationScheduler");
    if (!probe) { nativeCache = null; return nativeCache; }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    nativeCache = require("expo-notifications");
    try {
      nativeCache.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true, shouldShowList: true,
          shouldPlaySound: false, shouldSetBadge: false,
        }),
      });
    } catch {}
  } catch { nativeCache = null; }
  return nativeCache;
}

export function hasNativeMobileBar(): boolean {
  return Platform.OS === "web" || !!nativeNotifications();
}

async function ensureChannel(N: any): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await N.setNotificationChannelAsync(MOBILE_BAR_CHANNEL, {
      name: "Operation notes",
      importance: N.AndroidImportance?.HIGH ?? 4,
      vibrationPattern: [0, 250, 250, 250],
    });
  } catch {}
}

export async function mobileBarPermissionStatus(): Promise<string> {
  if (Platform.OS === "web") {
    try {
      const N: any = (globalThis as any).Notification;
      return N ? String(N.permission) : "unsupported";
    } catch { return "unsupported"; }
  }
  const N = nativeNotifications();
  if (!N) return "needs-new-apk";
  try {
    const p = await N.getPermissionsAsync();
    return p?.granted ? "granted" : String(p?.status || "undetermined");
  } catch { return "undetermined"; }
}

export async function requestMobileBarPermission(): Promise<string> {
  if (Platform.OS === "web") {
    try {
      const N: any = (globalThis as any).Notification;
      if (!N) return "unsupported";
      return String(await N.requestPermission());
    } catch { return "unsupported"; }
  }
  const N = nativeNotifications();
  if (!N) return "needs-new-apk";
  try {
    await ensureChannel(N);
    const p = await N.requestPermissionsAsync();
    return p?.granted ? "granted" : String(p?.status || "denied");
  } catch { return "denied"; }
}

/** Show one notification in the mobile bar / web system tray now. */
export async function showMobileBarNotification(
  title: string, body: string, tag: string,
): Promise<boolean> {
  if (Platform.OS === "web") {
    try {
      const N: any = (globalThis as any).Notification;
      if (!N || N.permission !== "granted") return false;
      const reg = await (globalThis as any).navigator?.serviceWorker
        ?.getRegistration?.().catch(() => null);
      if (reg?.showNotification) {
        await reg.showNotification(title, {
          body, tag, data: { url: (globalThis as any).location?.href || "/" },
        });
        return true;
      }
      const note = new N(title, { body, tag });
      note.onclick = () => {
        try { (globalThis as any).focus?.(); note.close?.(); } catch {}
      };
      return true;
    } catch { return false; }
  }
  const N = nativeNotifications();
  if (!N) return false;
  try {
    await ensureChannel(N);
    await N.scheduleNotificationAsync({
      identifier: tag,
      content: { title, body, data: { kind: "pending-notes" } },
      trigger: Platform.OS === "android" ? { channelId: MOBILE_BAR_CHANNEL } : null,
    });
    return true;
  } catch { return false; }
}

export async function showOperationNoteSystemNotification(count: number): Promise<boolean> {
  return showMobileBarNotification(
    `${count} operation note(s) undone`,
    "Tap to open Ortho Logbook and complete the operation note(s).",
    "opnote-daily",
  );
}

export type MobileBarQueueInfo = {
  doctorName: string;
  count: number;
  patients: string[];
};

/**
 * Keep the two daily alerts correct for THIS doctor: reschedule with
 * the live count/caption, cancel both at zero or when admin turns it
 * off, never duplicate (fixed identifiers). Web fires immediately
 * when a slot hour is current and not yet shown today.
 */
let syncChain: Promise<void> = Promise.resolve();
let lastSyncSignature = "";
export function syncMobileBarAlerts(
  settings: PendingNoteSettings,
  info: MobileBarQueueInfo,
  now = new Date(),
): Promise<void> {
  // Popup refresh calls this every 20s. Serialize runs (concurrent
  // cancel/schedule interleaving could drop or duplicate alerts) and
  // skip entirely when nothing changed today: rescheduling 28 alerts
  // every 20s wasted battery and raced itself. Signature includes
  // the PKT day so the 7-day window still rolls forward daily, and
  // count/caption/hours/enabled so any real change reschedules.
  // Web bug fix 1.6.89: signature MUST include the due slot. Before,
  // a tab opened before 1pm set the signature, and at 1pm the same
  // signature skipped sync forever, so the web alert never fired.
  const slot = Platform.OS === "web" ? mobileBarSlotDue(settings, now) : "";
  const signature = [
    now.toISOString().slice(0, 10), slot, settings.mobileBarEnabled,
    settings.mobileBarHour1, settings.mobileBarHour2,
    settings.mobileBarTitle, settings.mobileBarCaption,
    info.doctorName, info.count, info.patients.join("|"),
  ].join("::");
  if (signature === lastSyncSignature) return syncChain;
  lastSyncSignature = signature;
  syncChain = syncChain
    .then(() => syncMobileBarAlertsInner(settings, info, now))
    .catch(() => { lastSyncSignature = ""; });
  return syncChain;
}

async function syncMobileBarAlertsInner(
  settings: PendingNoteSettings,
  info: MobileBarQueueInfo,
  now = new Date(),
): Promise<void> {
  const title = settings.mobileBarTitle;
  const body = renderMobileBarCaption(settings.mobileBarCaption, {
    doctor: info.doctorName, count: info.count, patients: info.patients,
  });
  if (Platform.OS === "web") {
    if (!settings.mobileBarEnabled || info.count <= 0) return;
    const slot = mobileBarSlotDue(settings, now);
    if (!slot) return;
    try {
      if ((await AsyncStorage.getItem(SLOT_KEY)) === slot) return;
      if (await showMobileBarNotification(title, body, `opnote-${slot}`)) {
        await AsyncStorage.setItem(SLOT_KEY, slot);
      }
    } catch {}
    return;
  }
  const N = nativeNotifications();
  if (!N) return; // old APK: popup/in-app only until new APK installed
  try {
    // No permission = scheduling only fails silently; skip and clear
    // the signature so granting permission reschedules on next refresh.
    const perm = await N.getPermissionsAsync().catch(() => null);
    if (perm && !perm.granted && settings.mobileBarEnabled && info.count > 0) {
      lastSyncSignature = "";
      return;
    }
    await ensureChannel(N);
    // Schedule 7 days ahead per slot: alerts keep firing at 1pm/8pm
    // PKT even if the app stays closed; every open refreshes count.
    for (const [id, hour] of [
      ["opnote-bar-1", settings.mobileBarHour1],
      ["opnote-bar-2", settings.mobileBarHour2],
    ] as const) {
      for (let day = 0; day < 7; day++) {
        try { await N.cancelScheduledNotificationAsync(`${id}-${day}`); } catch {}
      }
      if (!settings.mobileBarEnabled || info.count <= 0) continue;
      const first = nextPktHourInstant(hour, now);
      for (let day = 0; day < 7; day++) {
        const when = new Date(first.getTime() + day * 24 * 3600_000);
        await N.scheduleNotificationAsync({
          identifier: `${id}-${day}`,
          content: { title, body, data: { kind: "pending-notes" } },
          trigger: Platform.OS === "android"
            ? { type: "date", date: when, channelId: MOBILE_BAR_CHANNEL }
            : { type: "date", date: when },
        });
      }
    }
  } catch {}
}

/** Android: tapping a bar notification opens the pending popup.
 * Old APK has no native module: returns a no-op unsubscribe. */
export function addMobileBarTapListener(onTap: () => void): () => void {
  const N = nativeNotifications();
  if (!N?.addNotificationResponseReceivedListener) return () => {};
  try {
    const sub = N.addNotificationResponseReceivedListener(() => {
      try { onTap(); } catch {}
    });
    // App was closed and opened BY the tap: deliver once.
    N.getLastNotificationResponseAsync?.()
      .then((r: any) => { if (r) try { onTap(); } catch {} })
      .catch(() => {});
    return () => { try { sub?.remove?.(); } catch {} };
  } catch { return () => {}; }
}

/** Admin manual sends not yet shown on this device (dedupe by id). */
export async function unseenManualMobileBarIds(ids: string[]): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(MANUAL_KEY);
    const seen = new Set<string>(raw ? JSON.parse(raw) : []);
    return ids.filter((id) => !seen.has(id));
  } catch { return ids; }
}

export async function markManualMobileBarShown(ids: string[]): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(MANUAL_KEY);
    const seen = new Set<string>(raw ? JSON.parse(raw) : []);
    ids.forEach((id) => seen.add(id));
    await AsyncStorage.setItem(MANUAL_KEY, JSON.stringify([...seen].slice(-200)));
  } catch {}
}
