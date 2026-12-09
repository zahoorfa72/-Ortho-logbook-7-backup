// Regression guards for round 27 (branch
// fix/performance-intelligence-pdf-eslint, 2026-12-09):
//   1. Paged Logbook list (SQL-side search/sort/operation counts).
//   2. On-device automatic fracture screen (heuristic aid, not a diagnosis).
//   3. Staff patient-PDF upload blocked status (no Google account / folder
//      not shared) surfaced on the Logbook with a connect action.
//   4. No data storage in Supabase, including images (re-verified).
//
// The fracture-aid module and the model contract are pure TypeScript with
// no imports, so these tests import and RUN them in Node against real
// JPEGs (tests/fixtures, generated with PIL: a blank image, a dark line
// on bone-gray, a bone shape with a crack, a smooth gradient, a too-small
// image, and a PNG). Fixtures are stored base64-encoded (.b64 text) so the
// snapshot push stays UTF-8-only; the tests decode them to bytes. The
// fixtures are synthetic — they prove the pipeline runs and separates a
// line from no-line; they do NOT prove diagnostic accuracy on real X-rays.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBaselineJpeg,
  screenFracture,
  screenJpegBytes,
  buildFractureAidReport,
} from "../frontend/src/intelligence/fracture-aid.ts";
import { validateInferenceResult } from "../frontend/src/services/orthopaedic-ai/model-contract.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const loadFixture = (name) =>
  new Uint8Array(Buffer.from(readFileSync(join(root, "tests/fixtures", name + ".b64"), "utf8").trim(), "base64"));

const client = read("frontend/src/api/client.ts");
const patientListQuery = read("frontend/src/api/patient-list-query.ts");
const logbook = read("frontend/app/(tabs)/index.tsx");
const intelligenceScreen = read("frontend/app/(tabs)/intelligence.tsx");
const fractureRun = read("frontend/src/intelligence/fracture-screen-run.ts");
const googleDrive = read("frontend/src/utils/storage/google-drive.ts");
const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");

// --- 1. Paged Logbook list -----------------------------------------------

test("paged list: Logbook fetches pages from SQLite, other callers keep the full array", () => {
  assert.ok(patientListQuery.includes("buildPatientListPageQuery"),
    "the paged SQL builder should exist as a pure, Node-importable module");
  assert.ok(patientListQuery.includes("ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no))"),
    "operation counts should be window functions over the unfiltered table, so a searched patient keeps its true count");
  assert.ok(patientListQuery.includes("LIMIT ? OFFSET ?"),
    "only the requested page should be returned");
  assert.ok(client.includes('if (params.get("paged") === "1")'),
    "GET /patients should serve the paged shape only when asked, so every other caller keeps the old array");
  assert.ok(logbook.includes('useInfiniteQuery'),
    "the Logbook should use an infinite query, not load all 600+ patients at once");
  assert.ok(logbook.includes('"patients-paged"'),
    "the Logbook should cache under the paged key");
  assert.ok(logbook.includes("onEndReached"),
    "the Logbook should load the next page when the user scrolls to the end");
  assert.ok(logbook.includes("totalRecords"),
    "the records header should show the server-side total, not just the loaded rows");
});

test("paged list: saves, deletes and sync applies still refresh the paged Logbook", () => {
  assert.ok(read("frontend/app/patient-form.tsx").includes('"patients-paged"'),
    "patient-form should invalidate the paged Logbook cache after a save/delete");
  assert.ok(sync.includes('"patients-paged"'),
    "sync apply should invalidate the paged Logbook cache when approved changes land");
});

// --- 2. Fracture screen --------------------------------------------------

test("fracture screen: decoder reads a baseline JPEG; PNG is rejected, not misread", () => {
  const decoded = decodeBaselineJpeg(loadFixture("blank.jpg"));
  assert.ok(decoded);
  assert.equal(decoded.width, 256);
  assert.equal(decoded.height, 256);
  let sum = 0;
  for (const v of decoded.gray) sum += v;
  const mean = sum / decoded.gray.length;
  assert.ok(mean > 190 && mean < 210, `blank mean ${mean}`);
  assert.equal(decodeBaselineJpeg(loadFixture("test.png")), null);
  assert.equal(screenJpegBytes(loadFixture("test.png")), null);
});

test("fracture screen: a dark line scores far above blank and gradient; a too-small image is flagged", () => {
  const blank = screenJpegBytes(loadFixture("blank.jpg"));
  const gradient = screenJpegBytes(loadFixture("gradient.jpg"));
  const line = screenJpegBytes(loadFixture("line.jpg"));
  const bone = screenJpegBytes(loadFixture("bone.jpg"));
  const small = screenJpegBytes(loadFixture("small.jpg"));
  assert.ok(blank && gradient && line && bone && small);
  assert.equal(blank.verdict, "no_line_detected");
  assert.equal(gradient.verdict, "no_line_detected");
  assert.ok(line.screenScore > blank.screenScore + 0.2, "line must separate from blank");
  assert.ok(["possible_line", "line_detected"].includes(line.verdict));
  assert.ok(["possible_line", "line_detected"].includes(bone.verdict));
  assert.ok(line.boundingBox !== null, "a detected line reports a bounding box");
  assert.equal(small.quality, "too_small");
  assert.equal(small.verdict, "no_line_detected");
});

test("fracture screen: the aid report passes the shipped inference validator and never claims a diagnosis", () => {
  const screen = screenFracture(decodeBaselineJpeg(loadFixture("line.jpg")));
  const sha = createHash("sha256").update(loadFixture("line.jpg")).digest("hex");
  const report = buildFractureAidReport({
    imageSha256: sha,
    createdAt: new Date().toISOString(),
    screen,
  });
  assert.equal(report.modelId, "on-device-fracture-screen-v1");
  assert.equal(report.clinicianReviewRequired, true);
  assert.equal(report.status, "needs_review");
  assert.ok(report.limitations.some((l) => /not a medical diagnosis/i.test(l)));
  assert.ok(report.limitations.some((l) => /not a diagnostic probability/i.test(l)));
  assert.ok(report.limitations.some((l) => /No image was sent to any server/i.test(l)));
  assert.ok(validateInferenceResult(report), "report must pass the shipped validator");
  const blankReport = buildFractureAidReport({
    imageSha256: sha,
    createdAt: new Date().toISOString(),
    screen: screenFracture(decodeBaselineJpeg(loadFixture("blank.jpg"))),
  });
  assert.equal(blankReport.status, "completed");
  assert.ok(validateInferenceResult(blankReport));
});

test("fracture screen: Intelligence runs it automatically on the selected patient, once per image", () => {
  assert.ok(fractureRun.includes("runFractureScreenForPatient"),
    "the runner should exist");
  assert.ok(fractureRun.includes("screenJpegBytes"),
    "the runner should screen on the phone, not call any server");
  assert.ok(fractureRun.includes("fractureScreenImageSha256"),
    "the runner should dedup by image hash so the same image is never reported twice");
  assert.ok(fractureRun.includes("FileSystem.readAsStringAsync"),
    "the runner should read the image from the phone's own storage");
  assert.ok(!fractureRun.includes("supabase") && !fractureRun.includes("fetch("),
    "the runner must not send anything to Supabase or any server");
  assert.ok(intelligenceScreen.includes("runFractureScreenForPatient(selectedPatientId"),
    "Intelligence should run the screen automatically when a patient is selected in X-ray / X-ray review");
  assert.ok(intelligenceScreen.includes("Automatic fracture screen"),
    "Intelligence should show the screen status and label screen records as aid only");
  assert.ok(intelligenceScreen.includes("fractureScreenAid"),
    "screen records should be marked as automatic-screen reports in their payload");
});

// --- 3. Staff PDF blocked status ------------------------------------------

test("patient PDF blocked status: no-account and folder-not-shared are named, and the Logbook offers the fix", () => {
  assert.ok(googleDrive.includes("export async function getPatientPdfUploadStatus"),
    "getPatientPdfUploadStatus should exist");
  assert.ok(googleDrive.includes('"no-account"'),
    "the status should name the missing-Google-account block");
  assert.ok(googleDrive.includes('"folder-not-shared"'),
    "the status should name the clinic-folder-not-shared block");
  assert.ok(googleDrive.includes("isPatientPdfUploadBlocked"),
    "the pure blocked predicate should exist for testing");
  assert.ok(logbook.includes("getPatientPdfUploadStatus"),
    "the Logbook should check the PDF upload status on focus");
  assert.ok(logbook.includes("patient-pdf-drive-blocked-banner"),
    "the Logbook should show a banner when patient PDFs are blocked");
  assert.ok(logbook.includes('router.push("/google-drive")'),
    "the banner should take the user to the Google Drive screen, where connecting an account retries the pending PDFs");
});

// --- 4. No Supabase data storage ------------------------------------------

test("no Supabase data storage: no Storage calls, image fields omitted, file values stripped", () => {
  assert.ok(!sync.includes("supabase.storage") && !sync.includes(".storage.from("),
    "sync must never call Supabase Storage");
  assert.ok(!googleDrive.includes("supabase.storage"),
    "Drive code must never call Supabase Storage");
  for (const field of ["photo_uri", "photos_json", "bill_image", "media_uri", "attachments_json", "bill_files_json"]) {
    assert.ok(sync.includes(`"${field}"`),
      `sync TABLES should omit ${field}`);
  }
  assert.ok(sync.includes("function cleanPayload"),
    "outgoing row payloads should pass through the file-value stripper");
  assert.ok(sync.includes("isInlineFileValue"),
    "the stripper should null out data: URIs and long base64 bodies");
  // The fracture-screen report is synced as structured data, but it holds
  // only a hash, scores and text — never image bytes.
  assert.ok(!read("frontend/src/intelligence/fracture-aid.ts").includes("supabase"),
    "the fracture screen should have no Supabase dependency at all");
});
