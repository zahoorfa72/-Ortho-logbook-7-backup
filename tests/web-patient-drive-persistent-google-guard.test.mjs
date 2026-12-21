import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
function routes(dir){
  return fs.readdirSync(new URL("../"+dir,import.meta.url),{withFileTypes:true}).flatMap(e=>{
    const p=dir+"/"+e.name;
    return e.isDirectory()?routes(p):(e.name.endsWith(".tsx")?[p]:[]);
  });
}
test("every route exports ErrorBoundary incl patient-file",()=>{
  const files=routes("frontend/app").filter(p=>!p.endsWith("+html.tsx"));
  assert.ok(files.length>=30);
  for(const f of files) assert.match(read(f),/export const ErrorBoundary = RouteErrorBoundary/,f);
  assert.match(read("frontend/app/patient-file.tsx"),/export const ErrorBoundary/);
});
test("web Google stays connected: persisted session, silent renewal, chooser only explicit",()=>{
  const g=read("frontend/src/utils/google-signin.ts");
  assert.match(g,/ortho_web_google_email_v1/);
  assert.match(g,/ortho_web_google_token_expires_v1/);
  assert.match(g,/localStorage/);
  assert.match(g,/requestTokenOnce\("select_account"\)/);
  assert.match(g,/requestTokenOnce\(""\)/);
  assert.match(g,/hint/);
  assert.match(g,/hasPreviousSignIn\(\) \{ return !!webEmail; \}/);
  assert.match(g,/clearCachedAccessToken/);
  // chooser appears exactly once (explicit signIn)
  assert.equal((g.match(/select_account/g)||[]).length,2); // comment + call
});
test("Drive 401 renews silently and retries once, no chooser",()=>{
  const d=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(d,/response\.status === 401 && !authRetried/);
  assert.match(d,/clearCachedAccessToken/);
  assert.match(d,/return driveRequest\(url, init, true\)/);
});
test("web edits queue Drive backup like Android (sql.js change events)",()=>{
  const web=read("frontend/src/db/database.web.ts");
  assert.match(web,/addDatabaseChangeListener/);
  assert.match(web,/__emitChanges\(sql\)/);
  const auto=read("frontend/src/utils/storage/drive-auto-backup.ts");
  assert.match(auto,/addDatabaseChangeListener/);
  assert.doesNotMatch(auto,/expo-sqlite/);
  assert.match(auto,/Platform\.OS === "web"/);
});
test("web Drive backup: delta cache IndexedDB, note images embed original bytes",()=>{
  const b=read("frontend/src/utils/storage/backup.ts");
  assert.match(b,/webIdbDelta/);
  assert.match(b,/drive-delta-cache-v1/);
  assert.match(b,/Platform\.OS === "web" && \/\^data:image/);
});
test("web patient PDF: generated, stored IndexedDB, uploaded/downloaded as bytes",()=>{
  const a=read("frontend/src/utils/storage/patient-image-archive.ts");
  assert.match(a,/generateWebPatientPdf/);
  assert.match(a,/idb:\/\/patient-pdf\//);
  assert.match(a,/DCTDecode/);
  const d=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(d,/getPatientArchivePdfBytes/);
  assert.match(d,/localPatientPdfInfo/);
});
test("version 1.6.11/37",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.11"); assert.equal(app.android.versionCode,40);
});
