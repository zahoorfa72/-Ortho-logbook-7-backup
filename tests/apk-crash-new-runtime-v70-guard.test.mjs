import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// Exact failing case: APK installed over old app (data + carried-over
// OTA state preserved) opens and immediately closes; rescue OTA on the
// same runtime never opens it.
test("1.6.57 new runtime makes carried-over 1.6.5 OTA bundles ineligible", () => {
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.58");
  assert.equal(app.runtimeVersion, "1.6.57");
  assert.ok(app.android.versionCode >= 86);
});

test("slug default stays the EAS project slug", () => {
  const cfg = read("frontend/app.config.ts");
  assert.ok(!cfg.includes('|| "ortho-logbook-custom"'));
  assert.ok(cfg.includes("base.slug"));
});

test("SQLite opens lazily, not at module load", () => {
  const db = read("frontend/src/db/database.ts");
  assert.ok(!/^export const db = SQLite\.openDatabaseSync/m.test(db));
  assert.ok(db.includes("new Proxy"));
  assert.ok(db.includes("__openDb"));
});

test("startup chain does not statically evaluate Drive/Google/image engines", () => {
  const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  assert.ok(!/^import .*drive-auto-backup/m.test(sync));
  assert.ok(!/^import .*patient-image-download/m.test(sync));
  assert.ok(!/^import .*patient-image-expiry/m.test(sync));
  assert.ok(sync.includes('import("@/src/utils/storage/drive-auto-backup")'));
  const layout = read("frontend/src/full-layout.tsx");
  assert.ok(!/^import \{ AppUpdatePrompt \}/m.test(layout));
  assert.ok(layout.includes("DeferredAppUpdatePrompt"));
});
