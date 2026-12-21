import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("version bumped so OTA runtime differs from crashing builds",()=>{
 const app=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(app.version,"1.6.12"); assert.ok(app.android.versionCode>=30);
 assert.equal(app.runtimeVersion.policy,"appVersion");
});
test("startup theme guards, no local voice module",()=>{
 const t=read("frontend/src/theme.tsx");
 assert.match(t,/BRANDING_KEY.*catch/s); assert.match(t,/try \{ Appearance\.setColorScheme/);
 assert.doesNotMatch(read("frontend/package.json"),/expo-speech-recognition/);
});
