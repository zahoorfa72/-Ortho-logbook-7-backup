import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
const headers=read("frontend/public/_headers");
const csp=headers.split("\n").find(l=>l.includes("Content-Security-Policy"))||"";
const directive=(name)=>{const m=csp.match(new RegExp(name+" ([^;]+);"));return m?m[1].split(/\s+/):[];};

test("Cloudflare CSP allows fetch(blob:/data:) — exact Dr Rizwan failure",()=>{
  // fetch() is governed by connect-src; blob in default-src is not enough.
  assert.ok(directive("connect-src").includes("blob:"),"connect-src must include blob:");
  assert.ok(directive("connect-src").includes("data:"),"connect-src must include data:");
  assert.ok(directive("worker-src").includes("blob:"));
  assert.ok(directive("script-src").includes("https://cdn.jsdelivr.net"));
});
test("patient PDF bytes never round-trip blob+fetch on web",()=>{
  const drive=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(drive,/installPatientImageArchivePdfBytes/);
  assert.doesNotMatch(drive,/createObjectURL\(new \(globalThis as any\)\.Blob\(\[bytes\]/);
  const dl=read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(dl,/convertPdfBytesToImages\(pdfBytes/);
  assert.doesNotMatch(dl,/createObjectURL/);
});
test("banner renew-Google only for google error, real message otherwise",()=>{
  for(const f of ["frontend/app/patient-form.tsx","frontend/app/patient-file.tsx"]){
    const s=read(f);
    assert.match(s,/drive-unavailable" && result\.message/);
    assert.match(s,/Patient images could not auto-download: " \+ result\.message/);
  }
});
test("Google renewal: login_hint, gesture prompt, cooldown, keyed in-flight",()=>{
  const g=read("frontend/src/utils/google-signin.ts");
  assert.match(g,/login_hint: loginHint/);
  assert.match(g,/login_hint: loginHint \} : \{ prompt \}/);
  assert.doesNotMatch(g,/\bhint,/);
  assert.doesNotMatch(g,/requestAccessToken\(hint/);
  assert.match(g,/requestTokenOnce\(gesture \? "" : "none"\)/);
  assert.match(g,/RENEWAL_COOLDOWN_MS/);
  assert.doesNotMatch(g,/Math\.max\(5_000, webTokenExpiresAt/);
  assert.match(g,/tokenInFlight = new Map/);
  assert.match(g,/drive\/v3\/about\?fields=user\(emailAddress\)/);
  const screen=read("frontend/app/google-drive.tsx");
  assert.match(screen,/renewGoogleAccount\(\)/);
  assert.match(screen,/Change Google account/);
  assert.match(screen,/switchAccount: changeAccount/);
});
test("note images: canonical shared folder, All notes, tombstone order, admission refs",()=>{
  const drive=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(drive,/preferShared = role !== "admin"/);
  assert.match(drive,/Canonical-folder guarantee/);
  assert.match(drive,/ensureDriveFileInFolder\(String\(file\.id\), String\(folder\.id\)\)/);
  const pf=read("frontend/app/patient-file.tsx");
  assert.match(pf,/useState<NoteCategory \| null>\(category \?\? null\)/);
  assert.match(pf,/note-category-all/);
  assert.match(pf,/localBeforeDead = collectLocalNoteImages/);
  assert.match(pf,/deadToApply/);
  assert.doesNotMatch(pf,/addedAt: new Date\(\)\.toISOString\(\) \}\)\);/);
  const store=read("frontend/src/department/dept-store.ts");
  assert.match(store,/ImageRefs`\]: images\?\.imageRefs/);
  assert.match(store,/imageRefs,/);
});
test("version 1.6.47",()=>{
  assert.match(read("frontend/app.json"),/"version": "1\.6\.48"/);
});
