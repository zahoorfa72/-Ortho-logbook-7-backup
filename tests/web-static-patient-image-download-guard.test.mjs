import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const app = JSON.parse(read("frontend/app.json")).expo;

test("version 1.6.10/37 static web output", () => {
  assert.equal(app.version, "1.6.10");
  assert.equal(app.android.versionCode, 39);
  assert.equal(app.web.output, "static");
});

test("+html preloads sql.js and never registers a service worker", () => {
  const html = read("frontend/app/+html.tsx");
  assert.match(html, /sql-wasm\.js/);
  assert.match(html, /__ORTHO_WEB_DB_READY__/);
  assert.match(html, /unregister/);
  assert.doesNotMatch(html, /serviceWorker\.register/);
});

test("root layout waits for web DB and declares every stack route", () => {
  const layout = read("frontend/app/_layout.tsx");
  assert.match(layout, /__ORTHO_WEB_DB_READY__/);
  for (const name of ["patient-file", "patient-form", "connect-cloud", "categories",
    "lab-test-settings", "patient-detail-pdf", "patient-fields", "procedures"]) {
    assert.ok(layout.includes(`name="${name}"`), name);
  }
});

test("image download tries every candidate folder and legacy subfolder PDF", () => {
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  assert.match(drive, /findPatientImagePdfFolders/);
  assert.match(drive, /findPatientPdfsByExactName/);
  assert.match(drive, /insideAnyTree/);
  const policy = read("frontend/src/utils/patient-image-policy.ts");
  assert.match(policy, /DRIVE_IMAGE_PROBE_TTL_MS = 30 \* 60 \* 1000/);
});
