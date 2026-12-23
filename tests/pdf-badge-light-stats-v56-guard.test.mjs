import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("PDF not uploaded/modified badge with tap retry on list, file and edit", () => {
  const badge = read("frontend/src/components/PdfUploadBadge.tsx");
  assert.match(badge, /PDF not uploaded\/modified on Drive · tap to retry/);
  assert.match(badge, /uploadMergedPatientImagePdf/);
  assert.match(badge, /getPendingPatientPdfPatientIds/);
  assert.match(read("frontend/app/patient-file.tsx"), /PdfUploadBadge patientId=\{patientId\}/);
  assert.match(read("frontend/app/patient-form.tsx"), /PdfUploadBadge patientId=\{String\(id\)\}/);
  assert.match(read("frontend/app/(tabs)/index.tsx"), /PDF not uploaded\/modified on Drive · tap to retry/);
});

test("lighter lists and timers for old phones, no feature removed", () => {
  for (const f of ["frontend/app/(tabs)/inventory.tsx", "frontend/app/(tabs)/stock.tsx", "frontend/app/categories.tsx", "frontend/app/inventory-usage.tsx", "frontend/app/(tabs)/procedures.tsx"]) {
    assert.match(read(f), /initialNumToRender=\{8\}/, f);
    assert.match(read(f), /removeClippedSubviews=\{true\}/, f);
  }
  assert.doesNotMatch(read("frontend/app/(tabs)/inventory.tsx"), /useRef<FlatList initial/);
  assert.match(read("frontend/app/(tabs)/index.tsx"), /windowSize=\{5\}/);
  assert.match(read("frontend/src/utils/sync/supabase-local-sync.ts"), /autoDownloadMissingPatientImages\(10\)/);
});

test("statistics PDF for all users on Android with fallback", () => {
  const stats = read("frontend/app/(tabs)/stats.tsx");
  assert.match(stats, /stats-export-pdf/);
  assert.match(stats, /flexWrap: "wrap"/);
  assert.doesNotMatch(stats, /isAdmin.*Export PDF|admin PIN gate.*requestExport\(false\)/);
  const pdf = read("frontend/src/utils/pdf.ts");
  assert.match(pdf, /Print\.printAsync\(\{ html \}\)/);
  assert.match(pdf, /Sharing\.shareAsync/);
  assert.equal(JSON.parse(read("frontend/app.json")).expo.version, "1.6.43");
});
