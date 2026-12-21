import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("web Alert renders buttons instead of RN Web dropping them", () => {
  const host = read("frontend/src/components/web-alert.tsx");
  assert.match(host, /installWebAlert/);
  assert.match(host, /current\.buttons\.map/);
  assert.match(host, /button\?\.onPress/);
  const layout = read("frontend/app/_layout.tsx");
  assert.match(layout, /installWebAlert\(\)/);
  assert.match(layout, /<WebAlertHost \/>/);
});

test("no printToFileAsync runs before a web branch", () => {
  for (const file of [
    "frontend/src/utils/pdf.ts",
    "frontend/app/(tabs)/department.tsx",
    "frontend/app/(tabs)/stock.tsx",
    "frontend/app/inventory-usage.tsx",
    "frontend/app/patient-file.tsx",
    "frontend/src/utils/low-stock-auto-report.ts",
  ]) {
    const src = read(file);
    const webAt = src.search(/Platform\.OS\s*===\s*"web"/)
    const printAt = src.indexOf("printToFileAsync({");
    assert.ok(webAt >= 0 && printAt > webAt, file + " must branch web before printToFileAsync");
    assert.match(src, /printHtmlWeb|textPdfBase64Web/, file);
  }
});

test("backup save/share/download works in browser, not SAF", () => {
  const src = read("frontend/src/utils/storage/backup-file.ts");
  assert.match(src, /downloadText\(encryptedBackup/);
  assert.match(src, /readUriTextWeb/);
  assert.match(src, /browser-downloads/);
});

test("perspective editor uses iframe on web, WebView native", () => {
  const src = read("frontend/app/patient-form.tsx");
  assert.match(src, /React\.createElement\("iframe"/);
  assert.match(src, /ReactNativeWebView=\{postMessage/);
  assert.match(src, /addEventListener\?\.\("message"/);
});

test("share and update flows have web paths", () => {
  assert.match(read("frontend/app/report-problem.tsx"), /shareTextWeb/);
  assert.match(read("frontend/src/components/error-boundary.tsx"), /shareTextWeb/);
  assert.match(read("frontend/src/utils/app-update.ts"), /Web app updates itself/);
  assert.match(read("frontend/src/components/app-update-prompt.tsx"), /Platform\.OS === "web"\) return null/);
});

test("stock/branding file reads work on web", () => {
  assert.match(read("frontend/app/(tabs)/stock.tsx"), /readUriBase64Web\(asset\.uri\)/);
  assert.match(read("frontend/app/(tabs)/stock.tsx"), /openDataUri\(dataUri\)/);
  assert.match(read("frontend/app/branding.tsx"), /readUriBase64Web\(uri\)/);
});
