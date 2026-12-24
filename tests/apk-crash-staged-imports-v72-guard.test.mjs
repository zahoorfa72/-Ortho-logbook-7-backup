// Superseded 1.6.62: app opens on phone, diagnostic staged imports removed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const gate = read("frontend/app/_layout.tsx");
const app = JSON.parse(read("frontend/app.json")).expo;
test("version >=1.6.62 runtime 1.6.57, no stage screen", () => {
  assert.ok(app.version >= "1.6.62");
  assert.equal(app.runtimeVersion, "1.6.57");
  assert.doesNotMatch(gate, /Stage \d/);
  assert.doesNotMatch(gate, /sleep\(700\)/);
  assert.match(gate, /import\("@\/src\/full-layout"\)/);
  assert.match(gate, /App opening FAILED/);
});
test("gate top-level imports only react/react-native", () => {
  const imports = [...gate.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ["react", "react-native"]);
});
