/**
 * Runs the on-device automatic fracture screen over a patient's images and
 * saves the strongest result as an X-ray review record.
 *
 * How it works, end to end:
 *  - Images come from the patient's own image data on this phone
 *    (getIntelligencePatientContext photo URIs — file URIs only; embedded
 *    data: URIs are never used here). Nothing is uploaded anywhere: the
 *    bytes are read with FileSystem, decoded and screened in JS, then
 *    dropped. No image bytes go to Supabase (or any server).
 *  - Each image is hashed (SHA-256 of its base64 form, the same approach
 *    as the patient-image archive) and skipped when a saved screen record
 *    already carries that hash, so opening the same patient again does not
 *    create a duplicate report.
 *  - At most 3 images are screened per run and a single record is saved:
 *    the strongest screen result. A record is only saved when an image
 *    could actually be screened; unreadable or non-JPEG images are
 *    reported back as "unsupported" and create no record.
 *  - The saved record is an aid, not a diagnosis: its payload carries the
 *    model id, the screen score, the verdict and the full limitations text,
 *    and the report shape is the existing OrthopaedicInferenceResult.
 */
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import {
  buildFractureAidReport,
  screenJpegBytes,
  type FractureScreenResult,
} from "@/src/intelligence/fracture-aid";
import {
  getIntelligencePatientContext,
  listIntelligenceRecords,
  saveIntelligenceRecord,
} from "@/src/intelligence/store";

export type FractureScreenRunOutcome =
  | { status: "screened"; recordId: string; verdict: FractureScreenResult["verdict"]; screenScore: number; imageCount: number; patientLabel: string }
  | { status: "already_screened"; patientLabel: string }
  | { status: "no_images"; patientLabel: string }
  | { status: "unsupported"; patientLabel: string; imageCount: number }
  | { status: "failed"; patientLabel: string; message: string };

const MAX_IMAGES_PER_RUN = 3;

function base64ToBytes(value: string): Uint8Array {
  // Chunked like backup.ts so one huge binary string is never built.
  const clean = value.replace(/\s/g, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let out = 0;
  for (let offset = 0; offset < clean.length; offset += 65536) {
    const binary = globalThis.atob(clean.slice(offset, offset + 65536));
    for (let i = 0; i < binary.length; i++) bytes[out++] = binary.charCodeAt(i);
  }
  return bytes.subarray(0, out);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function runFractureScreenForPatient(
  patientId: string,
  userId: string,
  isAdmin: boolean,
): Promise<FractureScreenRunOutcome> {
  const context = getIntelligencePatientContext(patientId, userId, isAdmin);
  const patientLabel = context
    ? [context.mrNo, context.name].filter(Boolean).join(" · ") || patientId
    : patientId;
  if (!context || !context.photoUris.length) {
    return { status: "no_images", patientLabel };
  }
  // Images already screened for this patient (by image hash) are skipped.
  const screenedHashes = new Set<string>();
  try {
    const existing = listIntelligenceRecords({ userId, isAdmin, kind: "xray_review", patientId, limit: 100 });
    for (const record of existing) {
      try {
        const payload = JSON.parse(record.payload_json || "{}") as Record<string, unknown>;
        const hash = payload.fractureScreenImageSha256;
        if (typeof hash === "string" && hash) screenedHashes.add(hash);
      } catch {}
    }
  } catch {}

  let best: { screen: FractureScreenResult; sha256: string; uri: string } | null = null;
  let screened = 0;
  let unsupported = 0;
  let skippedAlreadyScreened = 0;
  for (const uri of context.photoUris.slice(0, MAX_IMAGES_PER_RUN)) {
    try {
      const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
      const sha256 = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, base64);
      if (screenedHashes.has(sha256)) {
        skippedAlreadyScreened++;
        continue;
      }
      const screen = screenJpegBytes(base64ToBytes(base64));
      if (!screen) {
        unsupported++;
        continue;
      }
      screened++;
      if (!best || screen.screenScore > best.screen.screenScore) {
        best = { screen, sha256, uri };
      }
    } catch {
      unsupported++;
    }
  }
  if (!best) {
    if (skippedAlreadyScreened > 0 && unsupported === 0) {
      return { status: "already_screened", patientLabel };
    }
    if (unsupported > 0) {
      return { status: "unsupported", patientLabel, imageCount: context.photoUris.length };
    }
    return { status: "already_screened", patientLabel };
  }
  const report = buildFractureAidReport({
    imageSha256: best.sha256,
    createdAt: new Date().toISOString(),
    screen: best.screen,
    patientLabel,
  });
  const finding = report.findings[0];
  const record = saveIntelligenceRecord({
    patientId,
    kind: "xray_review",
    title: "Automatic fracture screen — " + patientLabel,
    eventDate: today(),
    summary:
      finding.label +
      " (screen score " + best.screen.screenScore.toFixed(2) + ", " +
      best.screen.quality + "). Automatic aid only — not a medical diagnosis. A qualified clinician must review the X-ray.",
    payload: {
      fractureScreenAid: "true",
      fractureScreenModel: report.modelId + " v" + report.modelVersion,
      fractureScreenImageSha256: best.sha256,
      fractureScreenScore: String(best.screen.screenScore),
      fractureScreenVerdict: best.screen.verdict,
      fractureScreenQuality: best.screen.quality,
      fractureScreenBoundingBox: best.screen.boundingBox ? JSON.stringify(best.screen.boundingBox) : "",
      fractureScreenReport: JSON.stringify(report),
    },
    mediaUri: best.uri,
    userId,
    isAdmin,
    changeNote: "Automatic on-device fracture screen",
  });
  return {
    status: "screened",
    recordId: record.id,
    verdict: best.screen.verdict,
    screenScore: best.screen.screenScore,
    imageCount: screened,
    patientLabel,
  };
}
