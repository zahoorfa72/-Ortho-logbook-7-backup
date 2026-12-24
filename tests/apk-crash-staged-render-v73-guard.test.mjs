import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const gate = fs.readFileSync("frontend/app/_layout.tsx", "utf8");
const full = fs.readFileSync("frontend/src/full-layout.tsx", "utf8");
const app = JSON.parse(fs.readFileSync("frontend/app.json", "utf8")).expo;
test("1.6.60 staged render after Stage 2.17 black close", () => {
  assert.equal(app.version, "1.6.60");
  assert.equal(app.android.versionCode, 88);
  assert.equal(app.runtimeVersion, "1.6.57");
  // database init is its own caught, labelled stage before render
  assert.match(gate, /Stage 2\.18: opening database/);
  assert.match(gate, /dbMod\.initializeDatabase\(\)/);
  assert.match(gate, /Stage 2\.18 FAILED \(database\)/);
  assert.match(gate, /Stage 2\.19: rendering app/);
  // JS render throw stays open with exact error, no black close
  assert.match(gate, /class GateBoundary/);
  assert.match(gate, /App opening FAILED/);
  assert.match(gate, /<GateBoundary stage=\{stage\}>/);
  // layers mount one at a time with labels
  assert.match(full, /Stage 3\.1: providers/);
  assert.match(full, /Stage 3\.2: auth \+ toast/);
  assert.match(full, /Stage 3\.3: screens \(dashboard\)/);
  assert.match(full, /Stage 3\.4: app open OK/);
  assert.match(full, /bootLevel >= 3 \? screens : placeholder/);
  assert.match(full, /bootLevel >= 2/);
  assert.match(full, /bootLevel >= 1/);
  // web mounts everything at once (no progressive delay)
  assert.match(full, /useState\(progressive \? 0 : 3\)/);
  // marker only after app-open stage
  assert.match(gate, /ortho_boot_gate_ok_1\.6\.60/);
  assert.match(gate, /label\.startsWith\("Stage 3\.4"\)/);
});
