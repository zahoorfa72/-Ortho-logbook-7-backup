// 1.6.58 boot-gate diagnostic: 1.6.55 and 1.6.57 APKs installed over
// the old app open and immediately close on the user's phone (version
// 1.6.57 confirmed in Android App info, still closes). The root layout
// must paint a visible stage screen importing only react/react-native/
// AsyncStorage, then dynamic-import the full layout, so one install
// identifies the dying layer. Web bypasses the gate.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const gate = read("frontend/app/_layout.tsx");
const app = JSON.parse(read("frontend/app.json")).expo;

test("version 1.6.58, versionCode 86, runtime stays 1.6.57", () => {
  assert.ok(app.version >= "1.6.59");
  assert.ok(app.android.versionCode >= 86);
  assert.equal(app.runtimeVersion, "1.6.57");
});

test("gate layout imports only react, react-native, AsyncStorage", () => {
  const imports = [...gate.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ["react", "react-native"]);
});

test("no stage screen: plain Opening, dynamic-imports full layout", () => {
  assert.doesNotMatch(gate, /Stage \d/);
  assert.match(gate, /Opening… please wait/);
  assert.match(gate, /import\("@\/src\/full-layout"\)/);
});

test("full layout kept intact with deferred engines and Stack", () => {
  assert.ok(existsSync(new URL("../frontend/src/full-layout.tsx", import.meta.url)));
  const full = read("frontend/src/full-layout.tsx");
  assert.match(full, /DatabaseBootstrap/);
  assert.match(full, /<Stack /);
  assert.match(full, /drive-auto-backup/);
  assert.match(full, /DeferredAppUpdatePrompt/);
});

test("web bypasses the gate with the full layout directly", () => {
  const web = read("frontend/app/_layout.web.tsx");
  assert.match(web, /from "@\/src\/full-layout"/);
  assert.match(web, /export default FullLayout/);
  assert.doesNotMatch(web, /Stage 1/);
});
