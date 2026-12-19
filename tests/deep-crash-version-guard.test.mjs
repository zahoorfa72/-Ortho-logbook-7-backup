import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("version bumped so OTA runtime differs from crashing 1.1.3 builds",()=>{
 const app=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(app.version,"1.2.0"); assert.ok(app.android.versionCode>=10);
 assert.equal(app.runtimeVersion.policy,"appVersion");
});
test("workflow frozen root lockfile install",()=>{
 const w=read(".github/workflows/build-apk.yml");
 assert.match(w,/yarn install --frozen-lockfile/);
 assert.doesNotMatch(w,/install without a lockfile/);
});
test("startup theme guards + voice native absent",()=>{
 const t=read("frontend/src/theme.tsx");
 assert.match(t,/BRANDING_KEY.*catch/s); assert.match(t,/try \{ Appearance\.setColorScheme/);
 assert.doesNotMatch(read("frontend/package.json"),/expo-speech-recognition/);
});
