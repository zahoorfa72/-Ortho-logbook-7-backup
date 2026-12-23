import Ionicons from "@react-native-vector-icons/ionicons";
import { useCallback, useEffect, useState } from "react";
import { Alert, Platform, Pressable, Text } from "react-native";
import { getPendingPatientPdfPatientIds, getPatientPdfUploadStatus } from "@/src/utils/storage/google-drive";
import { uploadMergedPatientImagePdf } from "@/src/utils/storage/patient-image-download";
import { fontFamily, fontSize, radius, spacing } from "@/src/theme";

/**
 * Red badge shown wherever a patient is opened when that patient's image
 * PDF has not been uploaded to Drive, or was modified locally and Drive
 * has not confirmed the modified PDF yet. Tap retries the upload/modify
 * of the same Drive PDF file; the badge clears only on Drive confirmation.
 */
export function PdfUploadBadge({ patientId }: { patientId?: string | null }) {
  const [pending, setPending] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const refresh = useCallback(async () => {
    if (!patientId) { setPending(false); return false; }
    const ids = await getPendingPatientPdfPatientIds().catch(() => [] as string[]);
    const isPending = ids.map(String).includes(String(patientId));
    setPending(isPending);
    return isPending;
  }, [patientId]);

  useEffect(() => {
    let cancelled = false;
    void refresh();
    const timer = setInterval(() => { if (!cancelled) void refresh(); }, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [refresh]);

  if (!patientId || !pending) return null;

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    let errorMessage = "";
    try {
      await uploadMergedPatientImagePdf(String(patientId));
    } catch (error: any) {
      errorMessage = String(error?.message || error || "");
    }
    try {
      const stillPending = await refresh();
      if (!stillPending) {
        Alert.alert("PDF uploaded", "Drive confirmed this patient's PDF. The badge is cleared.");
      } else {
        const status = await getPatientPdfUploadStatus().catch(() => null);
        Alert.alert(
          "PDF not uploaded yet",
          (status?.message || errorMessage ||
            "Drive has not confirmed this PDF yet. It will auto-retry; tap the badge to retry now.") +
          " The badge stays until Drive confirms.",
        );
      }
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Pressable
      testID={`pdf-not-uploaded-badge-${patientId}`}
      accessibilityRole="button"
      accessibilityLabel="PDF not uploaded or modified on Drive. Tap to retry upload."
      disabled={retrying}
      onPress={(event: any) => {
        event?.stopPropagation?.();
        void retry();
      }}
      style={{
        flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start",
        paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: radius.pill,
        backgroundColor: "#FDE8E8", opacity: retrying ? 0.6 : 1,
        ...(Platform.OS === "web" ? ({ cursor: "pointer" } as any) : null),
      }}
    >
      <Ionicons name="cloud-upload-outline" size={13} color="#B3261E" />
      <Text style={{ color: "#B3261E", fontFamily: fontFamily.semibold, fontSize: fontSize.xs }}>
        {retrying ? "Uploading PDF…" : "PDF not uploaded/modified on Drive · tap to retry"}
      </Text>
    </Pressable>
  );
}
