import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("android: scoped google email key is SecureStore-safe (no colon)",()=>{
 const g=read("frontend/src/utils/storage/google-drive.ts");
 assert.doesNotMatch(g,/ortho_drive_account_email:" \+ scope/);
 assert.match(g,/ortho_drive_account_email_" \+/);
 assert.match(g,/replace\(\/\[\^\\w\.-\]\/g, "_"\)/);
 const st=read("frontend/src/utils/storage/index.ts");
 assert.match(st,/key\.replace\(\/\[\^\\w\.-\]\/g, "_"\)/);
});
test("web: no google popup on ordinary click, silent none + explicit renew",()=>{
 const w=read("frontend/src/utils/google-signin.ts");
 assert.doesNotMatch(w,/addEventListener\("click", \(\) => \{ void renewTokenSilently\(false, true\)/);
 assert.match(w,/login_hint/);
 assert.match(w,/requestTokenOnce\(gesture \? "" : "none"\)/);
 assert.match(w,/No click-anywhere renewal/);
});
test("identity stays connected when only token expired",()=>{
 const g=read("frontend/src/utils/storage/google-drive.ts");
 assert.match(g,/return saved \|\| null/);
 assert.match(g,/Google connected: " \+ savedEmail/);
});
test("version 1.6.65/93 runtime 1.6.57",()=>{const a=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(a.version,"1.6.65"); assert.equal(a.android.versionCode,93); assert.equal(a.runtimeVersion,"1.6.57");});
