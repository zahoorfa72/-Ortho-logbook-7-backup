import { Platform } from "react-native";
import * as NativeSecureStore from "expo-secure-store";

// expo-secure-store has no web implementation (setValueWithKeyAsync is not
// a function in the browser, which broke web login). On web use
// localStorage with the same async API.
const isWeb = Platform.OS === "web";
const webStore = () => (globalThis as any).localStorage as Storage;

export async function getItemAsync(key: string): Promise<string | null> {
  if (isWeb) { try { return webStore().getItem(key); } catch { return null; } }
  return NativeSecureStore.getItemAsync(key);
}
export async function setItemAsync(key: string, value: string): Promise<void> {
  if (isWeb) { try { webStore().setItem(key, value); } catch {} return; }
  return NativeSecureStore.setItemAsync(key, value);
}
export async function deleteItemAsync(key: string): Promise<void> {
  if (isWeb) { try { webStore().removeItem(key); } catch {} return; }
  return NativeSecureStore.deleteItemAsync(key);
}
