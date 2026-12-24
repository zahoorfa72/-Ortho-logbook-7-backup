// Superseded 1.6.62: staged render removed, boundary stays.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const gate = fs.readFileSync("frontend/app/_layout.tsx", "utf8");
const full = fs.readFileSync("frontend/src/full-layout.tsx", "utf8");
const app = JSON.parse(fs.readFileSync("frontend/app.json", "utf8")).expo;
test("no stage screen, error boundary stays open with exact error", () => {
  assert.ok(app.version >= "1.6.62");
  assert.equal(app.runtimeVersion, "1.6.57");
  assert.doesNotMatch(gate, /Stage \d/);
  assert.match(gate, /class GateBoundary/);
  assert.match(gate, /App opening FAILED/);
  assert.match(gate, /<GateBoundary>/);
  assert.match(gate, /<Full \/>/);
  assert.match(full, /DatabaseBootstrap/);
  assert.match(full, /useState\(progressive \? 0 : 3\)/);
});
