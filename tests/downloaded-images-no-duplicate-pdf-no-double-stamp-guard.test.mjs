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

test("round 31/32/33: stamped sets stamp v6 so old double-border PDFs heal once", () => {
  assert.ok(pdfArchive.includes('const PDF_LAYOUT_V6 = "patient-image-pdf-layout-v6"'));
  assert.ok(/anyImported[\s\S]{0,400}PDF_LAYOUT_V6/.test(pdfArchive),
    "archiver should compare/store the v6 stamp when any stamped image is present");
  assert.ok(pdfArchive.includes("existing?.sourceStamp === targetStamp"),
    "up-to-date check must use the layout-appropriate stamp, not always v2");
});

// Round 32 — existing patients still doubled/tripled (Arz Mohd. MR 1586
// "Image 2 of 7" over "Image 2 of 6"; Gh. Mustafa MR 30 three layers, all
// "Image 2 of 5", 2026-12-13). The marker is device-local URIs: missing
// for pre-marker downloads, other phones, restores under new names/data
// URIs, gallery re-adds. Fix: recognise stamped pages from their pixels,
// crop burned-in stamp layers off, stamp exactly once, v5 layout stamp,
// and do not skip pre-v5 patients in the eligible-archive pass.
const detectSrc = readFileSync(join(root, "frontend/src/utils/storage/stamped-page-detect.ts"), "utf8");
const stripDetectTypes = (src) => stripTypes(src)
  .replace(/: Gray/g, "").replace(/: number/g, "")
  .replace(/: StampedPageVerdict/g, "")
  .replace(/: Record<string, boolean>/g, "")
  .replace(/\(s: \{[^}]*\}\)/g, "(s)")
  .replace(/\(fx: number, fy0: number, fy1: number\)/g, "(fx, fy0, fy1)")
  .replace(/\(fx0: number, fx1: number, fy0: number, fy1: number\)/g, "(fx0, fx1, fy0, fy1)")
  .replace(/\(v: number\)/g, "(v)")
  .replace(/\(x: number\)/g, "(x)")
  .replace(/\(y: number\)/g, "(y)");
const { detectStampedPage } = new Function(
  `${stripDetectTypes(extractFunction(detectSrc, "regionStats"))}\n` +
  `const CROP = { x0: 15.4/210, y0: 28.6/297, x1: 194.6/210, y1: 281.4/297 };\n` +
  `${stripDetectTypes(extractFunction(detectSrc, "detectStampedPage"))}\n` +
  `return { detectStampedPage };`
)();

// Draw one stamped page (makeHtml geometry) into a gray plane, nesting
// `layers` stamp layers around a document-like inner picture.
function syntheticStamped(layers) {
  const W = 840, H = 1188;
  let img = { width: W, height: H, gray: new Uint8Array(W * H).fill(255) };
  for (let y = 160; y < H - 160; y += 36)
    for (let x = 100; x < W - 180; x++) img.gray[y * W + x] = 70;
  for (let layer = 0; layer < layers; layer++) {
    const page = { width: W, height: H, gray: new Uint8Array(W * H).fill(239) };
    const rect = (x0, y0, x1, y1, v) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) page.gray[y * W + x] = v;
    };
    rect(28, 28, W - 28, H - 28, 248);            // content box fill
    rect(28, 28, 30, H - 28, 224);                // content border
    for (let x = 52; x < 380; x += 18) rect(x, 56, x + 10, 72, 60);   // name glyphs
    for (let x = 52; x < 260; x += 14) rect(x, 80, x + 8, 90, 110);  // MR meta glyphs
    rect(52, 104, W - 52, 1136, 255);              // white frame
    rect(52, 104, 54, 1136, 229);                  // frame border
    // contain inner into image area x30..390, y56..564
    const bw = 720, bh = 1016, scale = Math.min(bw / img.width, bh / img.height);
    const nw = Math.floor(img.width * scale), nh = Math.floor(img.height * scale);
    const ox = 60 + Math.floor((bw - nw) / 2), oy = 112 + Math.floor((bh - nh) / 2);
    for (let y = 0; y < nh; y++)
      for (let x = 0; x < nw; x++)
        page.gray[(oy + y) * W + ox + x] =
          img.gray[Math.floor(y / scale) * img.width + Math.floor(x / scale)];
    img = page;
  }
  return img;
}
function cropGray(img, c) {
  const x0 = Math.floor(c.x0 * img.width), x1 = Math.ceil(c.x1 * img.width);
  const y0 = Math.floor(c.y0 * img.height), y1 = Math.ceil(c.y1 * img.height);
  const w = x1 - x0, h = y1 - y0, gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    gray.set(img.gray.subarray((y0 + y) * img.width + x0, (y0 + y) * img.width + x1), y * w);
  return { width: w, height: h, gray };
}

test("round 32: stamped pages are recognised from pixels, marker or not", () => {
  for (const layers of [1, 2, 3]) {
    const v = detectStampedPage(syntheticStamped(layers));
    assert.ok(v.stamped && v.strong, `${layers}-layer page must be strongly stamped: ${JSON.stringify(v.signals)}`);
  }
  // Originals must not be treated as stamped (they get their one stamp).
  const whiteScan = { width: 420, height: 594, gray: new Uint8Array(420 * 594).fill(252) };
  for (let y = 60; y < 540; y += 16) for (let x = 40; x < 340; x++) whiteScan.gray[y * 420 + x] = 70;
  assert.ok(!detectStampedPage(whiteScan).stamped, "plain white A4 scan is not a stamped page");
  const xray = { width: 420, height: 594, gray: new Uint8Array(420 * 594).fill(28) };
  assert.ok(!detectStampedPage(xray).stamped, "dark X-ray is not a stamped page");
});

test("round 32: cropping peels burned-in layers to exactly one picture", () => {
  for (const layers of [1, 2, 3]) {
    let img = syntheticStamped(layers);
    let peeled = 0;
    let v = detectStampedPage(img);
    while (v.strong && peeled < 5) { img = cropGray(img, v.crop); v = detectStampedPage(img); peeled++; }
    assert.equal(peeled, layers, `${layers}-layer page should peel ${layers} time(s)`);
    assert.ok(!v.stamped, "inner picture must be clean after peeling, ready for one fresh stamp");
  }
});

test("round 32: archiver, share PDF and download all use content detection", () => {
  assert.ok(pdfArchive.includes("analyzeStampedPage(s)"),
    "archiver must detect stamped pages even with no marker match");
  assert.ok(pdfArchive.includes("preparePdfImage(sources[i], markerFlags[i])"),
    "archive rebuild must peel/plain/stamp per picture");
  assert.ok(pdfArchive.includes("preparePdfImage(uniqueSources[i]"),
    "manual share PDF must use the same rule");
  assert.ok(pdfArchive.includes("Number(existing.layoutVersion || 0) >= 6"),
    "pre-v6 patients must not be skipped by the unchanged-revision shortcut");
  // Download/import moved to the shared storage module (auto + manual);
  // it must still drop old page renders even when the marker is stale.
  const downloadModule = readFileSync(
    join(root, "frontend/src/utils/storage/patient-image-download.ts"), "utf8");
  assert.ok(downloadModule.includes("isStronglyStampedPageImage(uri)"),
    "download must drop old page renders even when the marker is stale");
  assert.ok(form.includes("importPatientImagesFromDrive"),
    "patient form download must use the shared import path");
});

// Round 33 — still doubling with the PR #36 build installed (Wahid MR 1269,
// 2026-12-13). Root cause: expo-print's default page is US Letter
// (612x792pt, ratio 0.773), so the A4 HTML page is scaled to fit the
// height with white bands left/right. Downloaded renders are Letter-ratio;
// the round-32 detector rejected ratio > 0.76 before any signal check.
// Full-page crops from the user's screenshots measure ratio 0.771-0.773.
function letterPad(img) {
  // Pad white side bands until the ratio matches a Letter page (0.773),
  // exactly what expo-print + download render produces.
  const targetW = Math.round(img.height * 612 / 792);
  const pad = Math.max(0, Math.floor((targetW - img.width) / 2));
  const W = img.width + pad * 2;
  const gray = new Uint8Array(W * img.height).fill(255);
  for (let y = 0; y < img.height; y++)
    gray.set(img.gray.subarray(y * img.width, (y + 1) * img.width), y * W + pad);
  return { width: W, height: img.height, gray };
}

test("round 33: Letter-ratio downloaded pages are recognised and peel to one", () => {
  for (const layers of [1, 2, 3]) {
    const letter = letterPad(syntheticStamped(layers));
    assert.ok(Math.abs(letter.width / letter.height - 0.773) < 0.01,
      "fixture must be Letter ratio like a real downloaded render");
    let img = letter;
    let v = detectStampedPage(img);
    assert.ok(v.stamped && v.strong,
      `${layers}-layer Letter page must be strongly stamped: ${JSON.stringify(v.signals)}`);
    let peeled = 0;
    while (v.strong && peeled < 5) { img = cropGray(img, v.crop); v = detectStampedPage(img); peeled++; }
    assert.equal(peeled, layers, `${layers}-layer Letter page should peel ${layers} time(s)`);
    assert.ok(!v.stamped, "inner picture must be clean after peeling Letter layers");
  }
  // A white Letter-ratio scan with text is still not a stamped page.
  const whiteLetter = letterPad((() => {
    const img = { width: 420, height: 594, gray: new Uint8Array(420 * 594).fill(252) };
    for (let y = 60; y < 540; y += 16) for (let x = 40; x < 340; x++) img.gray[y * 420 + x] = 70;
    return img;
  })());
  assert.ok(!detectStampedPage(whiteLetter).stamped,
    "plain white Letter scan is not a stamped page");
});

test("round 33: cache, print size and safe failure mode", () => {
  assert.ok(pdfArchive.includes('const DETECT_CACHE_KEY = "ortho_stamped_page_detect_v2"'),
    "v1 detect cache stored clean for Letter renders and must be abandoned");
  assert.ok(pdfArchive.includes("A4_PRINT_SIZE"),
    "new PDFs must print on true A4, not expo-print default Letter");
  assert.ok((pdfArchive.match(/\.\.\.A4_PRINT_SIZE/g) || []).length >= 3,
    "archive, empty-archive and manual share PDFs all print A4");
  assert.ok(pdfArchive.includes("ANALYSIS_FAILED"),
    "analysis failure must be distinct from a clean verdict");
  assert.ok(/analysis\.failed[\s\S]{0,600}plain: true/.test(pdfArchive),
    "page-shaped image with failed analysis goes in plain, never re-stamped");
});
