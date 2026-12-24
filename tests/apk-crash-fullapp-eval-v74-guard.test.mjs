import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = JSON.parse(readFileSync("frontend/app.json", "utf8")).expo;
const gate = readFileSync("frontend/app/_layout.tsx", "utf8");
const full = readFileSync("frontend/src/full-layout.tsx", "utf8");
const chunk = readFileSync("frontend/src/utils/chunk-load-recovery.ts", "utf8");

// 1.6.60 phone video: stages 1 -> 2.17 "loading full app" paint, then
// black/close; Stage 2.18 "opening database" never appears. Death is
// during evaluating the full-layout module itself, before database,
// providers or dashboard. Every full-layout import was already staged
// at 2.1-2.16 except query-client, and full-layout's own top level ran
// installWebAlert() + installChunkLoadRecovery() + LogBox at module
// evaluation. installChunkLoadRecovery's web guard is
// `typeof window === "undefined"`, but in React Native `window` is an
// alias of the global object, so the "web only" installer ran on
// Android too (added to the layout graph in PR #111, widened #136).
test("1.6.61: no top-level install side effects in full-layout module evaluation", () => {
  assert.equal(app.version, "1.6.61");
  assert.equal(app.android.versionCode, 89);
  assert.equal(app.runtimeVersion, "1.6.57");
  // No bare top-level calls (column 0) in full-layout.
  assert.ok(!/^installWebAlert\(\);/m.test(full), "installWebAlert must not run at module load");
  assert.ok(!/^installChunkLoadRecovery\(\);/m.test(full), "installChunkLoadRecovery must not run at module load");
  assert.ok(!/^LogBox\.ignoreAllLogs/m.test(full), "LogBox must not run at module load");
  // They still run, from an effect after first render.
  assert.ok(/useEffect\(\(\) => \{\s*installWebAlert\(\);\s*installChunkLoadRecovery\(\);\s*LogBox\.ignoreAllLogs\(true\);/.test(full));
});

test("chunk recovery is truly web-only (document, not window alias)", () => {
  assert.ok(chunk.includes('typeof document === "undefined"'));
  assert.ok(!chunk.includes('if (typeof window === "undefined") return null;'));
  assert.ok(!chunk.includes('installed || typeof window === "undefined") return;'));
});

test("gate stages query-client and writes a persistent breadcrumb per stage", () => {
  assert.ok(gate.includes('"query client", () => import("@/src/query-client")'));
  assert.ok(gate.includes("ortho_boot_breadcrumb"));
  assert.ok(/await AsyncStorage\.setItem\(BREADCRUMB_KEY/.test(gate));
  assert.ok(gate.includes("Last time died at:"));
  assert.ok(gate.includes("Ortho Logbook 1.6.61"));
});
