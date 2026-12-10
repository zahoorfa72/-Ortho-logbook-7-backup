// Round 30 guard — duplicate PDF on Drive-image download + name/MR doubled.
//
// User report 2026-12-10: when the admin downloads a staff-added patient's
// images from Drive, the app created a second, unnecessary PDF, and the
// downloaded images came back with the name/MR header stamped twice (once
// more per download -> rebuild cycle).
//
// Root causes (proven in ~/workspace/ortho-audit/round30/audit.md):
//  - `makeHtml` puts a name/MR header on every PDF page. The download flow
//    renders whole PDF pages to images, so each render already carries the
//    header in its pixels. The next archive pass rebuilt the PDF from those
//    renders and added a fresh header on top: 2 headers per page, 3 after
//    the next cycle, and so on.
//  - That rebuild was unnecessary (the downloaded PDF already IS the
//    patient's current PDF) and its upload created the duplicate PDF. The
//    download install also never set `driveSourceStamp`, so the uploader
//    treated the just-downloaded PDF as stale.
//
// Fix: the archiver reuses the downloaded PDF when the photo set is exactly
// the downloaded PDF's pages (no rebuild, no upload), rebuilds ONCE with
// headers skipped for a pre-fix PDF built from renders (v3 layout stamp),
// and skips the header for imported page images on every rebuild. The
// download install records the Drive stamp as confirmed current.
//
// Same source-assertion + extracted-function style as the other guards: the
// sync code runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pdfArchive = readFileSync(join(root, "frontend/src/utils/storage/patient-image-archive.ts"), "utf8");
const drive = readFileSync(join(root, "frontend/src/utils/storage/google-drive.ts"), "utf8");

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} should be found`);
  const asyncStart = src.slice(Math.max(0, start - 6), start) === "async " ? start - 6 : start;
  const end = src.indexOf("\n}\n", asyncStart);
  assert.ok(end >= 0, `end of ${name} should be found`);
  return src.slice(asyncStart, end + 2);
}
const stripTypes = (s) => s
  .replace(/: Promise<string>/g, "")
  .replace(/: Promise<boolean>/g, "")
  .replace(/\?(\s*:)/g, "$1")
  .replace(/: Record<string, (?:any|string)>/g, "")
  .replace(/: string\[\]/g, "")
  .replace(/: boolean\[\]/g, "")
  .replace(/: string\b/g, "")
  .replace(/: boolean\b/g, "")
  .replace(/: void\b/g, "")
  .replace(/: any\b/g, "")
  .replace(/<string>/g, "")
  .replace(/ as any/g, "");

const Crypto = {
  CryptoDigestAlgorithm: { SHA256: "SHA256" },
  digestStringAsync: async (_alg, value) => createHash("sha256").update(String(value)).digest("hex"),
};
const FileSystem = { getInfoAsync: async () => { throw new Error("not used"); } };

const { makeHtml } = new Function(
  `${stripTypes(extractFunction(pdfArchive, "makeHtml"))}\nreturn { makeHtml };`
)();
const { stampFor } = new Function(
  "Crypto", "FileSystem",
  `const PDF_LAYOUT_V2 = "patient-image-pdf-layout-v2";\nconst PDF_LAYOUT_V3 = "patient-image-pdf-layout-v3";\n${stripTypes(extractFunction(pdfArchive, "imageContentKey"))}\n${stripTypes(extractFunction(pdfArchive, "stampFor"))}\nreturn { stampFor };`
)(Crypto, FileSystem);
const decisionSrc = stripTypes(extractFunction(pdfArchive, "downloadedPdfReuseDecision"))
  .replace(/args:\s*\{[\s\S]*?\}\s*\)/, "args)")
  .replace(/: DownloadedPdfReuse/g, "");
const { downloadedPdfReuseDecision } = new Function(
  `${decisionSrc}\nreturn { downloadedPdfReuseDecision };`
)();

const NAME = "Ab: Kabeer S/O M. Uris";
const MR = "944";
const ORIG1 = "data:image/jpeg;base64," + "O1".repeat(2000);
const ORIG2 = "data:image/jpeg;base64," + "O2".repeat(2000);
// Rendered PDF pages: each already carries ONE header in its pixels.
const RENDER1 = "data:image/jpeg;base64," + "R1".repeat(2000);
const RENDER2 = "data:image/jpeg;base64," + "R2".repeat(2000);
const countHeaders = (html) => (html.match(/MR No: 944/g) || []).length;

test("round 30: download install records the Drive stamp as confirmed current", () => {
  // Without this, the uploader treats the just-downloaded PDF as stale and
  // re-uploads it as a second PDF.
  assert.ok(
    drive.includes("driveSourceStamp: String(remote.appProperties?.orthoSourceStamp"),
    "downloadPatientImageArchiveForPatient should set driveSourceStamp from the Drive file",
  );
});

test("round 30: archiver reuses a downloaded PDF instead of rebuilding it", () => {
  assert.ok(
    pdfArchive.includes("downloadedPdfReuseDecision({"),
    "archivePatientImagesForPatient should consult the downloaded-PDF reuse decision",
  );
  assert.ok(
    pdfArchive.includes('decision.action === "reuse"'),
    "the archiver should have a reuse branch for downloaded PDFs",
  );
});

test("round 30: a rebuilt PDF shows the name/MR exactly once per page", () => {
  // Original photos: header added by the PDF (unchanged behaviour).
  assert.equal(countHeaders(makeHtml(NAME, MR, [ORIG1, ORIG2])), 2);
  // Imported page renders: header skipped, the burned-in one stays.
  const renderHtml1 = `<div>page render 1 carrying: MR No: 944 · Image 1 of 2</div>`;
  const renderHtml2 = `<div>page render 2 carrying: MR No: 944 · Image 2 of 2</div>`;
  assert.equal(countHeaders(makeHtml(NAME, MR, [renderHtml1, renderHtml2], [true, true])), 2);
  // Mixed set: imported render keeps its one header, new photo gets one.
  assert.equal(countHeaders(makeHtml(NAME, MR, [renderHtml1, ORIG2], [true, false])), 2);
  // Without the skip flag the old behaviour doubles (documents the bug).
  assert.equal(countHeaders(makeHtml(NAME, MR, [renderHtml1, renderHtml2])), 4);
});

test("round 30: archiver decision — reuse fresh downloads, heal pre-fix PDFs once", async () => {
  const ID = "patient-uuid-1234567890";
  const CREATED = "2026-12-10";
  const staffStamp = await stampFor(ID, NAME, MR, CREATED, [ORIG1, ORIG2]);
  const stampV2 = await stampFor(ID, NAME, MR, CREATED, [RENDER1, RENDER2]);
  const stampV3 = await stampFor(ID, NAME, MR, CREATED, [RENDER1, RENDER2], "patient-image-pdf-layout-v3");
  assert.notEqual(stampV2, staffStamp);
  assert.notEqual(stampV3, stampV2);
  const base = {
    sources: [RENDER1, RENDER2],
    importedUris: [RENDER1, RENDER2],
    existingSourceStamp: staffStamp,
    stampV2,
    hasVerifiedLocalPdf: true,
  };
  // Fresh download: the stored stamp is the staff's original -> reuse, so
  // downloading images creates zero new PDFs.
  assert.equal(downloadedPdfReuseDecision(base).action, "reuse");
  // Pre-fix regenerated PDF (v2 stamp over these renders) -> heal once.
  assert.equal(downloadedPdfReuseDecision({ ...base, existingSourceStamp: stampV2 }).action, "heal");
  // Already healed (v3 stamp) -> reuse, never rebuild again.
  assert.equal(downloadedPdfReuseDecision({ ...base, existingSourceStamp: stampV3 }).action, "reuse");
  // Mixed set or no verified local PDF -> normal path.
  assert.equal(downloadedPdfReuseDecision({ ...base, sources: [RENDER1, ORIG2] }).action, "normal");
  assert.equal(downloadedPdfReuseDecision({ ...base, hasVerifiedLocalPdf: false }).action, "normal");
});
