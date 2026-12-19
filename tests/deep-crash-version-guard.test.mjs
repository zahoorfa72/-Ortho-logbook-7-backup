import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("version bumped so OTA runtime differs from crashing builds",()=>{
 const app=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(app.version,"1.4.1"); assert.ok(app.android.versionCode>=15);
 assert.equal(app.runtimeVersion.policy,"appVersion");
});
test("startup theme guards + voice SDK57 lazy",()=>{
 const t=read("frontend/src/theme.tsx");
 assert.match(t,/BRANDING_KEY.*catch/s); assert.match(t,/try \{ Appearance\.setColorScheme/);
 assert.match(read("frontend/package.json"),/"expo-speech-recognition": "57\.1\.1"/);
});
