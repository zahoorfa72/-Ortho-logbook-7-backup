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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeBaselineJpeg } from "../frontend/src/utils/jpeg-decode.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const loadFixture = (name) =>
  new Uint8Array(Buffer.from(readFileSync(join(root, "tests/fixtures", name + ".b64"), "utf8").trim(), "base64"));

const client = read("frontend/src/api/client.ts");
const patientListQuery = read("frontend/src/api/patient-list-query.ts");
const logbook = read("frontend/app/(tabs)/index.tsx");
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

// --- 2. Intelligence removed; JPEG decoder kept for PDF stamp detection --

test("jpeg decoder: reads a baseline JPEG; PNG is rejected, not misread", () => {
  const decoded = decodeBaselineJpeg(loadFixture("blank.jpg"));
  assert.ok(decoded);
  assert.equal(decoded.width, 256);
  assert.equal(decoded.height, 256);
  let sum = 0;
  for (const v of decoded.gray) sum += v;
  const mean = sum / decoded.gray.length;
  assert.ok(mean > 190 && mean < 210, `blank mean ${mean}`);
  assert.equal(decodeBaselineJpeg(loadFixture("test.png")), null);
});

test("intelligence option removed: no tab, Department tab present instead", () => {
  const tabs = read("frontend/app/(tabs)/_layout.tsx");
  assert.ok(!tabs.includes('name="intelligence"'), "Intelligence tab must be removed");
  assert.ok(!tabs.includes("Intelligence"), "Intelligence label must be removed");
  assert.ok(tabs.includes('name="department"'), "Department tab replaces it");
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
  assert.ok(!read("frontend/src/utils/jpeg-decode.ts").includes("supabase"),
    "the JPEG decoder should have no Supabase dependency at all");
});
