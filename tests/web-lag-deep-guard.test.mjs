import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const html = readFileSync("frontend/app/+html.tsx", "utf8");
const layout = readFileSync("frontend/app/_layout.tsx", "utf8");
const dbweb = readFileSync("frontend/src/db/database.web.ts", "utf8");
const dash = readFileSync("frontend/app/(tabs)/index.tsx", "utf8");
test("web routes lazy-load in production, native unchanged", () => {
  assert.equal(app.expo.version, "1.6.27");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
  const router = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === "expo-router");
  assert.deepEqual(router[1].asyncRoutes, { web: "production", default: false });
});
test("whole-db persist is dirty-only, idle, pagehide flush kept", () => {
  assert.match(html, /dirty=true/);
  assert.match(html, /requestIdleCallback\(flush/);
  assert.match(html, /addEventListener\('pagehide',flush\)/);
  assert.match(html, /rel="preload" as="fetch"[^>]*sql-wasm\.wasm/);
  assert.match(dbweb, /changes > 0/); assert.match(dbweb, /__isSuppressedFlagOnly/);
});
test("mono fonts and non-critical bootstrap deferred on web", () => {
  assert.match(layout, /Platform\.OS === "web" \? \{\}/);
  assert.match(layout, /loadFontAsync/);
  assert.match(layout, /deferredReady \? <SupabaseChangeApprovalAlert/);
  assert.match(layout, /setTimeout\(\(\) => \{ stopBackup = startAutomaticDriveBackup\(\); \}, 4000\)/);
});
test("dashboard search debounced, 50-row pages, stable rows", () => {
  assert.match(dash, /setDebouncedQuery\(query\), 300/);
  assert.match(dash, /limit=50/);
  assert.match(dash, /const filteredRows = useMemo/);
});
