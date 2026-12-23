import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("plain reload fallback, no second prompt",()=>{
 const s=read("frontend/src/utils/app-update.ts");
 assert.match(s,/reloadScreenOptions/); assert.match(s,/await Updates\.reloadAsync\(\);/);
});
test("auto finish restart up to 3 attempts, modal closes first",()=>{
 const s=read("frontend/src/components/app-update-prompt.tsx");
 assert.match(s,/record\.attempts >= 3/); assert.match(s,/setRestarting\(true\)/);
});
test("version 1.6.41/69",()=>{const a=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(a.version,"1.6.41"); assert.equal(a.android.versionCode,69); assert.equal(a.runtimeVersion,"1.6.5");});
