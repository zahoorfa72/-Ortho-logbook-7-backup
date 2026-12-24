// 1.6.59: Stage 1 painted on the phone, then close with no tap.
// Gate must import full-layout suspects one by one with visible labels.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const gate = read("frontend/app/_layout.tsx");
const app = JSON.parse(read("frontend/app.json")).expo;
test("version 1.6.59 vc87 runtime 1.6.57", () => {
  assert.equal(app.version, "1.6.59");
  assert.ok(app.android.versionCode >= 87);
  assert.equal(app.runtimeVersion, "1.6.57");
});
test("staged labelled imports with paint delay and caught failures", () => {
  for (const label of ["expo-font","expo-router","gesture handler","keyboard controller","safe area","react query","expo-sqlite","theme","auth + supabase sync","toast (icons)","error boundary (clipboard)","drive sync pill","install banner","problem report (constants)","web alert","chunk recovery"]) {
    assert.ok(gate.includes(label), label);
  }
  assert.match(gate, /Stage 2\.\$\{i \+ 1\}: loading/);
  assert.match(gate, /await sleep\(700\)/);
  assert.match(gate, /FAILED/);
  assert.match(gate, /Stage 3: full app opening/);
});
test("gate top-level imports still only react/rn/asyncstorage", () => {
  const imports = [...gate.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ["@react-native-async-storage/async-storage","react","react-native"]);
});
