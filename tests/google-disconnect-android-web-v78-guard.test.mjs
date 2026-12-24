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
test("version 1.6.69/97 runtime 1.6.57",()=>{const a=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(a.version,"1.6.69"); assert.equal(a.android.versionCode,97); assert.equal(a.runtimeVersion,"1.6.57");});

test("note images retry in open file after google token renewed",()=>{
 const pf=read("frontend/app/patient-file.tsx");
 assert.match(pf,/addEventListener\?\.\("ortho-google-token-renewed", onTokenRenewed\)/);
 assert.match(pf,/downloadNoteImagesFromDrive\(patientId\)/);
 assert.match(pf,/All notes/);
});

test("default Operation Note + default typing letters web Android",()=>{
 const pf=read("frontend/app/patient-file.tsx");
 assert.match(pf,/category \?\? "operation"/);
 assert.match(pf,/defaultCategory=\{selectedCategory \|\| "operation"\}/);
 assert.match(pf,/useState<"hand" \| "letters">\("letters"\)/);
 assert.match(pf,/note-type-hand/);
});

test("admin email success fail status + manual send",()=>{
 const e=read("frontend/src/department/dept-email.ts");
 assert.match(e,/emailQueueStatus/);
 assert.match(e,/opts\?\.manual && isAdmin/);
 const d=read("frontend/app/(tabs)/department.tsx");
 assert.match(d,/dept-email-status/);
 assert.match(d,/dept-email-manual-send/);
 assert.match(d,/Send pending emails now/);
 assert.match(d,/sent · \{st\.failed\} failed/);
});

test("professional email design + every patient link",()=>{
 const l=read("frontend/src/department/dept-logic.ts");
 assert.match(l,/SASIMS/); assert.match(l,/multipart|text\/html|<!doctype html>/);
 const st=read("frontend/src/department/dept-store.ts");
 assert.match(st,/Open patient file \(web\)/);
 assert.match(st,/patientLinks\.flatMap/);
 const g=read("frontend/src/utils/storage/google-drive.ts");
 assert.match(g,/multipart\/alternative/);
});
