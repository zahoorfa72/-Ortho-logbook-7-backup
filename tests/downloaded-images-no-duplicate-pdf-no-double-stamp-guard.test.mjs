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
const form = readFileSync(join(root, "frontend/app/patient-form.tsx"), "utf8");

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
  `const PDF_LAYOUT_V2 = "patient-image-pdf-layout-v2";\nconst PDF_LAYOUT_V3 = "patient-image-pdf-layout-v3";\nconst PDF_LAYOUT_V4 = "patient-image-pdf-layout-v4";\n${stripTypes(extractFunction(pdfArchive, "imageContentKey"))}\n${stripTypes(extractFunction(pdfArchive, "stampFor"))}\nreturn { stampFor };`
)(Crypto, FileSystem);
const { isImportedImageSource } = new Function(
  `${stripTypes(extractFunction(pdfArchive, "isImportedImageSource"))}\nreturn { isImportedImageSource };`
)();
const decisionSrc = stripTypes(extractFunction(pdfArchive, "downloadedPdfReuseDecision"))
  .replace(/args:\s*\{[\s\S]*?\}\s*\)/, "args)")
  .replace(/: DownloadedPdfReuse/g, "");
const { downloadedPdfReuseDecision } = new Function(
  "isImportedImageSource",
  `${decisionSrc}\nreturn { downloadedPdfReuseDecision };`
)(isImportedImageSource);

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
    stampV3,
    hasVerifiedLocalPdf: true,
  };
  // Fresh download: the stored stamp is the staff's original -> reuse, so
  // downloading images creates zero new PDFs.
  assert.equal(downloadedPdfReuseDecision(base).action, "reuse");
  // Pre-fix regenerated PDF (v2 stamp over these renders) -> heal once.
  assert.equal(downloadedPdfReuseDecision({ ...base, existingSourceStamp: stampV2 }).action, "heal");
  // v3 skipped the header but still added a second border -> heal once more.
  assert.equal(downloadedPdfReuseDecision({ ...base, existingSourceStamp: stampV3 }).action, "heal");
  // Already healed (v4 plain-page stamp) -> reuse, never rebuild again.
  const stampV4 = await stampFor(ID, NAME, MR, CREATED, [RENDER1, RENDER2], "patient-image-pdf-layout-v4");
  assert.equal(downloadedPdfReuseDecision({ ...base, existingSourceStamp: stampV4 }).action, "reuse");
  // Mixed set or no verified local PDF -> normal path.
  assert.equal(downloadedPdfReuseDecision({ ...base, sources: [RENDER1, ORIG2] }).action, "normal");
  assert.equal(downloadedPdfReuseDecision({ ...base, hasVerifiedLocalPdf: false }).action, "normal");
});

// Round 31 — adding a new image after a download doubled name AND border
// (Shafique Ahmed MR 354, 2026-12-12: "Image 3 of 6" outside, "Image 3 of 5"
// inside, frame inside a frame). PR #34 skipped only the header; the bordered
// frame was still wrapped around imported pages, the imported marker was
// exact-URI only, photo edits replaced the URI without carrying the marker,
// and a mixed set's old v2 stamp was treated as up to date forever.
test("round 31: imported pages are plain — no second name, no second border", () => {
  const render = `<div>page render carrying: MR No: 944 · Image 1 of 2</div>`;
  const html = makeHtml(NAME, MR, [render, ORIG2], [true, false]);
  const sections = html.split("<section").slice(1);
  assert.equal(sections.length, 2);
  // Imported page: no fresh header, no bordered frame at all.
  assert.ok(!sections[0].includes("class='head'"), "imported page must not get a new header");
  assert.ok(!sections[0].includes("photoContent"), "imported page must not get a new border/frame");
  assert.ok(sections[0].includes("photoPlain"), "imported page should use the plain full-page layout");
  // New/original photo: header + border exactly once.
  assert.ok(sections[1].includes("class='head'"));
  assert.ok(sections[1].includes("photoContent"));
  assert.equal(countHeaders(html), 2); // 1 burned-in + 1 fresh
});

test("round 31: repeated download -> add image -> rebuild cycles stay at one name and one border", () => {
  let seq = 0;
  const buildPdf = (images) => {
    const html = makeHtml(NAME, MR, images.map(() => `data:image/jpeg;base64,IMG${seq++}`), images.map((i) => !!i.imported));
    return html.split("<section").slice(1).map((sec, i) => ({
      headers: images[i].headers + (sec.includes("class='head'") ? 1 : 0),
      borders: images[i].borders + (sec.includes("photoContent") ? 1 : 0),
    }));
  };
  const fresh = () => ({ headers: 0, borders: 0, imported: false });
  let pages = buildPdf([fresh(), fresh(), fresh(), fresh(), fresh()]);
  assert.ok(pages.every((p) => p.headers === 1 && p.borders === 1));
  for (let cycle = 0; cycle < 3; cycle++) {
    const images = [...pages.map((p) => ({ ...p, imported: true })), fresh()];
    pages = buildPdf(images);
    assert.ok(pages.slice(0, -1).every((p) => p.headers === 1 && p.borders === 1),
      `cycle ${cycle + 1}: old images must keep exactly one name and one border`);
    const added = pages[pages.length - 1];
    assert.equal(added.headers, 1);
    assert.equal(added.borders, 1);
  }
});

test("round 31: imported marker survives folder changes and photo edits", () => {
  const marker = ["file:///data/user/0/app/files/patient-photos/patient-photo-111-abc.jpg"];
  assert.ok(isImportedImageSource(marker[0], marker));
  assert.ok(isImportedImageSource("file:///storage/emulated/0/restored/patient-photo-111-abc.jpg", marker),
    "same file name in another folder is still the imported render");
  assert.ok(!isImportedImageSource("file:///x/patient-photos/patient-photo-222-xyz.jpg", marker));
  assert.ok(/savePhotoEdits[\s\S]{0,3000}drivePatientImportedImageUris/.test(form),
    "editing an imported photo must carry the marker to the new URI");
});

test("round 31: mixed sets stamp v4 so old double-border PDFs heal once", () => {
  assert.ok(pdfArchive.includes('const PDF_LAYOUT_V4 = "patient-image-pdf-layout-v4"'));
  assert.ok(/anyImported[\s\S]{0,400}PDF_LAYOUT_V4/.test(pdfArchive),
    "archiver should compare/store the v4 stamp when any imported image is present");
  assert.ok(pdfArchive.includes("existing?.sourceStamp === targetStamp"),
    "up-to-date check must use the layout-appropriate stamp, not always v2");
});
