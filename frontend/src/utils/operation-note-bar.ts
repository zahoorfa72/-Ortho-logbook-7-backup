import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

// Operation-note mobile bar: once per day per device.
// Android APK 1.6.5 has no native notification module and OTA cannot
// add one, so on Android this is a top bar inside the app once a day;
// on web shortcut it also fires a system notification when the user
// has granted permission (Notifications screen button). True Android
// notification-shade alerts need a new APK with expo-notifications.
const KEY = "ortho.opnote-bar-day";

export async function operationNoteBarDueToday(now = new Date()): Promise<boolean> {
  try {
    const day = now.toISOString().slice(0, 10);
    return (await AsyncStorage.getItem(KEY)) !== day;
  } catch { return true; }
}

export async function markOperationNoteBarShown(now = new Date()): Promise<void> {
  try { await AsyncStorage.setItem(KEY, now.toISOString().slice(0, 10)); } catch {}
}

export async function showOperationNoteSystemNotification(count: number): Promise<boolean> {
  if (Platform.OS !== "web") return false;
  try {
    const N: any = (globalThis as any).Notification;
    if (!N || N.permission !== "granted") return false;
    const title = `${count} operation note(s) undone`;
    const body = "Tap to open Ortho Logbook and complete the operation note(s).";
    const reg = await (globalThis as any).navigator?.serviceWorker?.getRegistration?.().catch(() => null);
    if (reg?.showNotification) { await reg.showNotification(title, { body, tag: "opnote-daily" }); return true; }
    new N(title, { body, tag: "opnote-daily" });
    return true;
  } catch { return false; }
}

export async function requestMobileBarPermission(): Promise<string> {
  if (Platform.OS !== "web") return "in-app";
  try {
    const N: any = (globalThis as any).Notification;
    if (!N) return "unsupported";
    return String(await N.requestPermission());
  } catch { return "unsupported"; }
}
