import { Platform } from "react-native";

// Native-only scanner plugin: importing it at module load on web makes
// the whole patient-form route module undefined in expo-router
// ("Cannot destructure property 'ErrorBoundary' of undefined").
// Load it lazily, only when scanning on Android/iOS.
export async function scanPatientDocuments(): Promise<string[]> {
  if (Platform.OS === "web") return [];
  const DocumentScanner = require("react-native-document-scanner-plugin").default;
  const result = await DocumentScanner.scanDocument({
    maxNumDocuments: 20,
    croppedImageQuality: 100,
  });
  if (result.status !== "success" || !Array.isArray(result.scannedImages)) return [];
  return result.scannedImages
    .map((value: any) => String(value || "").trim())
    .filter(Boolean)
    .map((value: string) => value.startsWith("file://") || value.startsWith("content://") ? value : value.startsWith("/") ? "file://" + value : value);
}
