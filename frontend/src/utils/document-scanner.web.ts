import * as ImagePicker from "expo-image-picker";

// Web document scan: browser camera / file picker, multiple pages.
// (Native edge-detection scanner is Android/iOS only.)
export async function scanPatientDocuments(): Promise<string[]> {
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) return [];
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: true,
    quality: 1,
  });
  if (result.canceled) return [];
  return (result.assets || []).map((a) => a.uri).filter(Boolean);
}
