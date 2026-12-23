import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

// Regression (2026-12-23): patient images auto-downloaded on GitHub Pages
// but on Cloudflare the Drive PDF "could not be opened in this browser".
// Cloudflare-only CSP worker-src 'self' blob: blocked the cross-origin
// pdf.js worker on jsDelivr.
test("Cloudflare CSP allows pdf.js worker origin", () => {
  const headers = read("frontend/public/_headers");
  assert.match(headers, /worker-src[^;]*https:\/\/cdn\.jsdelivr\.net/);
  assert.match(headers, /script-src[^;]*https:\/\/cdn\.jsdelivr\.net/);
});

test("pdf.js worker runs from blob URL so CSP cannot block it", () => {
  const s = read("frontend/src/utils/pdf-to-image.ts");
  assert.match(s, /fetch\(workerUrl\)/);
  assert.match(s, /URL\.createObjectURL\(\s*new Blob\(\[workerCode\]/);
  // Direct URL remains only as fetch-failure fallback.
  assert.match(s, /catch \{\s*w\.pdfjsLib\.GlobalWorkerOptions\.workerSrc = workerUrl;/);
});

test("version 1.6.39/67 runtime pinned 1.6.5", () => {
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.39");
  assert.equal(app.android.versionCode, 67);
  assert.equal(app.runtimeVersion, "1.6.5");
});
